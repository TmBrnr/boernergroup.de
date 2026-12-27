import { handleCallback } from '@vercel/queue';

import { processPublishingJob } from '@/lib/publishing/jobs';

export const runtime = 'nodejs';
export const maxDuration = 60;

const queueHandler = handleCallback(processPublishingJob, {
  visibilityTimeoutSeconds: 60,
  // Redeliver soon. Without this, a failed step waits about five minutes.
  retry: (_error, metadata) => ({ afterSeconds: Math.min(60, 10 * metadata.deliveryCount) }),
});

export function POST(request: Request): Promise<Response> {
  return queueHandler(request);
}
