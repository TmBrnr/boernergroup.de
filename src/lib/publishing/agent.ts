import 'server-only';
import { createHash } from 'node:crypto';
import type OpenAI from 'openai';
import { agentArguments, canConfirmSeenPreview, type AgentToolName } from './agent-contract';
import { MAX_SOURCE_LENGTH, documentKind, extractDocumentText } from './documents';
import { coverForNewDraft, coverForOperation, editorMessage, type AttachmentContext } from './image-context';
import { condenseMessage, joinSources, messageText, slackToMarkdown, type SavedText } from './text-sources';
import { pollWithRestart } from './ai-retry';
import { pollAgentResponse, startAgentResponse } from './agent-openai';
import type { AgentJob, AgentContext, QueuedImage } from './agent-schema';
import { prepareArticle, prepareCover } from './article';
import { countWords } from './draft-edits';
import { friendlyError } from './errors';
import { getPublishingChat } from './chat';
import { canManageArticles, getPublishingConfig } from './config';
import { listPublishedArticles, readPublishedArticle, readPublishedCover } from './github';
import { enqueueApprovedJob, enqueueDeletionJob, enqueuePublishingJob } from './jobs';
import { downloadAttachment } from './downloads';
import { enqueueJob } from './queue';
import { closeReviewCard, postReviewPreview } from './review-card';
import { showReply } from './replies';
import { decideStoredReview, getConversationStore, getReviewStore, storedCover } from './reviews';

const TTL = 24 * 60 * 60 * 1000;
const AGENT_POLL_SECONDS = 2;
type Turn = { input: OpenAI.Responses.ResponseInputItem[]; text: string; seenReviewId: string | null; cover?: QueuedImage; recentCover?: QueuedImage; message?: string; hasAttachments?: boolean };
export async function cancelConversation(threadId: string, userId: string) {
  if (!canManageArticles(getPublishingConfig(), userId)) throw new Error('Not authorised.');
  const conversations = await getConversationStore();
  const reviews = await getReviewStore();
  return conversations.locked(threadId, async () => {
    const current = await conversations.get(threadId);
    if (current.busyJobId) await conversations.cancelTask(current.busyJobId);
    if (current.busyTurnId) await conversations.cancelTask(current.busyTurnId);
    for (const id of current.pendingTurnIds ?? []) await conversations.cancelTask(id);
    let discarded = false;
    // The version being replaced, and a new one that was posted a moment ago.
    for (const id of new Set([current.activeReviewId, current.busyJobId])) if (id) await reviews.lockedSoon(id, async () => {
      const review = await reviews.get(id);
      if (!review || (review.status !== 'pending' && review.status !== 'editing')) return;
      await reviews.save({ ...review, status: 'cancelled' });
      await closeReviewCard(getPublishingChat().thread(threadId), review, review.kind === 'delete' ? 'Kept. Nothing was deleted.' : 'Discarded');
      discarded = true;
    });
    const working = Boolean(current.busyJobId || current.busyTurnId || current.pendingTurnIds?.length);
    await conversations.save(threadId, { ...current, busyJobId: undefined, busyTurnId: undefined, pendingTurnIds: [] });
    return discarded || working ? 'Stopped. Nothing on the website was changed.' : 'There is nothing to cancel. A change you already confirmed cannot be cancelled here.';
  });
}
export async function confirmCurrent(reviewId: string, threadId: string, userId: string, turnId?: string) {
  const conversations = await getConversationStore();
  return conversations.locked(threadId, async () => {
    const current = await conversations.get(threadId);
    if ((current.pendingTurnIds ?? []).some((id) => id !== turnId) || current.busyJobId || (current.busyTurnId && current.busyTurnId !== turnId) || current.activeReviewId !== reviewId) return 'Use the latest preview after all edits finish. This preview cannot be confirmed.';
    return decideStoredReview(await getReviewStore(), { reviewId, threadId, userId, action: 'confirm' }, (id) => canManageArticles(getPublishingConfig(), id), enqueueApprovedJob);
  });
}
async function executeTool(name: AgentToolName, raw: unknown, turn: Turn, context: AgentContext, callId: string): Promise<unknown> {
  const config = getPublishingConfig();
  const conversations = await getConversationStore();
  const reviews = await getReviewStore();
  const thread = getPublishingChat().thread(context.threadId);
  if (await conversations.cancelled(context.jobId)) throw new Error('This conversation turn was cancelled.');
  // Validate all function inputs at the application boundary, independently of model schemas.
  agentArguments[name].parse(raw);
  const current = await conversations.get(context.threadId);
  const review = current.activeReviewId ? await reviews.get(current.activeReviewId) : null;
  const operationId = createHash('sha256').update(`${context.jobId}:${callId}`).digest('hex').slice(0, 32);
  const operation = { ...context, jobId: operationId };
  const busy = async () => conversations.locked(context.threadId, async () => {
    const fresh = await conversations.get(context.threadId);
    if (await conversations.cancelled(context.jobId)) throw new Error('This conversation turn was cancelled.');
    // A redelivered step finds its own mark and simply continues.
    if (fresh.busyJobId === operationId) return;
    if (fresh.busyJobId) throw new Error('A draft change is already in progress. Wait for its preview or cancel it.');
    await conversations.save(context.threadId, { ...fresh, busyJobId: operationId });
  });
  // Lets the background job update the same reply if it needs a second attempt.
  const keepReply = async () => {
    const reply = await conversations.getReply(context.jobId);
    if (reply) await conversations.setReply(operationId, reply);
  };
  if (name === 'list_articles') return listPublishedArticles(config);
  if (name === 'read_article') {
    const { slug } = agentArguments.read_article.parse(raw);
    const article = await readPublishedArticle(slug, config);
    return { slug, metadata: article.data, body: article.content };
  }
  if (name === 'read_draft') return review ? { id: review.id, kind: review.kind, status: review.status, slug: review.slug, draft: review.draft, sources: review.sources, hasCover: Boolean(review.coverBase64), previewShownBeforeThisMessage: review.id === turn.seenReviewId && !review.unseen, canUndo: Boolean(review.previousId), busy: Boolean(current.busyJobId) } : { status: current.busyJobId ? 'preparing' : 'no draft' };
  if (name === 'read_text') {
    const [source] = await conversations.readTexts(context.threadId, [agentArguments.read_text.parse(raw).id]);
    return source;
  }
  if (name === 'cancel_preview') {
    const result = await cancelConversation(context.threadId, context.requestedBy);
    // Cancelling also ends this turn, so its answer is given here.
    await showReply(thread, context.jobId, result);
    await conversations.setReply(context.jobId, '');
    return result;
  }
  if (name === 'confirm_preview') {
    if (!review || !canConfirmSeenPreview({ text: turn.text, kind: review.kind, reviewId: review.id, seenReviewId: turn.seenReviewId, busy: Boolean(current.busyJobId), hasAttachments: turn.hasAttachments })) throw new Error('A separate explicit confirmation of an already displayed preview is required.');
    return confirmCurrent(review.id, context.threadId, context.requestedBy, context.jobId);
  }
  if (name === 'show_preview') {
    if (!review || review.status !== 'pending' || current.busyJobId || review.expiresAt <= Date.now()) return { status: review?.status ?? 'no preview', busy: Boolean(current.busyJobId) };
    await closeReviewCard(thread, review, 'Shown again below');
    await postReviewPreview(thread, review, config.siteUrl, reviews.save); return { status: 'preview shown', id: review.id };
  }
  if (name === 'create_draft') {
    const args = agentArguments.create_draft.parse(raw);
    // Resolve inputs before marking the thread busy, so a missing text or image fails cleanly.
    const suppliedText = joinSources(await conversations.readTexts(context.threadId, args.text_sources ?? []));
    if (suppliedText && suppliedText.length > MAX_SOURCE_LENGTH) throw new Error(`The document texts together have ${suppliedText.length.toLocaleString('en-US')} characters. The limit for one article is ${MAX_SOURCE_LENGTH.toLocaleString('en-US')}.`);
    const cover = coverForNewDraft(args.cover, turn.cover, turn.recentCover);
    await busy();
    await keepReply();
    await enqueuePublishingJob({ context: operation, request: args.brief, suppliedText, preserveWording: Boolean(suppliedText) && args.preserve_wording !== false, research: args.research ?? true, cover });
    return { status: 'draft preparation queued; the new version appears by itself', suppliedTextCharacters: suppliedText?.length ?? 0, cover: cover ? 'uploaded image' : 'generated artwork' };
  }
  if (name === 'prepare_delete') {
    await busy();
    await keepReply();
    await enqueueDeletionJob({ context: operation, slug: agentArguments.prepare_delete.parse(raw).slug });
    return { status: 'deletion preview queued; separate confirmation required' };
  }
  if (name === 'prepare_update') {
    const { slug } = agentArguments.prepare_update.parse(raw);
    await busy();
    const existing = await readPublishedArticle(slug, config);
    const bytes = await readPublishedCover(existing.data.cover, config);
    if (!bytes) throw new Error('Cannot preserve the existing cover. Ask an administrator to check its asset.');
    const draft = { title: String(existing.data.title), description: String(existing.data.description), categories: Array.isArray(existing.data.categories) ? existing.data.categories.map(String) : [], coverAlt: String(existing.data.coverAlt), body: existing.content };
    const article = prepareArticle(draft, { slug, originalRaw: existing.raw, operationId });
    const prepared = await reviews.create({ id: operationId, threadId: context.threadId, requestedBy: context.requestedBy, kind: 'update', slug, title: draft.title, description: draft.description, originalSha: existing.sha, originalRaw: existing.raw, draft, article, coverBase64: storedCover(await prepareCover(bytes)), sources: [], unseen: true });
    if (review?.status === 'pending' && review.id !== prepared.id) await reviews.locked(review.id, async () => {
      const old = await reviews.get(review.id); if (old?.status !== 'pending') return;
      await reviews.save({ ...old, status: 'superseded' });
      await closeReviewCard(thread, old, 'Replaced by the article opened below');
    });
    if (await conversations.cancelled(context.jobId) || await conversations.cancelled(operationId)) { await reviews.save({ ...prepared, status: 'cancelled' }); return { status: 'cancelled' }; }
    await conversations.select(context.threadId, prepared.id);
    await conversations.note(context.threadId, `Live article ${slug} opened for editing as ${prepared.id}. The unchanged copy was not shown.`);
    return { status: 'live article opened for editing; the user has not been shown anything yet', draft };
  }
  if (name === 'undo_change' && review?.id === operationId) return { status: 'previous version restored and shown; fresh confirmation required' };
  const resuming = current.busyJobId === operationId && review?.status === 'editing';
  if (!review || review.kind === 'delete' || (review.status !== 'pending' && !resuming) || review.expiresAt <= Date.now()) throw new Error('There is no current editable draft. Prepare an update or a new article first.');
  if (name === 'undo_change') {
    const previous = review.previousId ? await reviews.get(review.previousId) : null;
    if (!previous?.draft) throw new Error('There is no earlier version of this draft to go back to.');
    await busy();
    const article = prepareArticle(previous.draft, { slug: review.kind === 'update' ? review.slug : undefined, originalRaw: review.originalRaw, operationId });
    let shown = false;
    await reviews.locked(review.id, async () => {
      const fresh = await reviews.get(review.id);
      if (fresh?.status !== 'pending') throw new Error('The draft changed. Use its latest preview.');
      const restored = await reviews.create({ id: operationId, threadId: context.threadId, requestedBy: context.requestedBy, kind: review.kind, originalSha: review.originalSha, originalRaw: review.originalRaw, slug: article.slug, title: previous.title, description: previous.description, draft: previous.draft, article, coverBase64: previous.coverBase64, sources: previous.sources, previousId: previous.previousId, coverChanged: previous.coverBase64 !== review.coverBase64, change: { summary: 'Went back to the previous version.', wordsBefore: countWords(review.draft?.body ?? ''), wordsAfter: countWords(previous.draft!.body), passages: [] } });
      if (!restored.messageId) await postReviewPreview(thread, restored, config.siteUrl, reviews.save);
      await reviews.save({ ...fresh, status: 'superseded' });
      await closeReviewCard(thread, fresh, 'Undone');
      shown = true;
    });
    if (shown) await conversations.select(context.threadId, operationId);
    await conversations.note(context.threadId, `Undo: preview ${operationId} shown with the version before ${review.id}. Awaiting explicit confirmation.`);
    return { status: 'previous version restored and shown; fresh confirmation required' };
  }
  const edit = name === 'revise_draft' ? agentArguments.revise_draft.parse(raw) : agentArguments.change_cover.parse(raw);
  const coverMode = 'mode' in edit ? edit.mode : 'keep';
  const coverSource = 'source' in edit ? edit.source ?? 'current' : 'current';
  const textSources = 'text_sources' in edit ? edit.text_sources ?? [] : [];
  // Fail before the draft is locked if a text is no longer available.
  await conversations.readTexts(context.threadId, textSources);
  const cover = coverForOperation(coverMode, coverSource, turn.cover, turn.recentCover);
  await busy();
  await reviews.locked(review.id, async () => {
    const fresh = await reviews.get(review.id);
    if (resuming && fresh?.status === 'editing') return;
    if (fresh?.status !== 'pending') throw new Error('The draft changed. Use its latest preview.');
    await reviews.save({ ...fresh, status: 'editing' });
  });
  await keepReply();
  await enqueueJob({ stage: 'revision-start', context: operation, baseReviewId: review.id, instructions: 'instructions' in edit ? edit.instructions : edit.prompt, research: 'research' in edit ? edit.research : false, coverMode, coverSource, cover, textSources, preserveWording: textSources.length > 0 && 'preserve_wording' in edit && edit.preserve_wording === true } as import('./agent-schema').RevisionJob);
  return { status: 'change queued; the new version appears by itself; old approval invalid' };
}

// Saves long messages and documents word for word before the agent runs.
async function collectTexts(job: Extract<AgentJob, { stage: 'agent-start' }>): Promise<{ context: AttachmentContext; message: string }> {
  const conversations = await getConversationStore();
  const { threadId, jobId } = job.context;
  const existing = await conversations.get(threadId);
  if (!existing.texts) {
    // Threads that started before texts were saved: recover them from the history.
    for (const [index, entry] of existing.history.entries()) {
      const text = entry.role === 'user' ? messageText(entry.content) : null;
      if (text) await conversations.saveText(threadId, { key: `history:${index}:${text.length}`, origin: 'earlier message', text });
    }
  }
  const newTexts: SavedText[] = [];
  const unreadableFiles: NonNullable<AttachmentContext['unreadableFiles']> = [];
  const text = messageText(job.rawText ? slackToMarkdown(job.rawText) : job.text);
  const fromMessage = text ? await conversations.saveText(threadId, { key: `${jobId}:message`, origin: 'message', text }) : undefined;
  if (fromMessage) newTexts.push(fromMessage);
  for (const [index, file] of (job.documents ?? []).entries()) {
    const filename = file.name?.slice(0, 200) || 'attachment';
    const kind = documentKind(file);
    if (!kind) { unreadableFiles.push({ filename, reason: 'This file type cannot be read. Supported are Word (.docx), PDF, .txt and .md.' }); continue; }
    let bytes: Buffer;
    try { bytes = await downloadAttachment(file, threadId); } catch (error) {
      console.warn('Could not download the attached document', { jobId, error });
      unreadableFiles.push({ filename, reason: 'Slack did not provide the file. Please attach it again.' });
      continue;
    }
    try {
      newTexts.push(await conversations.saveText(threadId, { key: `${jobId}:file:${index}`, origin: `file ${filename}`, text: await extractDocumentText(bytes, kind) }));
    } catch (error) {
      unreadableFiles.push({ filename, reason: friendlyError(error) });
    }
  }
  const files = newTexts.filter((saved) => saved !== fromMessage).map((saved) => `[Attached ${saved.origin}, saved as ${saved.id}, ${saved.characters} characters]`);
  return {
    context: { savedTexts: (await conversations.get(threadId)).texts, newTextIds: newTexts.map((saved) => saved.id), unreadableFiles },
    message: [condenseMessage(job.text, fromMessage), ...files, ...unreadableFiles.map((file) => `[Attached file ${file.filename} could not be read: ${file.reason}]`)].join('\n'),
  };
}

export async function processAgent(job: AgentJob) {
  const config = getPublishingConfig();
  if (!canManageArticles(config, job.context.requestedBy)) throw new Error('The requester is no longer authorised.');
  const conversations = await getConversationStore();
  const state = getPublishingChat().getState();
  const key = `agent-turn:${job.context.jobId}`;
  const stopped = async () => { await showReply(getPublishingChat().thread(job.context.threadId), job.context.jobId, 'Stopped.', { onlyReplace: true }); await releaseAgentTurn(job.context); };
  if (await conversations.cancelled(job.context.jobId)) { await stopped(); return; }
  let turn = await state.get<Turn>(key);
  if (job.stage === 'agent-start') {
    if (await state.get(`agent-done:${job.context.jobId}`)) return;
    const current = await conversations.get(job.context.threadId);
    if ((current.busyTurnId && current.busyTurnId !== job.context.jobId) || (current.pendingTurnIds?.[0] && current.pendingTurnIds[0] !== job.context.jobId)) {
      if (job.pollCount >= 54) throw new Error('The previous conversation turn did not finish.');
      await enqueueJob({ ...job, pollCount: job.pollCount + 1 }, 10); return;
    }
    await conversations.locked(job.context.threadId, async () => {
      const fresh = await conversations.get(job.context.threadId);
      if (fresh.busyTurnId && fresh.busyTurnId !== job.context.jobId) throw new Error('Another conversation turn started.');
      await conversations.save(job.context.threadId, { ...fresh, busyTurnId: job.context.jobId });
    });
    if (!turn) {
      if (job.cover) await conversations.rememberImage(job.context.threadId, job.context.requestedBy, job.cover);
      const recentCover = await conversations.recentImage(job.context.threadId, job.context.requestedBy);
      const collected = await collectTexts(job);
      const { history } = await conversations.get(job.context.threadId);
      turn = { input: [...history, { role: 'user', content: editorMessage(job.text, job.cover, recentCover, collected.context) }], text: job.text, message: collected.message, hasAttachments: Boolean(job.cover || job.documents?.length), cover: job.cover, recentCover, seenReviewId: job.seenReviewId };
    }
    await state.set(key, turn, TTL);
    const response = await startAgentResponse(turn.input, config, job.context.jobId);
    await enqueueJob({ stage: 'agent-poll', context: job.context, responseId: response.id, step: 0, pollCount: 0 } as AgentJob, AGENT_POLL_SECONDS); return;
  }
  if (!turn) throw new Error('The conversation turn expired. Please send the request again.');
  if (job.step >= 8) throw new Error('The editor reached its response limit. Please split the request into smaller changes.');
  if (await state.get(`agent-done:${job.context.jobId}`)) return;
  const attempt = job.attempt ?? 0;
  const response = await pollWithRestart({
    attempt, pollCount: job.pollCount, stalledAfter: 45,
    poll: () => pollAgentResponse(job.responseId, config),
    wait: () => enqueueJob({ ...job, pollCount: job.pollCount + 1 }, AGENT_POLL_SECONDS),
    start: async (nextAttempt) => {
      const input = (await state.get<OpenAI.Responses.ResponseInputItem[]>(`${key}:step:${job.step}`)) ?? turn.input;
      const restarted = await startAgentResponse(input, config, `${job.context.jobId}:${job.step}:retry-${nextAttempt}`);
      await enqueueJob({ ...job, responseId: restarted.id, pollCount: 0, attempt: nextAttempt }, AGENT_POLL_SECONDS);
    },
  });
  if (!response) return;
  if (await conversations.cancelled(job.context.jobId)) { await stopped(); return; }
  const call = response.output.find((item) => item.type === 'function_call');
  if (call?.type === 'function_call') {
    const resultKey = `agent-tool:${job.context.jobId}:${call.call_id}`;
    let result = await state.get<{ value: unknown }>(resultKey);
    if (!result) {
      try {
        if (!(call.name in agentArguments)) throw new Error('Unknown function.');
        result = { value: await executeTool(call.name as AgentToolName, JSON.parse(call.arguments), turn, job.context, call.call_id) };
      } catch (error) {
        // An uncertain enqueue must not leave a pending task or approval permanently locked.
        const operationId = createHash('sha256').update(`${job.context.jobId}:${call.call_id}`).digest('hex').slice(0, 32);
        await conversations.locked(job.context.threadId, async () => {
          const current = await conversations.get(job.context.threadId);
          if (current.busyJobId !== operationId) return;
          await conversations.cancelTask(operationId);
          const reviews = await getReviewStore();
          if (current.activeReviewId) await reviews.locked(current.activeReviewId, async () => {
            const base = await reviews.get(current.activeReviewId!);
            if (base?.status === 'editing') await reviews.save({ ...base, status: 'pending' });
          });
          await conversations.save(job.context.threadId, { ...current, busyJobId: undefined });
        });
        result = { value: { error: friendlyError(error) } };
      }
      await state.set(resultKey, result, TTL);
    }
    // Keep reasoning and function call items, including encrypted reasoning, across stateless turns.
    const previousInput = (await state.get<OpenAI.Responses.ResponseInputItem[]>(`${key}:step:${job.step}`)) ?? turn.input;
    const replay = response.output.filter((item) => item.type === 'message' || item.type === 'function_call' || item.type === 'reasoning') as OpenAI.Responses.ResponseInputItem[];
    const input: OpenAI.Responses.ResponseInputItem[] = [...previousInput, ...replay, { type: 'function_call_output' as const, call_id: call.call_id, output: JSON.stringify(result.value) }];
    await state.set(`${key}:step:${job.step + 1}`, input, TTL);
    const next = await startAgentResponse(input, config, `${job.context.jobId}:${job.step + 1}`);
    await enqueueJob({ stage: 'agent-poll', context: job.context, responseId: next.id, step: job.step + 1, pollCount: 0 } as AgentJob, AGENT_POLL_SECONDS); return;
  }
  const text = response.output_text || 'I could not determine the requested change. Please describe which article or draft you want to edit.';
  await showReply(getPublishingChat().thread(job.context.threadId), job.context.jobId, text);
  await conversations.append(job.context.threadId, { role: 'user', content: turn.message ?? turn.text });
  await conversations.append(job.context.threadId, { role: 'assistant', content: text });
  await state.set(`agent-done:${job.context.jobId}`, true, TTL);
  await releaseAgentTurn(job.context);
}
export async function releaseAgentTurn(context: AgentContext) {
  const conversations = await getConversationStore();
  await conversations.locked(context.threadId, async () => {
    const current = await conversations.get(context.threadId);
    await conversations.save(context.threadId, { ...current, busyTurnId: current.busyTurnId === context.jobId ? undefined : current.busyTurnId, pendingTurnIds: current.pendingTurnIds?.filter((id) => id !== context.jobId) });
  });
}
