import { cleanSuppliedText } from './draft-integrity';
import { splitBlocks, type TextSource } from './draft-edits';

// Every long message and readable document in a thread is saved word for word
// under a short ID. The agent only names IDs; it never copies article text.
export type SavedText = { id: string; origin: string; key: string; characters: number; opening: string; closing: string };

export const MAX_SAVED_TEXTS = 20;
// Shorter messages are instructions, not article text.
const MIN_MESSAGE_LENGTH = 400;

export function messageText(message: string): string | null {
  const text = cleanSuppliedText(message);
  return text.length >= MIN_MESSAGE_LENGTH ? text : null;
}

export function describeText(id: string, key: string, origin: string, text: string): SavedText {
  const flat = text.replace(/\s+/g, ' ');
  return { id, key, origin, characters: text.length, opening: flat.slice(0, 280), closing: flat.slice(-160) };
}

// Keeps replayed history small: the full text stays available through its ID.
export function condenseMessage(message: string, saved?: SavedText): string {
  if (!saved || message.length <= 1_600) return message;
  return `${message.slice(0, 900)}\n[… shortened; the full message is saved as ${saved.id}, ${saved.characters} characters …]\n${message.slice(-300)}`;
}

export function joinSources(sources: TextSource[]): string | undefined {
  return sources.length ? sources.map((source) => splitBlocks(source.text).join('\n\n')).join('\n\n') : undefined;
}

// Slack's own message format, converted without touching the wording.
export function slackToMarkdown(text: string): string {
  return text
    .replace(/<((?:https?:\/\/|mailto:)[^>|]+)\|([^>]+)>/g, (_, url: string, label: string) => url.startsWith('mailto:') || label === url ? label : `[${label}](${url})`)
    .replace(/<(https?:\/\/[^>]+)>/g, '$1')
    .replace(/<#[A-Z0-9]+\|([^>]*)>/g, '#$1')
    .replace(/<![^>]*>/g, '')
    .replace(/(^|[\s("„“])\*(\S(?:[^*\n]*\S)?)\*(?=$|[\s).,;:!?"“”])/gm, '$1**$2**')
    .replace(/(^|[\s("„“])_(\S(?:[^_\n]*\S)?)_(?=$|[\s).,;:!?"“”])/gm, '$1*$2*')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

const LIST_OR_TABLE = /^\s*(?:[-*+•]\s|\d+[.)]\s|>|\||#{1,6}\s)/;

// Text files and Slack messages often put each paragraph on its own line. Give
// every paragraph its own block, but leave lists and hard-wrapped text alone.
export function separateParagraphs(text: string): string {
  const blocks = splitBlocks(text);
  const continued = blocks.flatMap((block) => block.split('\n').slice(0, -1)).filter((line) => !LIST_OR_TABLE.test(line));
  const longest = Math.max(0, ...continued.map((line) => line.length));
  const wrapped = continued.length > 1 && longest <= 100 && continued.filter((line) => line.length > longest * 0.75).length > continued.length * 0.7;
  if (wrapped) return blocks.join('\n\n');
  return blocks.map((block) => {
    if (/^\s*(?:```|<Aside>)/.test(block)) return block;
    const lines = block.split('\n').filter((line) => line.trim());
    return lines.reduce((result, line, index) => index === 0 ? line : `${result}${LIST_OR_TABLE.test(line) && LIST_OR_TABLE.test(lines[index - 1]) ? '\n' : '\n\n'}${line}`, '');
  }).join('\n\n');
}
