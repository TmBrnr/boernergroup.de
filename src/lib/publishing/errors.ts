import { AiGaveUpError, isRetryableAiFailure, giveUp } from './ai-retry';

export function friendlyError(error: unknown): string {
  if (!(error instanceof Error)) return 'An unexpected error stopped the operation.';
  if (error instanceof AiGaveUpError) return error.message;
  // Provider messages and request IDs belong in the logs, not in Slack.
  if (isRetryableAiFailure(error) || error.message.startsWith('OpenAI did not ')) return giveUp(error).message;
  if (error.message.includes('Missing required environment variable')) {
    return 'The publisher is not fully configured yet. Ask an administrator to check its environment variables.';
  }
  if (error.message.startsWith('GitHub request failed')) {
    return 'GitHub could not update the live content branch. An administrator should check the repository token, branch protection, and server logs.';
  }
  if (/rate limit|quota/i.test(error.message)) {
    return 'The AI service is temporarily rate-limited. Please try again shortly.';
  }
  const safeMessages = [
    /^This review /,
    /^A separate explicit confirmation /,
    /^The current message must /,
    /^There is no current editable /,
    /^A draft change is already /,
    /^Attach an image /,
    /^Cannot preserve the existing cover /,
    /^Wait for the current /,
    /^The draft changed[ .]/,
    /^This conversation turn /,
    /^No sources were found /,
    /^Revision state expired[ .]/,
    /^The revision did not /,
    /^The editor reached /,
    /^The previous conversation turn /,
    /^The article changed /,
    /^Research returned /,
    /^The requester /,
    /^This change /,
    /^This preview /,
    /^This deletion /,
    /^The cover image /,
    /^The attached file /,
    /^Slack did not /,
    /^The generated /,
    /^An article or cover /,
    /^No published article /,
    /^Use `delete /,
    /^The editor needs /,
    /^No saved text /,
    /^There is no earlier version /,
    /^The document /,
    /^No uploaded image /,
    /^The draft kept only /,
    /^The draft no longer /,
    /^Your message is /,
  ];
  if (safeMessages.some((pattern) => pattern.test(error.message))) return error.message.slice(0, 500);
  return 'An unexpected service error stopped the operation. An administrator can check the server logs.';
}
