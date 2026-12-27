import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { StateAdapter } from 'chat';

import { agentArguments, agentTools, canConfirmSeenPreview } from '../src/lib/publishing/agent-contract';
import { AiGaveUpError, AiResponseError, MAX_AI_ATTEMPTS, pollWithRestart, STALLED_POLL_COUNT } from '../src/lib/publishing/ai-retry';
import type { ArticleDraft } from '../src/lib/publishing/article';
import { prepareArticle } from '../src/lib/publishing/article';
import { conversationStore } from '../src/lib/publishing/conversation-store';
import { documentKind, extractDocumentText, pdfItemsToText, wordHtmlToMarkdown } from '../src/lib/publishing/documents';
import { applyDraftEdit, applyDraftLayout, splitBlocks, type DraftEdit } from '../src/lib/publishing/draft-edits';
import { friendlyError } from '../src/lib/publishing/errors';
import { editorMessage } from '../src/lib/publishing/image-context';
import { closeReviewCard, postReviewPreview, reviewCard } from '../src/lib/publishing/review-card';
import { decideStoredReview, reviewStore } from '../src/lib/publishing/review-store';
import { condenseMessage, joinSources, messageText, separateParagraphs, slackToMarkdown } from '../src/lib/publishing/text-sources';

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url));

function memoryState() {
  const data = new Map<string, unknown>();
  const locks = new Set<string>();
  return {
    get: async (key: string) => data.get(key) ?? null,
    set: async (key: string, value: unknown) => { data.set(key, value); },
    setIfNotExists: async (key: string, value: unknown) => { if (data.has(key)) return false; data.set(key, value); return true; },
    acquireLock: async (key: string) => { if (locks.has(key)) return null; locks.add(key); return { threadId: key, token: 'lock', expiresAt: 0 }; },
    releaseLock: async (lock: { threadId: string }) => { locks.delete(lock.threadId); },
  } as unknown as StateAdapter;
}

const paragraph = (name: string) => `${name} paragraph with enough words to look like a normal part of an article about technology and time, written so that the draft is long enough.`;
const body = ['## Page 1 of 2', paragraph('First'), '## A heading', paragraph('Second'), paragraph('Third'), paragraph('Fourth'), '[Turn to page 2](#page-2)'].join('\n\n');
const draft: ArticleDraft = { title: 'Who Gets the Hour AI Saves?', description: 'A personal reflection on how AI could reshape work and time.', categories: ['AI'], coverAlt: 'An adult and a child walking beside a river.', body: `${body}\n\n${paragraph('Closing')}` };
const edit = (edits: Partial<DraftEdit['edits'][number]>[], rest: Partial<DraftEdit> = {}): DraftEdit => ({
  blockingIssue: null, summary: 'Changed it.', title: null, description: null, categories: null, ...rest,
  edits: edits.map((operation) => ({ action: 'replace', from: 'B1', to: null, text: null, source: null, ...operation }) as DraftEdit['edits'][number]),
});

// The 26 December 2026 incident: Part 2 could not be added to an existing article.
const partTwo = ['Part 2 of 2', 'Privacy and security in a democracy', paragraph('Privacy'), 'I expect a functioning democracy to deliver both {always}.', 'What I want from 2027', paragraph('Outlook')].join('\n\n');

test('a second part joins an existing article word for word and page markers go', () => {
  const { draft: next, change } = applyDraftEdit(draft, edit([
    { action: 'delete', from: 'B1' },
    { action: 'delete', from: 'B7' },
    { action: 'insert_after', from: 'B8', source: { from: 'T2.2', to: 'T2.6', headings: ['T2.2', 'T2.5'] } },
  ]), [{ id: 'T2', text: partTwo }]);
  assert.ok(next.body.startsWith(paragraph('First')));
  assert.ok(!/page [12]/i.test(next.body));
  assert.ok(!next.body.includes('Part 2 of 2'));
  assert.ok(next.body.includes(`## Privacy and security in a democracy\n\n${paragraph('Privacy')}`));
  assert.ok(next.body.endsWith(`## What I want from 2027\n\n${paragraph('Outlook')}`));
  // Characters that MDX treats as code stay readable and pass the safety check.
  assert.ok(next.body.includes('&#123;always&#125;'));
  assert.ok(prepareArticle(next).mdx.includes('Outlook'));
  assert.ok(change.wordsAfter > change.wordsBefore);
  assert.equal(change.unusedWords, 4);
});

test('a new article published as written is assembled from the supplied blocks', () => {
  const text = joinSources([{ id: 'T1', text: `Hier kommt Teil 1.\n\n${paragraph('First')}\n\nA heading\n\n${paragraph('Second')}\n\n${paragraph('Third')}` }, { id: 'T2', text: separateParagraphs(`Another heading\n${paragraph('Fourth')}\n${paragraph('Fifth')}\n${paragraph('Sixth')}`) }])!;
  const layout = { title: 'A Year of Saved Hours', description: draft.description, categories: ['AI'], coverAlt: 'A neutral placeholder.', blockingIssue: null };
  const result = applyDraftLayout({ ...layout, content: [{ text: null, source: { from: 'T1.2', to: 'T1.9', headings: ['T1.3', 'T1.6'] } }] }, [{ id: 'T1', text }]);
  assert.equal(result.draft.body, [paragraph('First'), '## A heading', paragraph('Second'), paragraph('Third'), '## Another heading', paragraph('Fourth'), paragraph('Fifth'), paragraph('Sixth')].join('\n\n'));
  assert.equal(result.unusedWords, 4);
  assert.throws(() => applyDraftLayout({ ...layout, content: [{ text: 'Please send the full article text.'.repeat(30), source: null }] }, [{ id: 'T1', text }]), /does not use/);
});

test('a small edit leaves every other paragraph untouched', () => {
  const { draft: next, change } = applyDraftEdit(draft, edit([{ from: 'B4', text: 'A shorter second paragraph.' }]), []);
  const before = splitBlocks(draft.body);
  const after = splitBlocks(next.body);
  assert.deepEqual(after.filter((_, index) => index !== 3), before.filter((_, index) => index !== 3));
  assert.equal(after[3], 'A shorter second paragraph.');
  assert.deepEqual(change.passages, ['A shorter second paragraph.']);
  const titled = applyDraftEdit(draft, edit([], { title: 'A completely new title' }), []).draft;
  assert.equal(titled.body, draft.body);
  assert.equal(titled.title, 'A completely new title');
});

test('edits that do not fit the draft are rejected instead of applied', () => {
  const invalid = (edits: Parameters<typeof edit>[0], rest?: Partial<DraftEdit>) => () => applyDraftEdit(draft, edit(edits, rest), [{ id: 'T2', text: partTwo }]);
  assert.throws(invalid([{ from: 'B99', text: 'x' }]), /does not exist/);
  assert.throws(invalid([{ from: 'B2', to: 'B4', text: 'x' }, { from: 'B3', text: 'y' }]), /same paragraph/);
  assert.throws(invalid([{ from: 'B2' }]), /nothing/);
  assert.throws(invalid([{ from: 'START', text: 'x' }]), /range/);
  assert.throws(invalid([{ action: 'insert_after', from: 'B2', source: { from: 'T2.2', to: 'T2.40', headings: [] } }]), /supplied text/);
  assert.throws(invalid([{ action: 'insert_after', from: 'B2', source: { from: 'T9.1', to: 'T9.2', headings: [] } }]), /supplied text/);
  assert.throws(invalid([]), /changes nothing/);
  assert.throws(invalid([{ action: 'delete', from: 'B1', to: 'B8' }]), /too short or too long/);
});

test('blocks keep asides and code together and split single-line paragraphs', () => {
  assert.equal(splitBlocks('One.\n\n<Aside>\n\nTwo.\n\nThree.\n\n</Aside>\n\nFour.').length, 3);
  assert.equal(splitBlocks('```\na\n\nb\n```\n\nText.').length, 2);
  assert.equal(splitBlocks('- a\n- b\n\nText.').length, 2);
});

test('every article already on the website survives a no-op split and join', async () => {
  const { getArticles } = await import('../src/lib/articles');
  for (const article of getArticles()) {
    assert.equal(splitBlocks(article.body).join('\n\n').replace(/\s+/g, ' '), article.body.trim().replace(/\s+/g, ' '), article.slug);
  }
});

test('Word, PDF and text attachments become article text', async () => {
  const word = await extractDocumentText(fixture('sample.docx'), 'docx');
  assert.match(word, /^## Privatsphäre und Sicherheit$/m);
  assert.match(word, /Größe, Übung und \*\*Straße\*\*\./);
  const pdf = await extractDocumentText(fixture('sample.pdf'), 'pdf');
  assert.match(pdf, /When AI saves me an hour, I might actually take the hour\./);
  assert.ok(pdf.split('\n\n').length >= 3, pdf);
  assert.equal(await extractDocumentText(Buffer.from('\ufeffGrüße\r\n\r\naus Dresden\u200b'), 'text'), 'Grüße\n\naus Dresden');
  assert.equal(await extractDocumentText(Buffer.from('Gr\xfc\xdfe', 'latin1'), 'text'), 'Grüße');
  await assert.rejects(extractDocumentText(Buffer.from('not a pdf'), 'pdf'), /could not be opened/);
  await assert.rejects(extractDocumentText(Buffer.from('  '), 'text'), /contains no text/);
  await assert.rejects(extractDocumentText(Buffer.alloc(70_000, 'a'), 'text'), /limit for one article/);
});

test('file types are recognised by name or type and unsupported ones are refused', () => {
  assert.equal(documentKind({ name: 'Artikel.DOCX' }), 'docx');
  assert.equal(documentKind({ name: 'part 2.txt', mimeType: 'text/plain' }), 'text');
  assert.equal(documentKind({ mimeType: 'text/plain' }), 'text');
  assert.equal(documentKind({ name: 'a.pdf' }), 'pdf');
  for (const name of ['a.pages', 'a.doc', 'a.rtf', 'a.html', 'a.mp4']) assert.equal(documentKind({ name }), null, name);
  assert.equal(documentKind({ name: 'a.rtf', mimeType: 'text/rtf' }), null);
});

test('PDF lines join into paragraphs without page numbers or broken words', () => {
  const line = (str: string, y: number, height = 10) => ({ str, x: 0, y, height });
  const text = pdfItemsToText([
    [line('A title', 700, 18), line('The first line ends with a hy-', 660), line('phen and goes on.', 646), line('A new paragraph that', 618), line('continues on', 604), line('1', 40)],
    [line('the next page.', 700), line('Last one.', 672), line('Seite 2 von 2', 40)],
  ]);
  assert.equal(text, 'A title\n\nThe first line ends with a hyphen and goes on.\n\nA new paragraph that continues on the next page.\n\nLast one.');
  assert.equal(wordHtmlToMarkdown('<h1>T</h1><p>A <a href="https://x.de/a">link</a> &amp; <em>more</em></p><ol><li>a</li><li>b</li></ol>').trim().replace(/\n{2,}/g, '\n\n'), '## T\n\nA [link](https://x.de/a) & *more*\n\n1. a\n2. b');
});

test('long messages and files are saved once under stable IDs and combined in order', async () => {
  const store = conversationStore(memoryState());
  const one = await store.saveText('thread', { key: 'm1:message', origin: 'message', text: 'Part one text.' });
  assert.equal((await store.saveText('thread', { key: 'm1:message', origin: 'message', text: 'Part one text.' })).id, one.id);
  const two = await store.saveText('thread', { key: 'm2:file:0', origin: 'file part2.docx', text: 'Part two text.' });
  assert.deepEqual([one.id, two.id], ['T1', 'T2']);
  assert.equal(joinSources(await store.readTexts('thread', ['T1', 'T2'])), 'Part one text.\n\nPart two text.');
  await assert.rejects(store.readTexts('thread', ['T3']), /No saved text T3/);
  await assert.rejects(store.readTexts('other-thread', ['T1']), /No saved text T1/);
  const context = editorMessage('Add this', undefined, undefined, { savedTexts: (await store.get('thread')).texts, newTextIds: ['T2'], unreadableFiles: [{ filename: 'a.pages', reason: 'This file type cannot be read.' }] });
  assert.match(context, /"id":"T2","origin":"file part2.docx","suppliedWithThisMessage":true/);
  assert.match(context, /a\.pages/);
});

test('messages sent at the same moment wait for each other instead of failing', async () => {
  const store = conversationStore(memoryState());
  await Promise.all(Array.from({ length: 5 }, (_, index) => store.saveText('thread', { key: `m${index}`, origin: 'message', text: `Text ${index}` })));
  assert.equal((await store.get('thread')).texts?.length, 5);
});

test('only long messages count as article text and history keeps an excerpt', () => {
  assert.equal(messageText('<@U0BOT> make it shorter'), null);
  const long = `<@U0BOT> Part 1\n${'words and more words '.repeat(200)}END`;
  const text = messageText(long)!;
  assert.ok(text.startsWith('Part 1'));
  const condensed = condenseMessage(long, { id: 'T1', key: 'k', origin: 'message', characters: text.length, opening: '', closing: '' });
  assert.ok(condensed.length < 1_400 && condensed.includes('saved as T1') && condensed.endsWith('END'));
  assert.equal(condenseMessage('short'), 'short');
});

test('tools take saved text IDs, never pasted article text', () => {
  assert.deepEqual(agentArguments.create_draft.parse({ brief: 'Format the supplied article.', research: false, text_sources: ['T1', 'T2'], preserve_wording: true, cover: 'generated' }).text_sources, ['T1', 'T2']);
  assert.throws(() => agentArguments.revise_draft.parse({ instructions: 'Add it', research: false, text_sources: ['part 2'] }));
  const revise = agentTools.find((tool) => tool.name === 'revise_draft')!;
  assert.deepEqual(revise.parameters?.required, ['instructions', 'research', 'text_sources', 'preserve_wording']);
});

test('a failed or stalled AI response starts again, then gives up in plain words', async () => {
  const run = async (attempt: number, pollCount: number, poll: () => Promise<string | null>) => {
    const calls: string[] = [];
    const result = await pollWithRestart({ attempt, pollCount, poll, start: async (next) => { calls.push(`start ${next}`); }, wait: async () => { calls.push('wait'); } });
    return { result, calls };
  };
  const failed = async () => { throw new AiResponseError('An error occurred while processing your request. Please include the request ID wfr_123.'); };
  assert.deepEqual(await run(0, 0, async () => 'done'), { result: 'done', calls: [] });
  assert.deepEqual(await run(0, 3, async () => null), { result: null, calls: ['wait'] });
  assert.deepEqual(await run(0, 3, failed), { result: null, calls: ['start 1'] });
  assert.deepEqual(await run(0, STALLED_POLL_COUNT, async () => null), { result: null, calls: ['start 1'] });
  await assert.rejects(run(MAX_AI_ATTEMPTS - 1, 0, failed), (error: Error) => error instanceof AiGaveUpError && !/wfr_|OpenAI/.test(error.message));
  await assert.rejects(run(MAX_AI_ATTEMPTS - 1, 0, async () => { throw new AiResponseError('Request blocked.'); }), /declined/);
  // Network problems are left to the queue, which redelivers the same step.
  await assert.rejects(run(0, 0, async () => { throw new Error('ECONNRESET'); }), /ECONNRESET/);
  assert.ok(!/wfr_/.test(friendlyError(new AiResponseError('OpenAI did not complete the agent response: wfr_1'))));
});

test('a new version is one compact message without the article text', async () => {
  const store = reviewStore(memoryState());
  const long = `${draft.body}\n\n${paragraph('Long').repeat(150)}`;
  const base = { threadId: 'thread', requestedBy: 'user', kind: 'update' as const, slug: 'draft', title: draft.title, description: draft.description, sources: [], draft: { ...draft, body: long } };
  const review = await store.create({ ...base, id: 'a'.repeat(32), unseen: true, change: { summary: 'Shortened the introduction.', wordsBefore: 1200, wordsAfter: 1100, passages: ['The new introduction.'] } });
  const posted: unknown[] = [];
  const shown = await postReviewPreview({ post: async (message) => { posted.push(message); return { id: '171.1' }; } }, review, 'https://example.com', store.save);
  assert.equal(posted.length, 1);
  const card = JSON.stringify(posted[0]);
  assert.ok(card.length < 2_500, String(card.length));
  assert.ok(card.includes('Shortened the introduction.') && card.includes('The new introduction.') && card.includes('1,200 → 1,100 words'));
  assert.ok(card.includes(`https://example.com/publisher/preview/${review.token}`));
  assert.ok(!card.includes('Long paragraph'));
  assert.equal(shown.messageId, '171.1');
  assert.equal((await store.get(review.id))?.unseen, undefined);
  assert.ok(JSON.stringify(reviewCard({ ...review, unusedWords: 900 }, 'https://example.com')).includes('About 900 words of the text you sent are not in this version'));

  const edits: unknown[] = [];
  const thread = { id: 'thread', adapter: { editMessage: async (...args: unknown[]) => { edits.push(args); } } };
  await closeReviewCard(thread, shown, 'Replaced by a newer version below');
  assert.equal(edits.length, 1);
  assert.ok(!JSON.stringify(edits[0]).includes('publisher-confirm'));
  await closeReviewCard({ ...thread, adapter: { editMessage: async () => { throw new Error('message_not_found'); } } }, shown, 'Replaced');
});

test('publishing the attached text never confirms the version shown before', () => {
  const input = { text: 'Teil 2, bitte veröffentlichen', kind: 'create' as const, reviewId: 'v1', seenReviewId: 'v1', busy: false };
  assert.ok(canConfirmSeenPreview(input));
  assert.equal(canConfirmSeenPreview({ ...input, hasAttachments: true }), false);
});

test('pasted Slack text keeps links, numbers and special characters', () => {
  assert.equal(
    slackToMarkdown('Siehe *fett*, _kursiv_ und <https://x.de/a|Studie> &amp; <https://y.de>.\n26. Dezember war schön. 2 * 3 = 6, snake_case_name'),
    'Siehe **fett**, *kursiv* und [Studie](https://x.de/a) & https://y.de.\n26. Dezember war schön. 2 * 3 = 6, snake_case_name',
  );
});

test('paragraphs on single lines are separated, wrapped lines and lists are not', () => {
  const long = 'This is a whole paragraph that is clearly longer than one hundred characters, because its author never pressed enter inside it.';
  assert.equal(splitBlocks(separateParagraphs(`My title\n\n${long}\n${long}\nHeading\n${long}`)).length, 5);
  assert.equal(splitBlocks(separateParagraphs('Intro:\n- a\n- b\n1. c\nAfter the list.')).length, 3);
  const wrapped = 'These lines were wrapped by an editor at a fixed width, so they\nbelong together even though every one of them ends with a line\nbreak somewhere in the middle of a sentence like this.';
  assert.equal(splitBlocks(separateParagraphs(`${wrapped}\n\n${wrapped}`)).length, 2);
});

test('nested Word lists, running PDF headers and suspended hyphens survive', () => {
  assert.equal(wordHtmlToMarkdown('<p>Vor</p><ol><li>First<ul><li>x</li><li>y</li></ul></li><li>Second</li></ol><p>Nach</p>').trim().replace(/\n{3,}/g, '\n\n'), 'Vor\n\n1. First\n   - x\n   - y\n2. Second\n\nNach');
  const line = (str: string, y: number) => ({ str, x: 0, y, height: 10 });
  const page = (number: number, ...lines: string[]) => [line('Report header', 780), ...lines.map((text, index) => line(text, 740 - index * 14)), line(`Vertraulich, Seite ${number}`, 30)];
  assert.equal(pdfItemsToText([page(1, 'Die Vor-', 'und Nachteile sind', 'bekannt und werden'), page(2, 'hier erklärt.')]), 'Die Vor- und Nachteile sind bekannt und werden hier erklärt.');
});

test('the card names removals and metadata changes beside the quoted passage', () => {
  const { change } = applyDraftEdit(draft, edit([{ from: 'B2', text: paragraph('New') }, { action: 'delete', from: 'B3', to: 'B4' }], { description: 'A different description that is long enough to pass the check.' }), []);
  assert.deepEqual(change.notes, ['2 paragraphs removed', 'description changed']);
});

test('cancelling waits for a version that is just being posted', async () => {
  const store = reviewStore(memoryState());
  const order: string[] = [];
  await Promise.all([
    store.locked('r', async () => { await new Promise((resolve) => setTimeout(resolve, 300)); order.push('posted'); }),
    store.lockedSoon('r', async () => { order.push('cancelled'); }),
  ]);
  assert.deepEqual(order, ['posted', 'cancelled']);
});

test('a version the user has not seen cannot be confirmed', async () => {
  const store = reviewStore(memoryState());
  const review = await store.create({ id: 'c'.repeat(32), threadId: 'thread', requestedBy: 'user', kind: 'update', slug: 'draft', title: 'Draft', description: 'D', sources: [], unseen: true });
  let mutations = 0;
  const confirm = () => decideStoredReview(store, { reviewId: review.id, threadId: 'thread', userId: 'user', action: 'confirm' }, () => true, async () => { mutations++; });
  assert.match(await confirm(), /has not been shown/);
  assert.equal(mutations, 0);
  await store.save({ ...review, unseen: undefined });
  await confirm();
  assert.equal(mutations, 1);
});
