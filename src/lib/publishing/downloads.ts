import 'server-only';
import type { Attachment } from 'chat';

import type { QueuedImage } from './agent-schema';
import { getPublishingChat } from './chat';
import { singleWorkspaceAttachment } from './image-context';

// Downloads a queued Slack file with the bot's own token.
export async function downloadAttachment(file: QueuedImage, threadId: string): Promise<Buffer> {
  const thread = getPublishingChat().thread(threadId);
  const queued = singleWorkspaceAttachment(file);
  const attachment = (thread.adapter.rehydrateAttachment?.(queued as Attachment) ?? queued) as Attachment;
  if (attachment.fetchData) return Buffer.from(await attachment.fetchData());
  if (Buffer.isBuffer(attachment.data)) return attachment.data;
  if (attachment.data instanceof Blob) return Buffer.from(await attachment.data.arrayBuffer());
  throw new Error('Slack did not make the attached file available to download.');
}
