import 'server-only';

import { type Chat } from 'chat';
import { createHash } from 'node:crypto';

import { getPublishingChat } from './chat';
import { cleanPrompt, parsePublisherCommand } from './commands';
import { canManageArticles, getPublishingConfig } from './config';
import { friendlyError } from './errors';
import { type QueuedCover } from './jobs';
import { enqueueJob } from './queue';
import { confirmCurrent, cancelConversation, releaseAgentTurn } from './agent';
import { getConversationStore } from './reviews';
import { isExplicitConfirmation } from './agent-contract';
import type { AgentJob } from './agent-schema';
import { postReviewPreview } from './review-card';
import { getReviewStore } from './reviews';
import { MAX_MESSAGE_LENGTH } from './draft-integrity';
import { isImage } from './documents';

// The first picture can become the cover. Every other file is read as a document
// in the queue, which also explains files it cannot read.
function sortAttachments(attachments: QueuedCover[]): { cover?: QueuedCover; documents: QueuedCover[] } {
  return { cover: attachments.find(isImage), documents: attachments.filter((file) => !isImage(file)).slice(0, 10) };
}

const HELP = [
  'Mention me and write normally. I can turn a text, a document or an idea into an article, change anything in a draft or a live article, and use or create a cover picture.',
  '*Long texts:* attach a Word (.docx), PDF, .txt or .md file to a message that mentions me. You can also send a text in several parts; I put them together.',
  '*Changes:* just say what should be different, for example “make the introduction shorter” or “add this section at the end”. I change only that part and show what changed, with a link to the full preview. “Undo” goes back one version.',
  '*Publishing:* nothing goes live until you press the publish button or tell me to publish the version you have seen.',
  'Mention me in every message, also when you attach a file. Slack does not show me anything else.',
].join('\n\n');

// A confirmation can only enqueue the exact snapshot shown in its original thread.
export async function decideReview(input: {
  reviewId: string;
  threadId: string;
  userId: string;
  action: 'confirm' | 'cancel';
}): Promise<string> {
  if (input.action === 'confirm') return confirmCurrent(input.reviewId, input.threadId, input.userId);
  const current = await (await getConversationStore()).get(input.threadId);
  if (current.activeReviewId !== input.reviewId) return 'Use the latest preview in this thread.';
  return cancelConversation(input.threadId, input.userId);
}

// The adapter's plain text drops link addresses and list numbers. Text that will
// be published is taken from the original event instead.
function rawSlackText(raw: unknown): string | undefined {
  const text = (raw as { text?: unknown } | null)?.text;
  return typeof text === 'string' && text ? text : undefined;
}

let handlersRegistered = false;

export function getPublishingBot(): Chat {
  const bot = getPublishingChat();
  if (handlersRegistered) return bot;
  handlersRegistered = true;

  bot.onAction(['publisher-confirm', 'publisher-cancel'], async (event) => {
    if (!event.thread) return;
    try {
      if (!event.value || !/^[a-f0-9]{32}$/.test(event.value)) return;
      const response = await decideReview({
        reviewId: event.value,
        threadId: event.threadId,
        userId: event.user.userId,
        action: event.actionId === 'publisher-confirm' ? 'confirm' : 'cancel',
      });
      await event.thread.post(response);
    } catch (error) {
      console.error('Could not decide publisher review', error);
      await event.thread.post(friendlyError(error));
    }
  });

  bot.onNewMention(async (thread, message) => {
    const config = getPublishingConfig();
    if (!canManageArticles(config, message.author.userId)) {
      await thread.post('You are not authorised to manage articles.');
      return;
    }
    const command = parsePublisherCommand(message.text, config.siteUrl);
    try {
      if (command.kind === 'help') {
        await thread.post(HELP);
        return;
      }
      if (command.kind === 'confirm' || command.kind === 'cancel') {
        await thread.post(await decideReview({ reviewId: command.reviewId, threadId: thread.id, userId: message.author.userId, action: command.kind }));
        return;
      }
      if (command.kind === 'preview' || command.kind === 'status') {
        const review = await (await getReviewStore()).get(command.reviewId);
        if (!review || review.threadId !== thread.id) {
          await thread.post('This review does not exist in this thread. Use its original preview message.');
        } else if (review.expiresAt <= Date.now() || review.status !== 'pending' || command.kind === 'status') {
          await thread.post(`Review ${review.id}: ${review.status === 'pending' && review.expiresAt <= Date.now() ? 'expired' : review.status}.${review.commitUrl ? ` Recovery history: ${review.commitUrl}` : ''}${review.failure ? ` ${review.failure}` : ''}`);
        } else {
          await postReviewPreview(thread, review, config.siteUrl, (await getReviewStore()).save);
        }
        return;
      }
      const context = {
        jobId: createHash('sha256').update(`${thread.id}:${message.id}`).digest('hex').slice(0, 32),
        threadId: thread.id,
        requestedBy: message.author.userId,
      };
      if (/^(?:<@[^>]+>\s*)?(?:cancel|abbrechen|abbruch|stopp|stop)[.!?\s]*$/i.test(cleanPrompt(message.text))) {
        await thread.post(await cancelConversation(thread.id, message.author.userId));
        return;
      }
      if (message.text.length > MAX_MESSAGE_LENGTH) {
        await thread.post(`Your message is ${message.text.length.toLocaleString('en-US')} characters long. I can read up to ${MAX_MESSAGE_LENGTH.toLocaleString('en-US')} in one message, so I have not started anything. Please attach the text as a Word, PDF or .txt file to a message that mentions me.`);
        return;
      }
      const conversation = await (await getConversationStore()).get(thread.id);
      const active = conversation.activeReviewId ? await (await getReviewStore()).get(conversation.activeReviewId) : null;
      const hasAttachments = message.attachments.length > 0;
      if (active && !active.unseen && !hasAttachments && !conversation.busyJobId && isExplicitConfirmation(message.text, active.kind)) {
        await thread.post(await confirmCurrent(active.id, thread.id, message.author.userId));
        return;
      }
      const conversations = await getConversationStore();
      await conversations.locked(thread.id, async () => {
        const current = await conversations.get(thread.id);
        if ((current.pendingTurnIds?.length ?? 0) >= 16) throw new Error('Wait for the current conversation requests to finish.');
        await conversations.save(thread.id, { ...current, pendingTurnIds: [...new Set([...(current.pendingTurnIds ?? []), context.jobId])] });
      });
      try {
        const { cover, documents } = sortAttachments(message.toJSON().attachments);
        await enqueueJob({ stage: 'agent-start', context, text: message.text || '(no text)', rawText: rawSlackText(message.raw), cover, documents, seenReviewId: !conversation.busyJobId && active?.status === 'pending' && !active.unseen ? active.id : null, pollCount: 0 } as AgentJob);
      } catch (error) {
        await conversations.cancelTask(context.jobId);
        await releaseAgentTurn(context);
        throw error;
      }
      // Shown at once and later replaced by the answer. The request is already
      // queued, so a failure here must not be reported as a failed request.
      try {
        const reply = await thread.post(message.attachments.some((file) => !isImage(file)) ? 'Reading your file …' : 'Working on it …');
        await conversations.setReply(context.jobId, reply.id);
      } catch (error) {
        console.warn('Could not post the working message', error);
      }

    } catch (error) {
      console.error('Could not handle Slack publisher command', error);
      await thread.post(`I could not complete this request: ${friendlyError(error)}`);
    }
  });
  return bot;
}
