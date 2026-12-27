import { Actions, Button, Card, CardText, Image, LinkButton } from 'chat';

import { countWords } from './draft-edits';
import { previewUrl, type Review } from './review-store';

const MAX_PASSAGES = 2;
const MAX_PASSAGE_LENGTH = 600;

function number(value: number): string {
  return value.toLocaleString('en-US');
}

// A small edit is quoted in full, so it can be checked in Slack. Anything longer
// is summarised and linked.
export function changedPassages(review: Review): string[] {
  const passages = review.change?.passages ?? [];
  if (passages.length > MAX_PASSAGES || passages.some((passage) => passage.length > MAX_PASSAGE_LENGTH)) return [];
  return passages.map((passage) => `> ${passage.replace(/^#+\s*/gm, '').replace(/\s+/g, ' ').trim()}`);
}

// Leftovers of a few words are usually the request itself or a part marker.
const UNUSED_WORDS_WORTH_MENTIONING = 40;

function facts(review: Review): string {
  const words = countWords(review.draft?.body ?? '');
  const length = review.change && review.change.wordsBefore !== review.change.wordsAfter
    ? `${number(review.change.wordsBefore)} → ${number(review.change.wordsAfter)} words`
    : `${number(words)} words`;
  return [
    length,
    ...(review.change?.notes ?? []),
    review.draft?.categories.join(', '),
    review.sources.length ? `${review.sources.length} source${review.sources.length === 1 ? '' : 's'}` : '',
  ].filter(Boolean).join(' · ');
}

// One compact message per version. The full article is behind the preview link.
export function reviewCard(review: Review, siteUrl: string) {
  const edited = Boolean(review.change || review.coverChanged);
  const image = review.kind === 'delete' || !edited || review.coverChanged
    ? review.coverBase64 ? `${siteUrl}/api/publishing/previews/${review.token}/cover` : review.existingCover ? `${siteUrl}${review.existingCover}` : undefined
    : undefined;
  return Card({
    title: review.title,
    subtitle: review.kind === 'delete' ? 'Delete this live article?'
      : review.kind === 'update' ? 'Update to the live article · not published yet'
      : edited ? 'Edited draft · not published yet' : 'New draft · not published yet',
    children: [
      CardText(review.change?.summary || (review.coverChanged ? `New cover: ${review.draft?.coverAlt ?? ''}` : review.description)),
      ...changedPassages(review).map((passage) => CardText(passage)),
      ...(image ? [Image({ url: image, alt: review.draft?.coverAlt || review.title })] : []),
      ...((review.unusedWords ?? 0) >= UNUSED_WORDS_WORTH_MENTIONING ? [CardText(`:warning: About ${number(review.unusedWords!)} words of the text you sent are not in this version.`)] : []),
      CardText(review.kind === 'delete' ? 'The article can be restored from the repository history.' : facts(review)),
      Actions([
        ...(review.draft ? [LinkButton({ url: previewUrl(review, siteUrl), label: review.kind === 'delete' ? 'Open article' : 'Open preview' })] : []),
        Button({ id: 'publisher-confirm', value: review.id, label: review.kind === 'delete' ? 'Delete article' : review.kind === 'update' ? 'Publish update' : 'Publish', style: review.kind === 'delete' ? 'danger' : 'primary' }),
        Button({ id: 'publisher-cancel', value: review.id, label: review.kind === 'delete' ? 'Keep article' : 'Discard' }),
      ]),
    ],
  });
}

// What remains of a card once its version is no longer waiting for a decision.
export function closedCard(review: Review, status: string) {
  return Card({ title: review.title, subtitle: status, children: [CardText(review.change?.summary || review.description)] });
}

type PreviewThread = { post: (message: ReturnType<typeof reviewCard>) => Promise<{ id: string }> };
type CardEditor = { id: string; adapter: { editMessage: (threadId: string, messageId: string, message: ReturnType<typeof closedCard>) => Promise<unknown> } };

export async function postReviewPreview(
  thread: PreviewThread,
  review: Review,
  siteUrl: string,
  save: (review: Review) => Promise<unknown>,
): Promise<Review> {
  const sent = await thread.post(reviewCard(review, siteUrl));
  const shown = { ...review, messageId: sent.id, unseen: undefined };
  await save(shown);
  return shown;
}

// Best effort: an outdated card is cosmetic, because its buttons are checked
// against the current version before anything happens.
export async function closeReviewCard(thread: CardEditor, review: Review | null | undefined, status: string): Promise<void> {
  if (!review?.messageId) return;
  try {
    await thread.adapter.editMessage(thread.id, review.messageId, closedCard(review, status));
  } catch (error) {
    console.warn('Could not update an earlier preview card', { reviewId: review.id, error });
  }
}
