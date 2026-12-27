import 'server-only';
import type { Thread } from 'chat';

import { getConversationStore } from './reviews';

// Slack shortens edited messages beyond this length; longer answers are posted anew.
const MAX_EDIT_LENGTH = 3_000;

// Replaces the “working on it” message of a turn with its result, so each
// request gets one answer instead of a series of status messages.
export async function showReply(thread: Thread, jobId: string, text: string, options: { onlyReplace?: boolean } = {}): Promise<void> {
  const messageId = await (await getConversationStore()).getReply(jobId);
  if (messageId) {
    try {
      if (text.length <= MAX_EDIT_LENGTH) { await thread.adapter.editMessage(thread.id, messageId, { markdown: text }); return; }
      await thread.adapter.deleteMessage(thread.id, messageId);
    } catch (error) {
      console.warn('Could not update the working message', { jobId, error });
    }
  }
  if (!options.onlyReplace) await thread.post({ markdown: text });
}
