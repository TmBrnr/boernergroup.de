import type { StateAdapter } from 'chat';
import type { QueuedImage } from './agent-schema';
import { UPLOADED_IMAGE_TTL_MS, type UploadedImage } from './image-context';
import { MAX_MESSAGE_LENGTH, trimHistory } from './draft-integrity';
import type { TextSource } from './draft-edits';
import { describeText, MAX_SAVED_TEXTS, separateParagraphs, type SavedText } from './text-sources';

const TTL = 7 * 24 * 60 * 60 * 1_000;
export type Conversation = {
  activeReviewId?: string;
  busyJobId?: string;
  busyTurnId?: string;
  pendingTurnIds?: string[];
  texts?: SavedText[];
  textCount?: number;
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
      // Holders only make short state changes. Waiting briefly beats failing the
      // request, which the queue would repeat much later.
      let lock = await state.acquireLock(`conversation-lock:${threadId}`, 120_000);
      for (let attempt = 0; !lock && attempt < 40; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        lock = await state.acquireLock(`conversation-lock:${threadId}`, 120_000);
      }
      if (!lock) throw new Error('This conversation is processing another change. Please try again shortly.');
      try { return await operation(); } finally { await state.releaseLock(lock); }
    },
    // Saves article text word for word. The key makes a repeated delivery of the
    // same message return the same ID instead of storing a second copy.
    async saveText(threadId: string, source: { key: string; origin: string; text: string }): Promise<SavedText> {
      const text = separateParagraphs(source.text);
      return this.locked(threadId, async () => {
        const conversation = await get(threadId);
        const existing = conversation.texts?.find((saved) => saved.key === source.key);
        if (existing) return existing;
        const count = (conversation.textCount ?? 0) + 1;
        const saved = describeText(`T${count}`, source.key, source.origin, text);
        await state.set(`conversation-text:${threadId}:${saved.id}`, text, TTL);
        await save(threadId, { ...conversation, textCount: count, texts: [...(conversation.texts ?? []), saved].slice(-MAX_SAVED_TEXTS) });
        return saved;
      });
    },
    async readTexts(threadId: string, ids: string[]): Promise<TextSource[]> {
      return Promise.all([...new Set(ids)].map(async (id) => {
        const text = await state.get<string>(`conversation-text:${threadId}:${id}`);
        if (!text) throw new Error(`No saved text ${id} is available in this thread. Attach the document or paste the text again and mention me.`);
        return { id, text };
      }));
    },
    // The reply shown while a turn runs, so the answer replaces it in place.
    async setReply(jobId: string, messageId: string) { await state.set(`turn-reply:${jobId}`, messageId, TTL); },
    async getReply(jobId: string) { return state.get<string>(`turn-reply:${jobId}`); },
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
