import { ZodError } from 'zod';

import { InvalidEditError } from './draft-edits';

// A finished-but-failed background response never recovers, so polling it again
// is pointless. A failure starts a new response, up to this many in total.
export const MAX_AI_ATTEMPTS = 3;
// Responses normally take under a minute. After this many polls, start again.
export const STALLED_POLL_COUNT = 24;

// Writing a whole article takes longer than a small change, so allow for the length.
export function stallLimit(characters: number): number {
  return Math.min(54, STALLED_POLL_COUNT + Math.floor(characters / 2_000));
}

export class AiResponseError extends Error {
  constructor(message: string) { super(message); this.name = 'AiResponseError'; }
}

// Final: reported to the user at once instead of being redelivered by the queue.
export class AiGaveUpError extends Error {
  constructor(message: string) { super(message); this.name = 'AiGaveUpError'; }
}

export function isRetryableAiFailure(error: unknown): boolean {
  return error instanceof AiResponseError || error instanceof InvalidEditError || error instanceof ZodError;
}

export function giveUp(error: unknown): AiGaveUpError {
  const detail = error instanceof Error ? error.message : '';
  if (/block|policy|safety|moderation/i.test(detail)) {
    return new AiGaveUpError('The AI service declined to process this text. Your text and the current draft are saved. Try again, or send the text in a different form.');
  }
  if (error instanceof InvalidEditError) {
    return new AiGaveUpError('I could not work out a clean edit from this request. The current draft is unchanged. Please name the section and what should change.');
  }
  return new AiGaveUpError('The AI service failed several times in a row. Your text and the current draft are saved, so just ask me again in a few minutes.');
}

/**
 * Runs one poll. `start` begins a new response when the current one failed or
 * stalled. Returns null while waiting or after a restart.
 */
export async function pollWithRestart<T>(input: {
  attempt: number;
  pollCount: number;
  stalledAfter?: number;
  poll: () => Promise<T | null>;
  start: (attempt: number, rejected?: string) => Promise<void>;
  wait: () => Promise<void>;
}): Promise<T | null> {
  let failure: unknown;
  try {
    const result = await input.poll();
    if (result !== null) return result;
    if (input.pollCount < (input.stalledAfter ?? STALLED_POLL_COUNT)) { await input.wait(); return null; }
    failure = new AiResponseError('The AI response did not finish in time.');
  } catch (error) {
    if (!isRetryableAiFailure(error)) throw error;
    failure = error;
  }
  console.warn('AI response failed', { attempt: input.attempt, error: failure });
  if (input.attempt + 1 >= MAX_AI_ATTEMPTS) throw giveUp(failure);
  await input.start(input.attempt + 1, failure instanceof InvalidEditError ? failure.message : undefined);
  return null;
}
