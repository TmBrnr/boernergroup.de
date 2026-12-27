import 'server-only';

import { type MessageMetadata } from '@vercel/queue';
import { Actions, Card, CardText, LinkButton } from 'chat';
import { z } from 'zod';
import { serialize } from 'next-mdx-remote/serialize';
import remarkGfm from 'remark-gfm';

import { createGeneratedCover, generatedCoverAlt, prepareArticle, prepareCover, type DraftOutput, type PreparedCover } from './article';
import { AiGaveUpError, pollWithRestart, stallLimit } from './ai-retry';
import { MAX_SOURCE_LENGTH } from './documents';
import { downloadAttachment } from './downloads';
import { showReply } from './replies';
import { getPublishingChat } from './chat';
import { MAX_BRIEF_LENGTH } from './commands';
import { canManageArticles, getPublishingConfig } from './config';
import { isChangeLive } from './deployment';
import { friendlyError } from './errors';
import { deleteArticle, isArticleSlugTaken, publishArticle, readPublishedArticle } from './github';
import { checkDraftFidelity } from './draft-integrity';
import { slugify } from '@/lib/utils';
import { MAX_RESEARCH_POLL_COUNT, normalizeResearchContext, type ResearchResult } from './research-result';
import { pollDraftArticle, pollDraftLayout, pollResearchTopic, startDraftArticle, startDraftLayout, startResearchTopic } from './openai';
import { closeReviewCard, postReviewPreview } from './review-card';
import { getReviewStore, restoreCover, storedCover, ReviewBusyError, type Review } from './reviews';

import { enqueueJob } from './queue';
export { PUBLISHING_QUEUE_TOPIC } from './queue';
import { agentJobSchema, revisionJobSchema } from './agent-schema';
import { processAgent, releaseAgentTurn } from './agent';
import { processRevision, failRevision } from './revision';
import { getConversationStore } from './reviews';
const POLL_DELAY_SECONDS = 10;
const MAX_POLL_COUNT = 54;
const DEPLOY_HOOK_AFTER_POLLS = 18;
const contextSchema = z.object({ jobId: z.string().regex(/^[a-f0-9]{32}$/), threadId: z.string().min(1).max(256), requestedBy: z.string().min(1).max(128) });
const slugSchema = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const attachmentSchema = z.object({
  type: z.enum(['image', 'file', 'video', 'audio']), url: z.string().optional(), name: z.string().optional(),
  mimeType: z.string().optional(), size: z.number().int().nonnegative().optional(), width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(), fetchMetadata: z.record(z.string(), z.string()).optional(),
});
const researchSchema = z.preprocess(normalizeResearchContext, z.object({ brief: z.string(), sources: z.array(z.string()) }));
const targetSchema = z.object({ slug: slugSchema, sha: z.string(), raw: z.string() });
const draftingFields = { context: contextSchema, request: z.string().min(1).max(MAX_BRIEF_LENGTH), suppliedText: z.string().max(MAX_SOURCE_LENGTH).optional(), preserveWording: z.boolean().optional(), cover: attachmentSchema.optional(), slug: slugSchema.optional() };
const pollingFields = { ...draftingFields, target: targetSchema.optional(), responseId: z.string().min(1), pollCount: z.number().int().nonnegative() };
const publishingJobSchema = z.discriminatedUnion('stage', [
  z.object({ stage: z.literal('publish-start'), ...draftingFields, research: z.boolean().default(true) }),
  z.object({ stage: z.literal('research-poll'), ...pollingFields }),
  z.object({ stage: z.literal('draft-poll'), ...pollingFields, research: researchSchema, attempt: z.number().int().nonnegative().optional(), layout: z.boolean().optional() }),
  z.object({ stage: z.literal('delete-preview'), context: contextSchema, slug: slugSchema }),
  z.object({ stage: z.literal('approved-apply'), context: contextSchema }),
  z.object({ stage: z.literal('deployment-poll'), context: contextSchema, pollCount: z.number().int().nonnegative() }),
]);

export type PublishingJob = z.infer<typeof publishingJobSchema>;
export type QueuedCover = z.infer<typeof attachmentSchema>;
export type PublishingJobContext = z.infer<typeof contextSchema>;

const enqueue = enqueueJob;

export async function enqueuePublishingJob(input: { context: PublishingJobContext; request: string; suppliedText?: string; preserveWording?: boolean; cover?: QueuedCover; slug?: string; research?: boolean }) {
  await enqueue({ stage: 'publish-start', ...input });
}
export async function enqueueDeletionJob(input: { context: PublishingJobContext; slug: string }) {
  await enqueue({ stage: 'delete-preview', ...input });
}
export async function enqueueApprovedJob(review: Review) {
  await enqueue({ stage: 'approved-apply', context: { jobId: review.id, threadId: review.threadId, requestedBy: review.requestedBy } });
}

export async function readQueuedCover(cover: QueuedCover, threadId: string): Promise<PreparedCover> {
  return prepareCover(await downloadAttachment(cover, threadId), cover.size);
}

// Stops a draft without a preview: tells the user why, frees the thread and
// records the outcome for the agent. Used for expected outcomes, not crashes.
async function abandonDraft(context: PublishingJobContext, message: string, status: string) {
  const conversations = await getConversationStore();
  await conversations.locked(context.threadId, async () => {
    const current = await conversations.get(context.threadId);
    if (current.busyJobId === context.jobId) await conversations.save(context.threadId, { ...current, busyJobId: undefined });
  });
  await getPublishingChat().thread(context.threadId).post(message);
  await conversations.note(context.threadId, status);
}

// Optional safety net for missed Git deployments: a Vercel deploy hook rebuilds the branch.
async function triggerDeployHook(): Promise<boolean> {
  const url = process.env.VERCEL_DEPLOY_HOOK_URL?.trim();
  if (!url || !/^https:\/\/api\.vercel\.com\//.test(url)) return false;
  try {
    const response = await fetch(url, { method: 'POST', signal: AbortSignal.timeout(10_000) });
    if (!response.ok) console.warn('Vercel deploy hook failed', { status: response.status });
    return response.ok;
  } catch (error) {
    console.warn('Vercel deploy hook unavailable', error);
    return false;
  }
}

async function processJob(job: PublishingJob): Promise<void> {
  const config = getPublishingConfig();
  if (!canManageArticles(config, job.context.requestedBy)) throw new Error('The requester is no longer authorised to manage articles.');
  const store = await getReviewStore();
  const thread = getPublishingChat().thread(job.context.threadId);

  if (job.stage === 'approved-apply') {
    await store.locked(job.context.jobId, async () => {
      const review = await store.get(job.context.jobId);
      if (!review || review.threadId !== job.context.threadId || review.requestedBy !== job.context.requestedBy) return;
      if (!review.approvedBy || !canManageArticles(config, review.approvedBy)) throw new Error('This change has no valid authorised confirmation.');
      if (review.status === 'committed') {
        await enqueue({ stage: 'deployment-poll', context: job.context, pollCount: 0 }, POLL_DELAY_SECONDS);
        return;
      }
      if (review.status !== 'approved') return;
      let commitUrl: string;
      if (review.kind === 'delete') {
        if (!review.originalSha) throw new Error('This deletion has no article snapshot. Request a new preview.');
        const result = await deleteArticle({ slug: review.slug, originalSha: review.originalSha, requestedBy: review.requestedBy, approvedBy: review.approvedBy, operationId: review.id, config });
        commitUrl = result.commitUrl;
      } else {
        if (!review.article || (review.kind === 'update' && !review.originalSha)) throw new Error('This preview is incomplete. Request a new preview.');
        const result = await publishArticle({ article: review.article, cover: restoreCover(review), originalSha: review.originalSha, requestedBy: review.requestedBy, approvedBy: review.approvedBy, operationId: review.id, config });
        commitUrl = result.commitUrl;
      }
      await store.save({ ...review, status: 'committed', commitUrl });
      await enqueue({ stage: 'deployment-poll', context: job.context, pollCount: 0 }, POLL_DELAY_SECONDS);
      await closeReviewCard(thread, review, 'Approved. The website is being updated.');
      await (await getConversationStore()).note(job.context.threadId, `Preview ${review.id} (${review.kind} ${review.slug}) committed to the repository: ${commitUrl}. Live check pending.`);
    });
    return;
  }

  if (job.stage === 'deployment-poll') {
    await store.locked(job.context.jobId, async () => {
      const review = await store.get(job.context.jobId);
      if (!review || review.status !== 'committed' || review.threadId !== job.context.threadId) return;
      let live = false;
      let checked = false;
      try { live = await isChangeLive(review, config.siteUrl); checked = true; } catch (error) { console.warn('Live article check unavailable', error); }
      if (!live) {
        if (job.pollCount >= MAX_POLL_COUNT) {
          const failure = `The change is committed, but the live website did not reflect it within 9 minutes${review.deployHookRequested ? ', even after a rebuild was requested' : ''}. An administrator should check the Vercel deployment. Do not repeat the change; ask me to update the article if it needs changes.`;
          await store.save({ ...review, failure });
          await thread.post(`${failure} Recovery history: ${review.commitUrl}`);
          await (await getConversationStore()).note(job.context.threadId, `Preview ${review.id} (${review.kind} ${review.slug}) is committed but was not live after 9 minutes. The article file exists in the repository, so a new article with the same title will clash; use prepare_update for ${review.slug}.`);
        } else {
          // A missed Git webhook leaves no deployment at all. Request one rebuild after 3 minutes.
          // The flag is saved before the call, so a retried delivery never requests a second rebuild.
          if (checked && job.pollCount >= DEPLOY_HOOK_AFTER_POLLS && !review.deployHookRequested && process.env.VERCEL_DEPLOY_HOOK_URL?.trim()) {
            await store.save({ ...review, deployHookRequested: true });
            await triggerDeployHook();
          }
          await enqueue({ ...job, pollCount: job.pollCount + 1 }, POLL_DELAY_SECONDS);
        }
        return;
      }
      await closeReviewCard(thread, review, review.kind === 'delete' ? 'Deleted' : 'Published');
      await thread.post(Card({
        title: review.title,
        subtitle: review.kind === 'delete' ? 'Deleted from the website' : review.kind === 'update' ? 'The update is live' : 'The article is live',
        children: [CardText(review.change?.summary || review.description), Actions([
          LinkButton({ url: `${config.siteUrl}/newsroom${review.kind === 'delete' ? '' : `/${review.slug}`}`, label: review.kind === 'delete' ? 'Open newsroom' : 'Open article', style: 'primary' }),
          LinkButton({ url: review.commitUrl!, label: 'Version history' }),
        ])],
      }));
      await store.save({ ...review, status: 'completed', failure: undefined });
      await (await getConversationStore()).note(job.context.threadId, `Preview ${review.id} (${review.kind} ${review.slug}) verified on the live website.`);
    });
    return;
  }

  const conversations = await getConversationStore();
  if (await conversations.cancelled(job.context.jobId)) return;
  const existingReview = await store.get(job.context.jobId);
  if (existingReview) {
    if (existingReview.status === 'pending') { if (!existingReview.messageId) await postReviewPreview(thread, existingReview, config.siteUrl, store.save); await conversations.select(job.context.threadId, existingReview.id); }
    return;
  }
  if (job.stage === 'delete-preview') {
    const existing = await readPublishedArticle(job.slug, config);
    const review = await store.create({
      id: job.context.jobId, threadId: job.context.threadId, requestedBy: job.context.requestedBy,
      kind: 'delete', slug: job.slug, originalSha: existing.sha,
      title: String(existing.data.title ?? job.slug), description: String(existing.data.description ?? 'Remove this article from the website.'), sources: [],
      draft: { title: String(existing.data.title ?? job.slug), description: String(existing.data.description ?? ''), categories: Array.isArray(existing.data.categories) ? existing.data.categories.map(String) : [], coverAlt: String(existing.data.coverAlt ?? ''), body: existing.content },
      existingCover: typeof existing.data.cover === 'string' && /^\/media\/[a-z0-9/.-]+$/i.test(existing.data.cover) ? existing.data.cover : undefined,
    });
    if (await conversations.cancelled(job.context.jobId)) { await store.save({ ...((await store.get(review.id)) ?? review), status: 'cancelled' }); return; }
    await postReviewPreview(thread, review, config.siteUrl, store.save);
    if (await conversations.cancelled(job.context.jobId)) { await store.save({ ...((await store.get(review.id)) ?? review), status: 'cancelled' }); return; }
    await conversations.select(job.context.threadId, review.id);
    await conversations.note(job.context.threadId, `Preview ${review.id} shown: deletion of live article ${job.slug}.`);
    return;
  }

  const prepareDraft = async (research: ResearchResult, target?: z.infer<typeof targetSchema>, attempt = 0) => {
    const preparedCover = job.cover ? await readQueuedCover(job.cover, job.context.threadId) : undefined;
    const request = target ? `${job.request}\n\nRevise this existing article, preserving content unaffected by the requested changes:\n${target.raw}` : job.request;
    const idempotencyKey = attempt ? `${job.context.jobId}:retry-${attempt}` : job.context.jobId;
    const layout = Boolean(job.preserveWording && job.suppliedText && !target);
    const response = layout
      ? await startDraftLayout({ request, suppliedText: job.suppliedText!, research, coverDataUrl: preparedCover?.dataUrl, config, idempotencyKey })
      : await startDraftArticle({ request, suppliedText: job.suppliedText, preserveWording: job.preserveWording, research, coverDataUrl: preparedCover?.dataUrl, config, idempotencyKey });
    await enqueue({ stage: 'draft-poll', context: job.context, request: job.request, suppliedText: job.suppliedText, preserveWording: job.preserveWording, cover: job.cover, slug: job.slug, target, research, responseId: response.id, pollCount: 0, attempt, layout }, POLL_DELAY_SECONDS);
  };
  if (job.stage === 'publish-start') {
    const existing = job.slug ? await readPublishedArticle(job.slug, config) : undefined;
    const target = existing && { slug: job.slug!, sha: existing.sha, raw: existing.raw };
    if (!job.research) { await prepareDraft(normalizeResearchContext(undefined), target); return; }
    const brief = job.suppliedText ? `${job.request}\n\nSupplied article text:\n${job.suppliedText}` : job.request;
    const request = target ? `${brief}\n\nRevise the existing article below. Keep its subject and any content unaffected by the requested changes.\n\n${target.raw}` : brief;
    const response = await startResearchTopic(request, config, job.context.jobId);
    if (!response) { await prepareDraft(normalizeResearchContext(undefined), target); return; }
    await enqueue({ stage: 'research-poll', context: job.context, request: job.request, suppliedText: job.suppliedText, preserveWording: job.preserveWording, cover: job.cover, slug: job.slug, target, responseId: response.id, pollCount: 0 }, POLL_DELAY_SECONDS);
    return;
  }
  if (job.stage === 'research-poll') {
    const research = await pollResearchTopic(job.responseId, config, job.pollCount >= MAX_RESEARCH_POLL_COUNT);
    if (!research) { await enqueue({ ...job, pollCount: job.pollCount + 1 }, POLL_DELAY_SECONDS); return; }
    await prepareDraft(research, job.target);
    return;
  }
  const output = await pollWithRestart({
    attempt: job.attempt ?? 0, pollCount: job.pollCount,
    // Without a layout the model writes the whole article itself.
    stalledAfter: job.layout ? undefined : stallLimit(40_000 + (job.suppliedText?.length ?? 0)),
    poll: async (): Promise<(DraftOutput & { unusedWords?: number }) | null> => job.layout && job.suppliedText ? pollDraftLayout(job.responseId, job.suppliedText, config) : pollDraftArticle(job.responseId, config),
    wait: () => enqueue({ ...job, pollCount: job.pollCount + 1 }, POLL_DELAY_SECONDS),
    start: async (attempt) => {
      await prepareDraft(job.research, job.target, attempt);
      await showReply(thread, job.context.jobId, 'This needs a second attempt, so it takes a little longer. Your text is saved.', { onlyReplace: true });
    },
  });
  if (!output) return;
  if (output.blockingIssue !== null) {
    await abandonDraft(job.context, output.blockingIssue, `Draft ${job.context.jobId} stopped without a preview. The writer asked: ${output.blockingIssue}`);
    return;
  }
  const generated = output.draft;
  // Only text meant to be published as written is held to the fidelity check.
  const fidelity = checkDraftFidelity(job.preserveWording && !job.layout ? job.suppliedText : undefined, generated.body);
  if (!fidelity.ok) {
    await abandonDraft(job.context, `I have not prepared a preview because the draft did not keep your text. ${fidelity.reason} Please ask me again; nothing was published.`, `Draft ${job.context.jobId} was rejected by the fidelity check: ${fidelity.reason}`);
    return;
  }
  if (!job.target) {
    const slug = slugify(generated.title);
    if (await isArticleSlugTaken(slug, config)) {
      await abandonDraft(job.context, `An article already exists at ${config.siteUrl}/newsroom/${slug}, so I have not prepared a new one. Ask me to update that article with this text instead, and I will show you a preview of the replacement.`, `Draft ${job.context.jobId} blocked: a live article already uses slug ${slug}. Offer prepare_update for ${slug}.`);
      return;
    }
  }
  const draft = job.cover ? generated : { ...generated, coverAlt: generatedCoverAlt(generated) };
  const cover = job.cover ? await readQueuedCover(job.cover, job.context.threadId) : await createGeneratedCover(draft);
  const article = prepareArticle(draft, { slug: job.target?.slug, originalRaw: job.target?.raw, operationId: job.context.jobId });
  await serialize(draft.body, { mdxOptions: { remarkPlugins: [remarkGfm] } });
  const review = await store.create({
    id: job.context.jobId, threadId: job.context.threadId, requestedBy: job.context.requestedBy,
    kind: job.target ? 'update' : 'create', slug: article.slug, title: draft.title, description: draft.description,
    originalSha: job.target?.sha, originalRaw: job.target?.raw, draft, article, coverBase64: storedCover(cover), sources: job.research.sources, unusedWords: output.unusedWords,
  });
  if (await conversations.cancelled(job.context.jobId)) { await store.save({ ...((await store.get(review.id)) ?? review), status: 'cancelled' }); return; }
  await postReviewPreview(thread, review, config.siteUrl, store.save);
  if (await conversations.cancelled(job.context.jobId)) { await store.save({ ...((await store.get(review.id)) ?? review), status: 'cancelled' }); return; }
  await conversations.select(job.context.threadId, review.id);
  await conversations.note(job.context.threadId, `Preview ${review.id} shown: ${review.kind} of ${review.slug}${job.cover ? ' with the uploaded image' : ' with generated artwork'}. Awaiting explicit confirmation.`);
}

export async function processPublishingJob(payload: unknown, metadata: MessageMetadata): Promise<void> {
  const parsed = z.union([publishingJobSchema, agentJobSchema, revisionJobSchema]).safeParse(payload);
  if (!parsed.success) {
    // Legacy automatic deletion jobs must never bypass the new approval gate.
    console.error('Discarding invalid or obsolete publishing queue payload', parsed.error.flatten());
    return;
  }
  console.info('Publishing queue stage started', { jobId: parsed.data.context.jobId, stage: parsed.data.stage, responseId: 'responseId' in parsed.data ? parsed.data.responseId : undefined, deliveryCount: metadata.deliveryCount });
  try {
    const agent = agentJobSchema.safeParse(parsed.data);
    const revision = revisionJobSchema.safeParse(parsed.data);
    if (agent.success) await processAgent(agent.data);
    else if (revision.success) {
      if (!canManageArticles(getPublishingConfig(), revision.data.context.requestedBy)) throw new Error('Not authorised.');
      await processRevision(revision.data);
    } else await processJob(publishingJobSchema.parse(parsed.data));
    console.info('Publishing queue stage finished', { jobId: parsed.data.context.jobId, stage: parsed.data.stage });
  } catch (error) {
    console.error('Publishing queue job failed', { jobId: parsed.data.context.jobId, stage: parsed.data.stage, responseId: 'responseId' in parsed.data ? parsed.data.responseId : undefined, deliveryCount: metadata.deliveryCount, error });
    if (error instanceof ReviewBusyError || (metadata.deliveryCount < 3 && !(error instanceof AiGaveUpError))) throw error;
    const revision = revisionJobSchema.safeParse(parsed.data);
    if (revision.success) await failRevision(revision.data);
    if (agentJobSchema.safeParse(parsed.data).success) await releaseAgentTurn(parsed.data.context);
    const conversations = await getConversationStore();
    await conversations.locked(parsed.data.context.threadId, async () => {
      const current = await conversations.get(parsed.data.context.threadId);
      if (current.busyJobId === parsed.data.context.jobId) await conversations.save(parsed.data.context.threadId, { ...current, busyJobId: undefined });
    });
    const store = await getReviewStore();
    const review = await store.get(parsed.data.context.jobId);
    const failure = friendlyError(error);
    if (review && (review.status === 'pending' || review.status === 'approved')) await store.save({ ...review, status: 'failed', failure });
    const failedThread = getPublishingChat().thread(parsed.data.context.threadId);
    const report = review?.status === 'committed' ? `The change was saved, but I could not check whether it is live. Version history: ${review.commitUrl}` : failure;
    // A failed conversation turn answers in place. A background job posts a new
    // message, because the user is waiting for its result.
    await (agentJobSchema.safeParse(parsed.data).success ? showReply(failedThread, parsed.data.context.jobId, report) : failedThread.post(report))
      .catch((postError) => console.error('Could not report publisher failure', postError));
    await conversations.note(parsed.data.context.threadId, `Request ${parsed.data.context.jobId} (${parsed.data.stage}) failed: ${failure}`)
      .catch((noteError) => console.error('Could not record publisher failure', noteError));
  }
}
