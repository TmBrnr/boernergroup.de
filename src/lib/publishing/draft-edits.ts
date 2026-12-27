import { z } from 'zod';

import { articleDraftSchema, type ArticleDraft } from './article';

// Edits work on numbered blocks (paragraphs, headings, lists). The writer says
// what to change and the code applies it, so untouched text cannot drift and
// supplied text is inserted exactly as the author wrote it.

export type TextSource = { id: string; text: string };

const blockId = z.string().regex(/^(?:START|B\d{1,4})$/);
const sourceBlockId = z.string().regex(/^T\d{1,3}\.\d{1,4}$/);

const sourceRange = z.object({ from: sourceBlockId, to: sourceBlockId, headings: z.array(sourceBlockId).max(80) });

export const draftEditSchema = z.object({
  blockingIssue: z.string().max(600).nullable(),
  summary: z.string().max(400),
  title: z.string().max(120).nullable(),
  description: z.string().max(320).nullable(),
  categories: z.array(z.string().max(40)).max(5).nullable(),
  edits: z.array(z.object({
    action: z.enum(['replace', 'insert_after', 'delete']),
    from: blockId,
    to: blockId.nullable(),
    text: z.string().max(60_000).nullable(),
    source: sourceRange.nullable(),
  })).max(120),
});
export type DraftEdit = z.infer<typeof draftEditSchema>;

// A new article from text to be published as written. The writer supplies the
// metadata and structure; the text itself is assembled from the source blocks.
export const draftLayoutSchema = articleDraftSchema.omit({ body: true }).extend({
  blockingIssue: z.string().max(600).nullable(),
  content: z.array(z.object({ text: z.string().max(5_000).nullable(), source: sourceRange.nullable() })).max(80),
});
export type DraftLayout = z.infer<typeof draftLayoutSchema>;

export type DraftChange = { summary: string; wordsBefore: number; wordsAfter: number; passages: string[]; unusedWords?: number; notes?: string[] };

// Marks model output that does not fit the draft. A new attempt can fix it.
export class InvalidEditError extends Error {
  constructor(message: string) { super(message); this.name = 'InvalidEditError'; }
}

// The request is already fulfilled. Trying again would not help.
export class NothingToChangeError extends Error {
  constructor() { super('The edit changes nothing.'); this.name = 'NothingToChangeError'; }
}

export function splitBlocks(text: string): string[] {
  const source = text.replace(/\r\n?/g, '\n').trim();
  const blocks: string[] = [];
  let open: string[] | null = null;
  let closes: RegExp | null = null;
  for (const part of source.split(/\n\s*\n/)) {
    if (open) {
      open.push(part);
      if (closes!.test(part)) { blocks.push(open.join('\n\n')); open = null; }
      continue;
    }
    const fence = /^\s*```/.test(part) && (part.match(/^\s*```/gm)?.length ?? 0) % 2 === 1;
    const aside = part.lastIndexOf('<Aside>') > part.lastIndexOf('</Aside>');
    if (fence || aside) { open = [part]; closes = fence ? /^\s*```\s*$/m : /<\/Aside>/; continue; }
    if (part.trim()) blocks.push(part.replace(/^\n+|\s+$/g, ''));
  }
  if (open) blocks.push(open.join('\n\n'));
  return blocks;
}

export function numberBlocks(blocks: string[], prefix: string): string {
  return blocks.map((block, index) => `[${prefix}${index + 1}]\n${block}`).join('\n\n');
}

export function countWords(text: string): number {
  return text.match(/[\p{L}\p{N}][\p{L}\p{N}'’.-]*/gu)?.length ?? 0;
}

// Plain text from people may contain characters that MDX would treat as code.
export function escapeForMdx(text: string): string {
  return text
    .replace(/\{/g, '&#123;')
    .replace(/\}/g, '&#125;')
    .replace(/<(?!\/?Aside>)/g, '&lt;')
    .replace(/^(\s*)(im|ex)port(?=\s)/gm, (_, space, start) => `${space}&#${start.charCodeAt(0)};${start.slice(1)}port`);
}

function sourceText(range: z.infer<typeof sourceRange>, sources: TextSource[], used: Set<string>): string {
  const [id, first] = range.from.split('.');
  const [lastId, last] = range.to.split('.');
  const source = sources.find((candidate) => candidate.id === id);
  const blocks = source ? splitBlocks(source.text) : [];
  const start = Number(first) - 1;
  const end = Number(last) - 1;
  if (!source || id !== lastId || start < 0 || end < start || end >= blocks.length) {
    throw new InvalidEditError(`The edit refers to supplied text that does not exist: ${range.from} to ${range.to}.`);
  }
  for (let index = start; index <= end; index++) used.add(`${id}.${index + 1}`);
  const headings = new Set(range.headings);
  return blocks.slice(start, end + 1).map((block, offset) => {
    const text = escapeForMdx(block);
    return headings.has(`${id}.${start + offset + 1}`) ? `## ${text.replace(/^#+\s*/, '').replace(/^\*\*(.*)\*\*$/s, '$1').replace(/\s*\n\s*/g, ' ')}` : text;
  }).join('\n\n');
}

function countUnused(sources: TextSource[], used: Set<string>): number {
  return sources
    .flatMap((source) => splitBlocks(source.text).filter((_, index) => !used.has(`${source.id}.${index + 1}`)))
    .reduce((total, block) => total + countWords(block), 0);
}

export function applyDraftLayout(layout: DraftLayout, sources: TextSource[]): { draft: ArticleDraft; unusedWords: number } {
  const used = new Set<string>();
  const body = layout.content
    .flatMap((part) => [part.source ? sourceText(part.source, sources, used) : '', part.text?.trim() ?? ''])
    .filter(Boolean).join('\n\n');
  if (!used.size) throw new InvalidEditError('The draft does not use the supplied text.');
  const { title, description, categories, coverAlt } = layout;
  const valid = articleDraftSchema.safeParse({ title, description, categories, coverAlt, body });
  if (!valid.success) throw new InvalidEditError('The draft would be too short or too long for the website.');
  return { draft: valid.data, unusedWords: countUnused(sources, used) };
}

export function applyDraftEdit(draft: ArticleDraft, edit: DraftEdit, sources: TextSource[]): { draft: ArticleDraft; change: DraftChange } {
  const blocks = splitBlocks(draft.body);
  const replaced = new Map<number, string | null>();
  const inserted = new Map<number, string[]>();
  const passages: string[] = [];
  const used = new Set<string>();
  let removed = 0;
  // Index 0 is the start of the article; block n has index n.
  const position = (id: string) => {
    const index = id === 'START' ? 0 : Number(id.slice(1));
    if (index > blocks.length || (id !== 'START' && index < 1)) throw new InvalidEditError(`The edit refers to a paragraph that does not exist: ${id}.`);
    return index;
  };
  for (const operation of edit.edits) {
    const from = position(operation.from);
    const content = [operation.source ? sourceText(operation.source, sources, used) : '', operation.text?.trim() ?? ''].filter(Boolean).join('\n\n');
    if (operation.action === 'insert_after') {
      if (!content) throw new InvalidEditError('The edit inserts nothing.');
      inserted.set(from, [...(inserted.get(from) ?? []), content]);
      passages.push(content);
      continue;
    }
    const to = operation.to ? position(operation.to) : from;
    if (from < 1 || to < from) throw new InvalidEditError('The edit has an invalid paragraph range.');
    if (operation.action === 'replace' && !content) throw new InvalidEditError('The edit replaces text with nothing.');
    for (let index = from; index <= to; index++) {
      if (replaced.has(index)) throw new InvalidEditError('Two edits change the same paragraph.');
      replaced.set(index, index === from && operation.action === 'replace' ? content : null);
    }
    removed += Math.max(0, to - from + 1 - (operation.action === 'replace' ? splitBlocks(content).length : 0));
    if (operation.action === 'replace') passages.push(content);
  }
  const result = [...(inserted.get(0) ?? [])];
  blocks.forEach((block, offset) => {
    const index = offset + 1;
    const kept = replaced.has(index) ? replaced.get(index) : block;
    if (kept) result.push(kept);
    result.push(...(inserted.get(index) ?? []));
  });
  const next: ArticleDraft = {
    ...draft,
    title: edit.title?.trim() || draft.title,
    description: edit.description?.trim() || draft.description,
    categories: edit.categories?.length ? edit.categories : draft.categories,
    body: edit.edits.length ? result.join('\n\n') : draft.body,
  };
  if (next.title === draft.title && next.description === draft.description && next.body === draft.body && next.categories.join() === draft.categories.join()) {
    throw new NothingToChangeError();
  }
  const valid = articleDraftSchema.safeParse(next);
  if (!valid.success) {
    const field = String(valid.error.issues[0]?.path[0] ?? 'article');
    throw new InvalidEditError(`The edited ${field} would be too short or too long for the website.`);
  }
  // When supplied text was inserted, report how much of it was left out.
  const unusedWords = used.size ? countUnused(sources, used) : 0;
  // Stated by the code, so nothing beside the quoted passage goes unnoticed.
  const notes = [
    removed ? `${removed} paragraph${removed === 1 ? '' : 's'} removed` : '',
    next.title !== draft.title ? 'title changed' : '',
    next.description !== draft.description ? 'description changed' : '',
    next.categories.join() !== draft.categories.join() ? 'categories changed' : '',
  ].filter(Boolean);
  return { draft: valid.data, change: { notes, unusedWords, summary: edit.summary.trim(), wordsBefore: countWords(draft.body), wordsAfter: countWords(next.body), passages } };
}
