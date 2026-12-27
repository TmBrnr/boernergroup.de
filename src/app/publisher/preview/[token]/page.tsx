import type { Metadata } from 'next';
import Image from 'next/image';
import { notFound } from 'next/navigation';

import { Mdx } from '@/components/newsroom/Mdx';
import { getReviewStore } from '@/lib/publishing/reviews';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const metadata: Metadata = {
  title: 'Private article preview',
  robots: { index: false, follow: false, noarchive: true },
};

const STATUS: Record<string, string> = {
  pending: 'Not published yet. Publish it, ask for changes or discard it in the Slack thread.',
  editing: 'A newer version is being prepared in the Slack thread.',
  approved: 'Approved. The website is being updated.',
  committed: 'Approved. The website is being updated.',
  completed: 'This version has been published.',
  failed: 'This version could not be published. See the Slack thread.',
};

// The private link from Slack. It shows a draft as it will look on the website
// and offers no actions; decisions are made only in Slack.
export default async function PublisherPreview({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  if (!/^[a-f0-9]{64}$/.test(token)) notFound();
  const review = await (await getReviewStore()).byToken(token);
  if (!review?.draft) notFound();
  const cover = review.coverBase64 ? `/api/publishing/previews/${token}/cover` : review.existingCover;
  const deletion = review.kind === 'delete' && review.status === 'pending';

  return (
    <article className="pb-24">
      <header className="pt-[calc(var(--nav-h)+2.5rem)]">
        <div className="shell">
          <div className="mx-auto max-w-prose">
            <aside className="rounded-xl border border-line/20 bg-line/5 px-5 py-4 text-[0.875rem] leading-relaxed text-bone/70">
              <p className="font-medium text-bone">{review.kind === 'delete' ? 'Article to be deleted' : 'Private preview'}</p>
              <p className="mt-1">{deletion ? 'This article is still live. Confirm or keep it in the Slack thread.' : STATUS[review.status]}</p>
              <p className="mt-1 break-all text-faint">
                /newsroom/{review.slug} · link valid until {new Date(review.expiresAt).toLocaleString('en-GB', { timeZone: 'Europe/Berlin', dateStyle: 'medium', timeStyle: 'short' })}
              </p>
            </aside>
            <ul className="mt-10 flex flex-wrap gap-2">
              {review.draft.categories.map((category) => (
                <li key={category} className="rounded-full border border-line/[0.12] px-3 py-1 font-mono text-[0.6875rem] uppercase tracking-[0.13em] text-bone/55">
                  {category}
                </li>
              ))}
            </ul>
            <h1 className="mt-7 text-d2 font-medium balance text-gradient">{review.title}</h1>
            <p className="mt-6 text-lead pretty text-bone/60">{review.description}</p>
          </div>
        </div>
      </header>

      {cover ? (
        <figure className="shell mt-12 sm:mt-16">
          <div className="relative aspect-[16/9] w-full overflow-hidden rounded-2xl border border-line/[0.08] bg-ink-raised">
            <Image src={cover} alt={review.draft.coverAlt} fill priority unoptimized sizes="100vw" className="object-cover" />
          </div>
          <figcaption className="mt-3 text-[0.75rem] text-faint">{review.draft.coverAlt}</figcaption>
        </figure>
      ) : null}

      <div className="shell mt-14 sm:mt-20">
        <div className="prose prose-editorial mx-auto max-w-prose">
          <Mdx source={review.draft.body} />
        </div>
        {review.sources.length > 0 ? (
          <aside className="mx-auto mt-16 max-w-prose border-t border-line/10 pt-8">
            <h2 className="eyebrow">Research sources (not part of the article)</h2>
            <ul className="mt-4 space-y-2">
              {review.sources.map((url) => (
                <li key={url}>
                  <a href={url} rel="noreferrer noopener" target="_blank" className="break-all text-sm underline">{url}</a>
                </li>
              ))}
            </ul>
          </aside>
        ) : null}
      </div>
    </article>
  );
}
