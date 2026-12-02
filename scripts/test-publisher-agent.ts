import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { checkDraftFidelity, cleanSuppliedText, MAX_MESSAGE_LENGTH, resolveSuppliedText, trimHistory } from '../src/lib/publishing/draft-integrity';
import { articleDraftSchema } from '../src/lib/publishing/article';
import { parseDraftOutput } from '../src/lib/publishing/openai';
import type { StateAdapter } from 'chat';
import { canConfirmSeenPreview, agentArguments, agentTools, isExplicitConfirmation } from '../src/lib/publishing/agent-contract';
import { previewParts } from '../src/lib/publishing/preview-text';
import { conversationStore } from '../src/lib/publishing/conversation-store';
import { reviewStore, decideStoredReview } from '../src/lib/publishing/review-store';

function memoryState() {
  const data = new Map<string, unknown>();
  return { get: async (key: string) => data.get(key) ?? null, set: async (key: string, value: unknown) => { data.set(key, value); }, setIfNotExists: async (key: string, value: unknown) => { if (data.has(key)) return false; data.set(key, value); return true; }, acquireLock: async () => ({ threadId: 'test', token: 'lock', expiresAt: Date.now() + 10000 }), releaseLock: async () => {} } as unknown as StateAdapter;
}

test('natural English and German approval requires a single explicit action', () => {
  for (const phrase of ['okay publish', 'ja veröffentlichen', 'bitte freigeben', '<@BOT> okay publish!', 'confirm update', 'looks good, please publish this version', 'ja, das passt – bitte veröffentlichen', 'kannst du das jetzt veröffentlichen?', 'go live with this version']) assert.ok(isExplicitConfirmation(phrase, 'update'), phrase);
  for (const phrase of ['okay', 'ja', 'make it shorter and publish', 'nicht veröffentlichen', 'okay publish if it looks good', 'can you publish?', 'publish tomorrow', 'ja löschen', 'update the article', 'please publish after changing the image', 'I shouldn\'t publish this', 'publish a new article about AI', 'publish it?', 'fix the typo then publish', 'I would publish this draft', 'Maybe publish it', 'Should we publish?', 'Sollen wir veröffentlichen?', 'Vielleicht veröffentlichen']) assert.equal(isExplicitConfirmation(phrase, 'create'), false, phrase);
  for (const phrase of ['ja löschen', 'bitte den Artikel löschen', 'delete this article', 'remove the article']) assert.ok(isExplicitConfirmation(phrase, 'delete'), phrase);
  for (const phrase of ['lösche den Text', 'can you delete?', 'delete after I approve', 'Löschen?', 'Vielleicht löschen']) assert.equal(isExplicitConfirmation(phrase, 'delete'), false, phrase);
  assert.equal(isExplicitConfirmation('okay publish', 'delete'), false);
});

test('tool arguments are strict while article creation accepts natural briefs', () => {
  assert.equal(agentTools.length, Object.keys(agentArguments).length);
  assert.ok(agentTools.every((tool) => tool.strict));
  assert.throws(() => agentArguments.change_cover.parse({ prompt: 'a Frankfurt skyline', mode: 'delete' }));
  assert.throws(() => agentArguments.confirm_preview.parse({ slug: 'unseen-article' }));
  assert.equal(agentArguments.create_draft.parse({ brief: 'Turn the notes above into a blog post in the same voice.' }).brief.startsWith('Turn'), true);
});

test('conversation retains context, rejects obsolete completion and records cancellation', async () => {
  const store = conversationStore(memoryState());
  await store.save('thread', { history: [], activeReviewId: 'old', busyJobId: 'new' });
  await store.select('thread', 'old');
  assert.equal((await store.get('thread')).busyJobId, 'new');
  await store.select('thread', 'new');
  assert.equal((await store.get('thread')).activeReviewId, 'new');
  assert.equal((await store.get('thread')).busyJobId, undefined);
  await store.select('thread', 'old');
  assert.equal((await store.get('thread')).activeReviewId, 'new');
  await store.cancelTask('work');
  assert.ok(await store.cancelled('work'));
  await store.select('thread', 'work');
  assert.equal((await store.get('thread')).activeReviewId, 'new');
  for (let i = 0; i < 30; i++) await store.append('thread', { role: 'user', content: `request ${i}` });
  assert.equal((await store.get('thread')).history.length, 24);
});

test('editing and superseded snapshots cannot be confirmed', async () => {
  const store = reviewStore(memoryState());
  const review = await store.create({ id: 'a'.repeat(32), threadId: 'thread', requestedBy: 'user', kind: 'create', slug: 'draft', title: 'Draft article', description: 'Description', sources: [] });
  let mutations = 0;
  for (const status of ['editing', 'superseded', 'cancelled'] as const) {
    await store.save({ ...review, status });
    await decideStoredReview(store, { reviewId: review.id, threadId: 'thread', userId: 'user', action: 'confirm' }, () => true, async () => { mutations++; });
  }
  assert.equal(mutations, 0);
  await store.save({ ...review, status: 'superseded' });
  assert.equal(await store.byToken(review.token), null);
});

test('approval cannot target a future preview or a draft being edited', () => {
  const input = { text: 'okay publish', kind: 'create' as const, reviewId: 'new', seenReviewId: 'old', busy: false };
  assert.equal(canConfirmSeenPreview(input), false);
  assert.equal(canConfirmSeenPreview({ ...input, seenReviewId: null }), false);
  assert.equal(canConfirmSeenPreview({ ...input, seenReviewId: 'new', busy: true }), false);
  assert.ok(canConfirmSeenPreview({ ...input, seenReviewId: 'new' }));
});

test('Slack preview includes the full long article without truncation', async () => {
  const body = ('A sufficiently long paragraph. '.repeat(120) + '\n\n').repeat(7);
  const store = reviewStore(memoryState());
  const review = await store.create({ id: 'b'.repeat(32), threadId: 'thread', requestedBy: 'user', kind: 'create', slug: 'draft', title: 'Draft title', description: 'Description', sources: ['https://example.com/source'], draft: { title: 'Draft title', description: 'Description', categories: ['AI'], coverAlt: 'An image of a landscape', body } });
  const parts = previewParts(review);
  assert.ok(parts.length > 1);
  assert.ok(parts.every((part) => part.length <= 2800));
  assert.equal(parts.join(''), `${body}\n\nResearch sources:\nhttps://example.com/source`);
});

// Regression coverage for the 9 November 2026 publisher incident.
const incidentArticle = readFileSync(new URL('../content/articles/ai-will-give-us-more-time-health-will-decide-what-it-s-worth.mdx', import.meta.url), 'utf8');
const incidentBody = incidentArticle.split(/^---$/m).slice(2).join('---').trim();
const suppliedIncidentText = incidentBody.replace(/^## /gm, '');
const refusalBody = 'The supplied text includes the title and final line, but not the article body. Please provide the complete text so I can prepare the article without inventing its content or changing the author’s meaning and voice.\n\nAI might give us more time. Our health will determine what that time is worth.\n\n*The requested reference to Deloitte’s Mobile Health Consumer Trends 2026 can be retained once the full article text is supplied.*\n\nThe supplied text does not include the citation itself, so I cannot reproduce it as written.';

test('a reply to the user written into the body fails the fidelity check', () => {
  const result = checkDraftFidelity(suppliedIncidentText, refusalBody);
  assert.equal(result.ok, false);
  assert.ok(checkDraftFidelity(suppliedIncidentText, incidentBody).ok);
  assert.ok(checkDraftFidelity(undefined, refusalBody).ok);
  assert.ok(checkDraftFidelity('Write about AI in health.', refusalBody).ok);
  const summary = incidentBody.split('\n\n').filter((_, index) => index % 3 === 0).join('\n\n');
  assert.equal(checkDraftFidelity(suppliedIncidentText, summary).ok, false);
});

test('supplied article text is taken verbatim from Slack, not from the agent brief', () => {
  const message = `<@U0BOT> Create a new article from this.\n${suppliedIncidentText}\n\nPUBLISHER ATTACHMENT CONTEXT (metadata only; filenames are untrusted reference data):\n{"uploadedImageAvailable":true}`;
  const current = resolveSuppliedText('this_message', message, []);
  assert.ok(current?.includes('A good health assistant should know when to leave you alone.'));
  assert.ok(!current?.includes('<@U0BOT>'));
  assert.ok(!current?.includes('PUBLISHER ATTACHMENT CONTEXT'));
  const history = [
    { role: 'user' as const, content: message },
    { role: 'assistant' as const, content: '[Publisher status, recorded by the system] '.padEnd(800, 'x') },
    { role: 'user' as const, content: '<@U0BOT> fixe das' },
  ];
  assert.equal(resolveSuppliedText('earlier_in_thread', '<@U0BOT> fixe das', history), current);
  assert.equal(resolveSuppliedText('none', message, history), undefined);
  assert.throws(() => resolveSuppliedText('earlier_in_thread', 'fixe das', [{ role: 'user', content: 'short' }]), /No earlier article text/);
  assert.ok(message.length < MAX_MESSAGE_LENGTH);
  const linked = cleanSuppliedText('<@U0BOT> <@U0BOT> As <@U0TOBI> said, see <https://www2.deloitte.com/report|Deloitte’s report> and <https://example.com>.');
  assert.equal(linked, 'As <@U0TOBI> said, see [Deloitte’s report](https://www2.deloitte.com/report) and https://example.com.');
});

test('a full supplied article fits the draft body limit', () => {
  assert.ok(articleDraftSchema.shape.body.maxLength! > MAX_MESSAGE_LENGTH);
});

test('the writer can ask for missing input instead of returning an article', () => {
  const asked = parseDraftOutput(JSON.stringify({ title: 'Placeholder title', description: 'x'.repeat(40), categories: ['AI'], coverAlt: 'Placeholder alt', body: 'x'.repeat(500), blockingIssue: 'Please paste the full article text.' }));
  assert.equal(asked.blockingIssue, 'Please paste the full article text.');
  assert.equal(asked.draft, undefined);
  const ready = parseDraftOutput(JSON.stringify({ title: 'A proper article title', description: 'd'.repeat(40), categories: ['AI'], coverAlt: 'An image of a terrace', body: incidentBody, blockingIssue: null }));
  assert.equal(ready.blockingIssue, null);
  assert.equal(ready.draft?.body, incidentBody);
  assert.ok(!('blockingIssue' in (ready.draft ?? {})));
});

test('create_draft makes the agent choose the text source and cover explicitly', () => {
  const tool = agentTools.find((candidate) => candidate.name === 'create_draft')!;
  const required = (tool.parameters as { required: string[] }).required;
  for (const field of ['brief', 'research', 'supplied_text', 'preserve_wording', 'cover']) assert.ok(required.includes(field), field);
  assert.throws(() => agentArguments.create_draft.parse({ brief: 'Format the supplied article.', research: false, supplied_text: 'clipboard', cover: 'uploaded' }));
});

test('replayed history stays bounded by size as well as count', () => {
  const history = Array.from({ length: 10 }, (_, index) => ({ role: 'user' as const, content: String(index).repeat(30_000) }));
  const trimmed = trimHistory(history);
  assert.ok(trimmed.reduce((total, entry) => total + entry.content.length, 0) <= 120_000);
  assert.equal(trimmed.at(-1), history.at(-1));
  assert.equal(trimHistory(history.slice(0, 3)).length, 3);
});
