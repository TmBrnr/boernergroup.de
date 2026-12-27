import type { QueuedImage } from './agent-schema';

// Reads the text of files attached in Slack. The parsers load on demand, so
// ordinary messages do not pay for them.
export type DocumentKind = 'text' | 'docx' | 'pdf';

export const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;
// Matches the longest article body the publisher accepts.
export const MAX_SOURCE_LENGTH = 60_000;

export function isImage(file: QueuedImage): boolean {
  return file.type === 'image' || Boolean(file.mimeType?.startsWith('image/'));
}

export function documentKind(file: Pick<QueuedImage, 'name' | 'mimeType'>): DocumentKind | null {
  const name = file.name?.toLowerCase() ?? '';
  const mime = file.mimeType?.toLowerCase() ?? '';
  if (name.endsWith('.pdf') || mime === 'application/pdf') return 'pdf';
  if (name.endsWith('.docx') || mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') return 'docx';
  // Rich text and web pages are text on the wire but not readable as an article.
  if (/\.(?:rtf|html?)$/.test(name) || /rtf|html/.test(mime)) return null;
  if (/\.(?:txt|text|md|markdown|mdx)$/.test(name) || mime.startsWith('text/')) return 'text';
  return null;
}

export async function extractDocumentText(bytes: Buffer, kind: DocumentKind): Promise<string> {
  if (bytes.byteLength > MAX_DOCUMENT_BYTES) throw new Error('The document is larger than 10 MB.');
  let text: string;
  try {
    text = kind === 'pdf' ? await pdfText(bytes) : kind === 'docx' ? await docxText(bytes) : decodeText(bytes);
  } catch (error) {
    console.warn('Could not read the attached document', { kind, error });
    throw new Error('The document could not be opened. It may be damaged or password protected.');
  }
  const cleaned = tidy(text);
  if (!cleaned) {
    throw new Error(kind === 'pdf'
      ? 'The document contains no selectable text. It is probably a scan. Export it from the original program or send a Word or text file.'
      : 'The document contains no text.');
  }
  if (cleaned.length > MAX_SOURCE_LENGTH) {
    throw new Error(`The document has ${cleaned.length.toLocaleString('en-US')} characters. The limit for one article is ${MAX_SOURCE_LENGTH.toLocaleString('en-US')}.`);
  }
  return cleaned;
}

function tidy(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000\u200b\ufeff\u00ad]/g, '')
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function decodeText(bytes: Buffer): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    // Older Windows editors save German text in this encoding.
    return new TextDecoder('windows-1252').decode(bytes);
  }
}

async function docxText(bytes: Buffer): Promise<string> {
  const { default: mammoth } = await import('mammoth');
  const { value } = await mammoth.convertToHtml(
    { buffer: bytes },
    { convertImage: mammoth.images.imgElement(async () => ({ src: '' })) },
  );
  return wordHtmlToMarkdown(value);
}

// mammoth emits a small, predictable set of tags, so a full HTML parser is unnecessary.
export function wordHtmlToMarkdown(html: string): string {
  const inline = (value: string) => value
    .replace(/<img[^>]*>/g, '')
    .replace(/<br\s*\/?>/g, '\n')
    .replace(/<a [^>]*href="(https?:\/\/[^"]+)"[^>]*>(.*?)<\/a>/g, '[$2]($1)')
    .replace(/<(strong|em)>(\s*)(.*?)(\s*)<\/\1>/g, (_, tag, before, content, after) => content ? `${before}${tag === 'strong' ? '**' : '*'}${content}${tag === 'strong' ? '**' : '*'}${after}` : before + after);
  const lists: { ordered: boolean; count: number }[] = [];
  return inline(html)
    .replace(/<h([1-6])>(.*?)<\/h\1>/gs, (_, level, content) => `\n\n${'#'.repeat(Math.min(3, Math.max(2, Number(level))))} ${content.replace(/\*\*/g, '')}\n\n`)
    .replace(/<(\/?)(ul|ol|li)>/g, (_, closing: string, tag: string) => listMarkup(lists, closing === '/', tag))
    .replace(/<\/(?:p|table|tr)>/g, '\n\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
}

function listMarkup(lists: { ordered: boolean; count: number }[], closing: boolean, tag: string): string {
  if (tag === 'li') {
    const list = lists.at(-1);
    if (closing || !list) return '';
    list.count++;
    return `\n${'   '.repeat(lists.length - 1)}${list.ordered ? `${list.count}.` : '-'} `;
  }
  if (closing) lists.pop();
  else lists.push({ ordered: tag === 'ol', count: 0 });
  // Only the outermost list is set apart from the surrounding text.
  return lists.length === (closing ? 0 : 1) ? '\n\n' : '';
}

type PdfItem = { str: string; x: number; y: number; height: number };

async function pdfText(bytes: Buffer): Promise<string> {
  const { extractTextItems } = await import('unpdf');
  const { items } = await extractTextItems(new Uint8Array(bytes));
  return pdfItemsToText(items);
}

// PDFs store positioned fragments. Rebuild lines from their height on the page
// and paragraphs from the gaps between lines.
export function pdfItemsToText(pages: PdfItem[][]): string {
  const contents = removeRunningLines(pages.map(pdfLines));
  // The usual line spacing, measured across the document so that a page with
  // only a few lines does not distort it.
  const gaps = contents.flatMap((lines) => lines.slice(1).map((line, index) => Math.abs(lines[index].y - line.y))).sort((a, b) => a - b);
  const normalGap = gaps[Math.floor(gaps.length / 4)] ?? 0;
  const paragraphs: string[] = [];
  for (const lines of contents) {
    lines.forEach((line, index) => {
      const previous = lines[index - 1];
      const current = paragraphs.at(-1);
      const starts = current === undefined || (previous
        ? Math.abs(previous.y - line.y) > normalGap * 1.3 || Math.abs(previous.height - line.height) > 1.5
        // A sentence may continue across a page break.
        : /[.!?:"”“»]$/.test(current));
      if (starts) paragraphs.push(line.text);
      // “Vor- und Nachteile” keeps its hyphen; a word split at the line end does not.
      else if (/\p{Ll}-$/u.test(current) && /^\p{Ll}/u.test(line.text) && !/^(?:und|oder|bzw|sowie|bis|and|or|to)\b/.test(line.text)) paragraphs[paragraphs.length - 1] = current.slice(0, -1) + line.text;
      else paragraphs[paragraphs.length - 1] = `${current} ${line.text}`;
    });
  }
  return paragraphs.join('\n\n');
}

// Headers and footers repeat at the same edge of several pages, apart from numbers.
function removeRunningLines(pages: PdfLine[][]): PdfLine[][] {
  const key = (line: PdfLine | undefined) => line?.text.replace(/\d+/g, '#');
  const repeats = (edge: 0 | -1, line: PdfLine | undefined) => line && pages.filter((page) => key(page.at(edge)) === key(line)).length >= Math.max(2, pages.length / 2);
  let current = pages;
  for (let round = 0; round < 3; round++) {
    const next = current.map((page) => page.slice(repeats(0, page.at(0)) ? 1 : 0, repeats(-1, page.at(-1)) ? -1 : undefined));
    if (next.every((page, index) => page.length === current[index].length)) break;
    pages = current = next;
  }
  return current;
}

type PdfLine = { text: string; y: number; height: number };

function pdfLines(page: PdfItem[]): PdfLine[] {
  const lines: PdfLine[] = [];
  for (const item of page) {
    if (!item.str) continue;
    const line = lines.at(-1);
    if (line && Math.abs(line.y - item.y) <= Math.max(line.height, item.height, 1) * 0.5) {
      line.text += item.str;
      line.height = Math.max(line.height, item.height);
    } else if (item.str.trim()) lines.push({ text: item.str, y: item.y, height: item.height });
  }
  return lines
    .map((line) => ({ ...line, text: line.text.replace(/\s+/g, ' ').trim() }))
    // Standalone page numbers are layout, not text.
    .filter((line, index, all) => line.text && !((index === 0 || index === all.length - 1) && /^(?:(?:page|seite)\s*)?\d{1,3}(?:\s*(?:\/|of|von)\s*\d{1,3})?$/i.test(line.text)));
}
