// Longest Slack message the publisher accepts. Longer text is rejected with a
// clear message instead of being cut off silently.
export const MAX_MESSAGE_LENGTH = 40_000;
// The fidelity check only applies to substantial supplied text.
const MIN_WORDS_FOR_FIDELITY = 300;
const MIN_LENGTH_RATIO = 0.6;
const MIN_VOCABULARY_COVERAGE = 0.6;

// Keeps the author's text intact: removes only leading bot mentions and the
// attachment metadata, and turns Slack links into Markdown links with labels.
export function cleanSuppliedText(text: string): string {
  return text
    .replace(/\n*PUBLISHER ATTACHMENT CONTEXT[\s\S]*$/, '')
    .replace(/^\s*(?:<@[^>]+>\s*)+/, '')
    .replace(/<(https?:\/\/[^>|]+)\|([^>]+)>/g, '[$2]($1)')
    .replace(/<(https?:\/\/[^>|]+)>/g, '$1')
    .trim();
}

function words(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[`*_#>[\]()!]/g, ' ')
    .split(/[^\p{L}\p{N}']+/u)
    .filter(Boolean);
}

export type FidelityResult = { ok: true } | { ok: false; reason: string };

// Catches drafts that dropped or replaced the author's text, such as a reply
// to the user written into the article body.
export function checkDraftFidelity(suppliedText: string | undefined, body: string): FidelityResult {
  if (!suppliedText) return { ok: true };
  const source = words(suppliedText);
  if (source.length < MIN_WORDS_FOR_FIDELITY) return { ok: true };
  const draft = words(body);
  if (draft.length < source.length * MIN_LENGTH_RATIO) {
    return { ok: false, reason: `The draft kept only ${draft.length} of about ${source.length} words from the supplied text.` };
  }
  const vocabulary = new Set(source.filter((word) => word.length >= 5));
  const present = new Set(draft);
  const covered = [...vocabulary].filter((word) => present.has(word)).length;
  if (vocabulary.size && covered / vocabulary.size < MIN_VOCABULARY_COVERAGE) {
    return { ok: false, reason: 'The draft no longer matches most of the supplied text.' };
  }
  return { ok: true };
}

// Bounds the history replayed to the agent by total size as well as count.
export function trimHistory<T extends { content: string }>(history: T[], maxEntries = 24, maxChars = 120_000): T[] {
  const recent = history.slice(-maxEntries);
  let total = 0;
  let start = recent.length;
  while (start > 0 && total + recent[start - 1].content.length <= maxChars) {
    total += recent[start - 1].content.length;
    start--;
  }
  return recent.slice(start);
}
