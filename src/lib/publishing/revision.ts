import 'server-only';
import { serialize } from 'next-mdx-remote/serialize';
import remarkGfm from 'remark-gfm';
import { createGeneratedCover, generatedCoverAlt, prepareArticle, prepareCover, type ArticleDraft } from './article';
import { pollAgentResponse, startCoverImage, startCoverCaption, parseCoverCaption } from './agent-openai';
import type { RevisionJob } from './agent-schema';
import { getPublishingChat } from './chat';
import { getPublishingConfig } from './config';
import { isArticleSlugTaken } from './github';
import { readQueuedCover } from './jobs';
import { pollWithRestart, stallLimit } from './ai-retry';
import { applyDraftEdit, InvalidEditError, NothingToChangeError, type DraftChange } from './draft-edits';
import { checkDraftFidelity } from './draft-integrity';
import { showReply } from './replies';
import { joinSources } from './text-sources';
import { startDraftEdit, pollDraftEdit, startResearchTopic, pollResearchTopic, type ResearchResult } from './openai';
import { MAX_RESEARCH_POLL_COUNT, normalizeResearchContext } from './research-result';
import { enqueueJob } from './queue';
import { closeReviewCard, postReviewPreview } from './review-card';
import { getConversationStore, getReviewStore, restoreCover, storedCover } from './reviews';

type Revision = { instructions: string; research: ResearchResult; draft: ArticleDraft; coverBase64?: string; change?: DraftChange; coverPrompt?: string; textSources?: string[]; preserveWording?: boolean };
const TTL = 24 * 60 * 60 * 1000;
export async function processRevision(job: RevisionJob) {
  const config = getPublishingConfig();
  const conversations = await getConversationStore();
  const reviews = await getReviewStore();
  const base = await reviews.get(job.baseReviewId);
  const completed = await reviews.get(job.context.jobId);
  if (completed?.status === 'pending' && base?.status === 'superseded' && !await conversations.cancelled(job.context.jobId)) { await conversations.select(job.context.threadId, completed.id); return; }
  if (!base || base.threadId !== job.context.threadId || base.status !== 'editing' || !base.draft || await conversations.cancelled(job.context.jobId)) return;
  const state = getPublishingChat().getState();
  const key = `revision:${job.context.jobId}`;
  const thread = getPublishingChat().thread(job.context.threadId);
  const next = async (stage: string, responseId: string, attempt = 0) => enqueueJob({ stage, context: job.context, baseReviewId: base.id, responseId, pollCount: 0, attempt } as RevisionJob, 10);
  const attemptKey = (attempt: number) => attempt ? `${job.context.jobId}:retry-${attempt}` : job.context.jobId;
  let revision = await state.get<Revision>(key);
  if (revision) revision.research = normalizeResearchContext(revision.research);
  const readSources = (result: Revision) => conversations.readTexts(job.context.threadId, result.textSources ?? []);
  const startText = async (result: Revision, attempt = 0, rejected?: string) => {
    await state.set(key, result, TTL);
    const response = await startDraftEdit({ instructions: rejected ? `${result.instructions}\n\n(A previous attempt was rejected: ${rejected} Check the block numbers against the draft.)` : result.instructions, draft: base.draft!, sources: await readSources(result), preserveWording: result.preserveWording, research: result.research, config, idempotencyKey: attemptKey(attempt) });
    await next('revision-text-poll', response.id, attempt);
  };
  const startImage = async (result: Revision, attempt = 0) => {
    let source: string | undefined;
    if (result.coverPrompt === 'edit-upload') source = `data:image/jpeg;base64,${result.coverBase64}`;
    else if (result.coverPrompt === 'edit-current') source = restoreCover(base).dataUrl;
    const response = await startCoverImage(`${base.title}. ${result.instructions}`, source, config, attemptKey(attempt));
    await next('revision-image-poll', response.id, attempt);
  };
  const startCaption = async (result: Revision, attempt = 0) => {
    const response = await startCoverCaption(`data:image/jpeg;base64,${result.coverBase64}`, config, attemptKey(attempt));
    await next('revision-caption-poll', response.id, attempt);
  };
  const finish = async (result: Revision) => {
    if (await conversations.cancelled(job.context.jobId)) return;
    const article = prepareArticle(result.draft, { slug: base.kind === 'update' ? base.slug : undefined, originalRaw: base.originalRaw, operationId: job.context.jobId });
    if (base.kind === 'create' && await isArticleSlugTaken(article.slug, config)) {
      await stopRevision(job, `An article already exists at ${config.siteUrl}/newsroom/${article.slug}, so this new article cannot use that title. Ask me to update the existing article instead, or choose a different title.`, `Revision ${job.context.jobId} blocked: a live article already uses slug ${article.slug}. The previous preview ${base.id} is still current.`);
      return;
    }
    await serialize(result.draft.body, { mdxOptions: { remarkPlugins: [remarkGfm] } });
    let ready = false;
    await reviews.locked(base.id, async () => {
      if ((await reviews.get(base.id))?.status !== 'editing' || await conversations.cancelled(job.context.jobId)) return;
      const review = await reviews.create({ id: job.context.jobId, threadId: base.threadId, requestedBy: job.context.requestedBy, kind: base.kind, originalSha: base.originalSha, originalRaw: base.originalRaw, slug: article.slug, title: result.draft.title, description: result.draft.description, draft: result.draft, article, coverBase64: result.coverBase64 ?? base.coverBase64, sources: result.research.sources, change: result.change, unusedWords: result.change?.unusedWords, coverChanged: Boolean(result.coverBase64), previousId: base.id });
      // A repeated delivery finds the version already created and does not post it twice.
      if (!review.messageId) await postReviewPreview(thread, review, config.siteUrl, reviews.save);
      if (await conversations.cancelled(job.context.jobId)) { await reviews.save({ ...((await reviews.get(review.id)) ?? review), status: 'cancelled' }); await closeReviewCard(thread, await reviews.get(review.id), 'Discarded'); return; }
      await reviews.save({ ...base, status: 'superseded' });
      await closeReviewCard(thread, base, 'Replaced by a newer version below');
      ready = true;
    });
    if (ready) {
      await conversations.select(base.threadId, job.context.jobId);
      await conversations.note(base.threadId, `Preview ${job.context.jobId} shown: revised ${base.kind} of ${article.slug}, replacing preview ${base.id}. Awaiting explicit confirmation.`);
    }
  };
  if (job.stage === 'revision-start') {
    revision = revision ?? { instructions: job.instructions, research: { brief: 'Preserve the existing factual claims and citations. Only make the requested changes.', sources: base.sources }, draft: base.draft, textSources: job.textSources, preserveWording: job.preserveWording };
    await state.set(key, revision, TTL);
    if (job.coverMode !== 'keep') {
      if (job.coverMode === 'upload' || job.coverMode === 'abstract') {
        if (job.coverMode === 'upload' && !job.cover) throw new Error('Attach an image and mention me to use it as the cover.');
        const cover = job.coverMode === 'upload' ? await readQueuedCover(job.cover!, base.threadId) : await createGeneratedCover({ ...base.draft, title: `${base.title}: ${job.instructions}` });
        revision.coverBase64 = storedCover(cover);
        if (job.coverMode === 'abstract') {
          revision.draft = { ...base.draft, coverAlt: generatedCoverAlt(base.draft) };
          await finish(revision); return;
        }
        await state.set(key, revision, TTL);
        await startCaption(revision); return;
      }
      if (job.coverMode === 'edit') {
        revision.coverPrompt = job.coverSource === 'upload' ? 'edit-upload' : 'edit-current';
        if (job.coverSource === 'upload') {
          if (!job.cover) throw new Error('Attach an image and mention me to edit it.');
          revision.coverBase64 = storedCover(await readQueuedCover(job.cover, base.threadId));
        }
        await state.set(key, revision, TTL);
      }
      await startImage(revision); return;
    }
    if (job.research) {
      const response = await startResearchTopic(`${job.instructions}\n\nExisting article:\n${base.draft.body}`, config, job.context.jobId);
      if (response) { await next('revision-research-poll', response.id); return; }
    }
    await startText(revision); return;
  }
  if (!revision) throw new Error('Revision state expired. Request the change again.');
  const current = revision;
  const attempt = job.attempt ?? 0;
  const restart = (start: (result: Revision, attempt: number, rejected?: string) => Promise<void>) => async (nextAttempt: number, rejected?: string) => {
    await start(current, nextAttempt, rejected);
    await showReply(thread, job.context.jobId, 'This needs a second attempt, so it takes a little longer. Your draft is safe.', { onlyReplace: true });
  };
  const retry = () => enqueueJob({ ...job, pollCount: job.pollCount + 1 }, 10);
  if (job.stage === 'revision-research-poll') {
    const research = await pollResearchTopic(job.responseId, config, job.pollCount >= MAX_RESEARCH_POLL_COUNT);
    if (!research) { await retry(); return; }
    revision.research = { brief: research.brief || revision.research.brief, sources: [...new Set([...base.sources, ...research.sources])] };
    await startText(revision); return;
  }
  if (job.stage === 'revision-text-poll') {
    const sources = await readSources(current);
    const output = await pollWithRestart({
      attempt, pollCount: job.pollCount, stalledAfter: stallLimit(base.draft.body.length), wait: retry, start: restart(startText),
      poll: async () => {
        const edit = await pollDraftEdit(job.responseId, config);
        if (!edit) return null;
        if (edit.blockingIssue?.trim()) return { blockingIssue: edit.blockingIssue.trim() };
        let result: ReturnType<typeof applyDraftEdit>;
        try { result = applyDraftEdit(base.draft!, edit, sources); } catch (error) {
          if (error instanceof NothingToChangeError) return { blockingIssue: 'I changed nothing, because the current version already matches this request. If you expected a difference, tell me which part you mean.' };
          throw error;
        }
        // Text inserted by reference is exact. If the editor retyped it instead,
        // check that it kept the author's wording.
        const retyped = current.preserveWording && !edit.edits.some((operation) => operation.source);
        const fidelity = checkDraftFidelity(retyped ? joinSources(sources) : undefined, result.draft.body);
        if (!fidelity.ok) throw new InvalidEditError(fidelity.reason);
        return { ...result, blockingIssue: null };
      },
    });
    if (!output) return;
    if (output.blockingIssue !== null) {
      await stopRevision(job, output.blockingIssue, `Revision ${job.context.jobId} stopped; the previous preview ${base.id} is still current. The writer asked: ${output.blockingIssue}`);
      return;
    }
    await finish({ ...revision, draft: output.draft, change: output.change }); return;
  }
  const response = await pollWithRestart({
    attempt, pollCount: job.pollCount, wait: retry,
    start: restart(job.stage === 'revision-image-poll' ? startImage : startCaption),
    poll: () => pollAgentResponse(job.responseId, config),
  });
  if (!response) return;
  if (job.stage === 'revision-image-poll') {
    const image = response.output.find((item) => item.type === 'image_generation_call');
    if (!image || image.type !== 'image_generation_call' || !image.result) throw new Error('The image tool returned no image.');
    const cover = await prepareCover(Buffer.from(image.result, 'base64'));
    revision.coverBase64 = storedCover(cover);
    await state.set(key, revision, TTL);
    await startCaption(revision); return;
  }
  await finish({ ...revision, draft: { ...base.draft, coverAlt: parseCoverCaption(response) } });
}

// Ends a revision without a new preview and keeps the previous preview usable.
async function stopRevision(job: RevisionJob, message: string, status: string) {
  await failRevision(job);
  await getPublishingChat().thread(job.context.threadId).post(message);
  await (await getConversationStore()).note(job.context.threadId, status);
}

export async function failRevision(job: RevisionJob) {
  const reviews = await getReviewStore();
  await reviews.locked(job.baseReviewId, async () => {
    const base = await reviews.get(job.baseReviewId);
    if (base?.status === 'editing') await reviews.save({ ...base, status: 'pending' });
  });
  const conversations = await getConversationStore();
  await conversations.locked(job.context.threadId, async () => {
    const current = await conversations.get(job.context.threadId);
    if (current.busyJobId === job.context.jobId) await conversations.save(job.context.threadId, { ...current, busyJobId: undefined });
  });
}
