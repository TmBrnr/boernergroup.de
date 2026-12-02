import type { StateAdapter } from 'chat';
import type { QueuedImage } from './agent-schema';
import { UPLOADED_IMAGE_TTL_MS, type UploadedImage } from './image-context';
import { MAX_MESSAGE_LENGTH, trimHistory } from './draft-integrity';

const TTL = 7 * 24 * 60 * 60 * 1_000;
export type Conversation = {
  activeReviewId?: string;
  busyJobId?: string;
  busyTurnId?: string;
  pendingTurnIds?: string[];
  history: { role: 'user' | 'assistant'; content: string }[];
};

export function conversationStore(state: StateAdapter) {
  const key = (threadId: string) => `conversation:${threadId}`;
  const get = async (threadId: string): Promise<Conversation> =>
    (await state.get<Conversation>(key(threadId))) ?? { history: [] };
  const save = (threadId: string, conversation: Conversation) => state.set(key(threadId), conversation, TTL);
  return {
    get,
    save,
    async rememberImage(threadId: string, userId: string, cover: QueuedImage) {
      await state.set(`conversation-image:${threadId}:${userId}`, { cover, uploadedAt: Date.now() } satisfies UploadedImage, UPLOADED_IMAGE_TTL_MS);
    },
    async recentImage(threadId: string, userId: string): Promise<QueuedImage | undefined> {
      const image = await state.get<UploadedImage>(`conversation-image:${threadId}:${userId}`);
      return image && image.uploadedAt + UPLOADED_IMAGE_TTL_MS > Date.now() ? image.cover : undefined;
    },
    async locked<T>(threadId: string, operation: () => Promise<T>): Promise<T> {
      const lock = await state.acquireLock(`conversation-lock:${threadId}`, 120_000);
      if (!lock) throw new Error('This conversation is processing another change. Please try again shortly.');
      try { return await operation(); } finally { await state.releaseLock(lock); }
    },
    async select(threadId: string, reviewId: string) {
      await this.locked(threadId, async () => {
        const conversation = await get(threadId);
        if (await state.get(`cancelled-task:${reviewId}`)) return;
        if (conversation.busyJobId && conversation.busyJobId !== reviewId) return;
        if (!conversation.busyJobId && conversation.activeReviewId && conversation.activeReviewId !== reviewId) return;
        await save(threadId, { ...conversation, activeReviewId: reviewId, busyJobId: undefined });
      });
    },
    async cancelled(jobId: string) { return Boolean(await state.get(`cancelled-task:${jobId}`)); },
    async cancelTask(jobId: string) { await state.set(`cancelled-task:${jobId}`, true, TTL); },
    async append(threadId: string, message: { role: 'user' | 'assistant'; content: string }) {
      await this.locked(threadId, async () => {
        const conversation = await get(threadId);
        await save(threadId, { ...conversation, history: trimHistory([...conversation.history, { ...message, content: message.content.slice(0, MAX_MESSAGE_LENGTH) }]) });
      });
    },
    // Records what the publisher actually did, so later agent turns report
    // real outcomes instead of guessing that work is still running.
    // Best-effort: it always runs after a Slack post or state change, so a
    // failure here must never trigger a queue retry that repeats that work.
    async note(threadId: string, status: string) {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await this.append(threadId, { role: 'assistant', content: `[Publisher status, recorded by the system] ${status}` });
          return;
        } catch (error) {
          if (attempt === 2) console.warn('Could not record publisher status note', { threadId, error });
          else await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
        }
      }
    },
  };
}
