# Slack article publisher

Authorised publishers can create, update, and delete newsroom articles in Slack.
Every website change requires a preview and a separate explicit confirmation.
No model response can directly publish, overwrite, or delete content.

## Workflow

```text
Slack mention (text and files)
  └─ webhook: permission check, "Working on it …"
       └─ agent: saves long texts and files, picks a tool, answers in the same message
            ├─ question or advice ───────────── answer only
            ├─ new article ── research (optional) ── structure or full text ─┐
            ├─ live article ── opened silently ── edit ──────────────────────┤
            └─ draft ── edit / undo / cover ─────────────────────────────────┤
                                                                             ▼
                              one card: change, preview link, Publish, Discard
                                       │ further request → new version, old card closed
                                       ▼ explicit confirmation of the version shown
                              one Git commit ── live check ── "The article is live"
```

## Conversational editor

Mention the bot in a Slack thread, then keep mentioning it in that same thread
for follow-ups. The installed Slack app receives `app_mention` events; ordinary
unmentioned replies are not delivered. English and German free-text requests work; command syntax is optional:

```text
@Boerner Publisher turn this into a blog post, please: <brief or complete article>
@Boerner Publisher make an article from the attached document          (+ .docx, .pdf, .txt or .md)
@Boerner Publisher add the attached part 2 to <newsroom URL>            (+ document)
@Boerner Publisher make the introduction shorter
@Boerner Publisher undo that
@Boerner Publisher ändere die Überschrift und mache den Ton sachlicher
@Boerner Publisher generate a cover showing the Frankfurt skyline
@Boerner Publisher remove the text from the current cover
@Boerner Publisher use the attached image as the cover
@Boerner Publisher tausche das Titelbild gegen das beigefügte Bild aus
@Boerner Publisher use the picture I attached earlier
@Boerner Publisher edit the attached picture: remove the background
@Boerner Publisher update <newsroom URL> <requested changes>
@Boerner Publisher lösche <newsroom URL>
@Boerner Publisher looks good, please publish this version
@Boerner Publisher ja, das passt – bitte veröffentlichen
@Boerner Publisher abbrechen
```

The agent has strictly validated functions to list/read live articles, read the
current draft, create/revise drafts, generate/edit/upload covers, prepare live
updates/deletion, show previews, confirm, and cancel. It has no direct repository
write function. Briefs, article text, and sources are untrusted data. The
editor prepares new drafts from natural requests while treating broken-link
reports and management requests as distinct tasks. Every draft stays private
until a separately confirmed preview. Ambiguous article targets require
clarification. The current article's slug is
available through `read_draft`, including after publication, so a cover change
in its thread can prepare a live update without asking for the URL again.

### Long texts and documents

Every message of 400 characters or more and every readable attachment is saved
word for word for seven days under an ID that is valid in its thread (`T1`, `T2`
and so on). The agent sees the ID, origin, length, opening and closing of each
text and names the IDs to use, in reading order. It never copies article text
itself, so a text can arrive in several messages and files.

- Readable files: Word (`.docx`), PDF with selectable text, `.txt` and `.md`, up
  to 10 MB each and 60,000 characters per article. Slack text snippets, which
  Slack creates from long pasted text, count as text files.
- For other types, scans and damaged files, the bot states the reason and what to
  send instead.
- A file reaches the bot only if the same message mentions it. Files posted
  without a mention are not delivered by the installed Slack app.
- Messages longer than 40,000 characters are rejected with the advice to attach
  the text as a file.

### How drafts and edits are written

The model does not retype text that should stay as it is:

- **New article, published as written** (`preserve_wording`): the model returns
  title, description, categories and structure. The code assembles the body from
  the numbered blocks of the supplied text.
- **New article from a topic, or a rewrite**: the model writes the whole article.
- **Every edit**: the draft is split into numbered blocks. The model returns
  operations (replace, insert, delete) and the code applies them. Other blocks
  cannot change. Supplied text is inserted by reference, word for word. An edit
  that does not fit the draft is rejected and tried again.

The preview card warns when 40 or more words of a supplied text were left out.
`undo_change` restores the previous version as a new preview.

If a background AI response fails or stalls, the publisher starts a new one, up to
three in total, then explains the problem in plain words. Provider messages and
request IDs appear only in the server logs.

Before a preview is shown, the publisher checks that:

- the writer did not decline. If the text is missing or unclear, the writer
  returns a question, which is posted instead of a preview;
- a retyped draft keeps the supplied text: at least 60% of its length and most of its
  vocabulary. This catches summaries and replies written into the article body.
  It applies only when the text is to be published as written
  (`preserve_wording`), not when the user asked to translate, shorten or rewrite
  it;
- a new article does not reuse the URL of a live article. The bot then offers to
  update the existing article instead of failing after confirmation.

After each step, the system records a status note in the thread history (preview
shown, blocked, failed, committed, live or not live). The agent bases its status
claims on these notes and on `read_draft`, not on guesses.

The editor receives explicit metadata indicating whether an image is attached
or available from an earlier mention in that thread. A new draft uses that
image unless the agent explicitly chooses generated artwork. The most recent upload is
remembered for 24 hours, scoped to its thread and uploader. Private Slack file
URLs are kept out of model inputs; the image worker downloads the actual pixels
with the existing authenticated Slack adapter. An uploaded cover is used directly
without image generation. A generation prompt creates a new image; an edit prompt
can modify either the current cover or the uploaded picture. Mention the bot when
uploading and in each follow-up; ordinary unmentioned replies are not delivered.

## Slack preview and confirmation

1. The agent prepares an immutable draft in Redis and posts **one compact card**:
   what changed, the changed passage if it is short, the word count, and buttons.
   **Open preview** leads to `/publisher/preview/<token>`, which shows the whole
   article as it will look on the website. The article text is not posted in
   Slack. The link is private and unguessable, is not indexed, offers no actions,
   and stops working when the version is replaced, discarded or 24 hours old.
   Older cards are closed in place, so only the newest one has buttons.
   Opening a live article for editing shows no card until something has changed,
   and a version that was never shown cannot be confirmed.
2. Ask for wording, title, structure, factual, or cover changes in the same
   thread. Text revisions preserve the cover; cover revisions preserve the text.
   New factual additions use research. Covers can be newly generated, edited,
   uploaded, or rendered as abstract editorial artwork. Each revision gets a
   fresh review ID and preview. Old approval controls become invalid as soon as
   editing starts. Failed edits retain the previous draft for another attempt.
3. Confirm the **latest** preview with its button or a clear, natural
   instruction such as `looks good, please publish this version` or
   `ja, das passt – bitte veröffentlichen`. A separate explicit message after the preview is needed.
   A request such as “make it shorter and publish” cannot approve the resulting
   unseen revision. Conditional approvals and a plain “okay” are not sufficient.
   A message with an attachment never approves the version shown before it.
   Deletion needs explicit deletion approval, such as `ja löschen`, rather than
   publication approval. `confirm <review-id>` remains supported.
4. Cancel stops pending draft work and invalidates its approval. It does not
   undo an already approved or committed website change. `preview <review-id>`
   repeats the Slack preview; `status <review-id>` reports operation status.
5. Only the final approved article and cover are committed, together in **one
   commit**. Updates preserve URL, publication date and editorial flags. Updates
   and deletion check the reviewed article SHA to prevent overwriting an unseen
   change. All permissions are rechecked by the worker. Repeated confirmation
   applies at most one mutation. The bot checks the deployed website before
   claiming that the final change is live.

Previews expire after 24 hours. Operation and conversation state expires after
seven days; temporary agent/revision state after 24 hours. Cancellation and
superseding a review invalidate its image URL. Slack may retain its own messages
and cached images under the workspace retention policy. Removing a live article
also removes its dedicated cover; recovery remains possible through Git history.

Draft preparation uses durable background Responses API jobs and a bounded
function-calling loop. Image changes use the Responses image-generation tool and
an accessible caption describing the generated image. Default initial covers
remain locally rendered editorial artwork unless a different image is requested.
Research is optional context. Supplied articles can skip it; empty sources,
partial results, service errors and research timeouts do not block a preview.
Available citations are preserved and missing citations are not invented.
Invalid MDX still stops before a review is offered.

## Ownership and configuration

Keep the Slack app, OpenAI project, repository credential, and Redis database in
the website owner's accounts. OpenAI API usage has separate billing from ChatGPT
subscriptions. Reuse the existing integration credentials for this fix; no new
key, scope, or service is required. Image generation adds OpenAI API usage.
`OPENAI_IMAGE_MODEL` optionally overrides the image-generation model
(default `gpt-image-2.5-sunburst`).

Deploy the Node site to the Git-connected Vercel project. Static export supports
the public website but excludes the Slack API, preview page and cover endpoint.

Required configuration is listed in `.env.example`:

- `OPENAI_API_KEY`, `OPENAI_MODEL`, `OPENAI_REASONING_EFFORT`
- `SLACK_BOT_TOKEN`, `SLACK_SIGNING_SECRET`
- `REDIS_URL` (or a Marketplace variable ending in `_REDIS_URL`)
- `GITHUB_TOKEN`, `GITHUB_REPOSITORY`, `GITHUB_DEFAULT_BRANCH`
- `SLACK_PUBLISHER_USER_IDS` (comma-separated Slack member IDs)
- `NEXT_PUBLIC_SITE_URL` and optional `PUBLISHER_BOT_NAME`
- optional `VERCEL_DEPLOY_HOOK_URL`: a Vercel deploy hook for the production
  branch. If a confirmed change is not live after 3 minutes, the bot requests one
  rebuild through it. This covers a missed Git webhook, as in the November 2026
  incident.

An empty publisher list denies every command and confirmation. The bot is usable
in any channel where it is installed. It listens only to `app_mention`, without
subscribing to ordinary conversations.

### Slack app

Use `slack-app-manifest.yml`. Required bot scopes remain `app_mentions:read`,
`chat:write`, and `files:read`. Both Event Subscriptions and **Interactivity &
Shortcuts** must point to:

```text
https://boernergroup.de/api/webhooks/slack
```

The existing manifest already enables interactivity. Confirm it is enabled in the
installed app if button clicks do not reach the webhook. Typed confirmation is
available through mentions regardless of the interactivity setting.

### GitHub and deployment

Use a fine-grained token restricted to this repository with Contents read/write.
The production branch must allow the dedicated bot credential to commit. Each
mutation is one atomic, non-force Git commit recording the requester, approver,
and operation ID. Concurrent branch advancement fails safely and retries.

Deletion and update only remove cover files dedicated to that article's slug;
shared editorial assets are retained. Revert the linked commit to recover a
mutation. Legacy automatic deletion jobs are discarded after deployment, and
old drafting jobs can only produce a preview.

Vercel Queues runs bounded, retryable stages; background Responses API jobs are
polled rather than keeping a webhook open. Vercel supplies queue credentials
through its deployment environment. Each function stays within its configured
60-second limit. Do not upload a `VERCEL_OIDC_TOKEN` manually.

## Verification

```bash
npm run test:publisher-images  # focused uploaded-image and generated-cover checks
npm run test:publisher-editing # documents, multi-part text, block edits, cards, AI restarts
npm run test:publisher-agent   # focused conversational editor and approval checks
npm run test:publisher-research # optional research and draft tool checks
npm run test:publisher         # offline regression tests; no external writes
npm run typecheck
npm run lint
npm run build
npm run test:blog -- --fixture # local generation output; no Slack/GitHub calls
npm run export                # public static website, without private routes
```

The publisher regression suite covers the reported English error text, German
delete requests and typos, explicit creation/update commands, permissions,
thread binding, expiry, cancellation, concurrent/repeated confirmations, queue
failure recovery, immutable previews, stale Git snapshots, non-force deletion,
cover variation, preserved update metadata, and live deployment checks.

For a live generation-only test, use `npm run test:blog -- "Write an article
about practical European AI sovereignty"`. It uses the configured OpenAI key
and writes MDX, cover, and research under ignored `.local-previews/`; it never
contacts Slack or GitHub. Do not print or commit `.env.local`.

After deploying, use a real authorised Slack mention to create a draft. Check
that the full preview is readable and the public article URL remains absent
until confirmation. Cancel once, then confirm a fresh draft and check the live
completion reply. Test an update and a deletion the same way with a disposable
article. These checks post messages and change public content, so do them only
with an explicitly designated test article and channel.

## Incident resolution: 28 September 2026

The old handler accepted every sufficiently long mention as an article brief,
only recognised English deletion commands at the beginning of a message, and
announced publication immediately after a Git commit. Its covers shared a fixed
prominent illustration. These behaviours caused the incident in the supplied
Slack transcript.

The fix removes the three accidental articles and their dedicated covers:

- `a-page-not-found-message-isn-t-an-article-brief`
- `ich-kann-den-website-eintrag-nicht-selbst-loschen`
- `ich-kann-den-eintrag-nicht-selbst-entfernen`

The valid Frankfurt AI-sovereignty article is preserved. The initial 404 was a
deployment delay; that article was live when investigated.

## Incident resolution: 9 November 2026

Tobi asked the bot to format a supplied article with an attached header image.

- The agent passed the writer its own summary of the request, which contained
  only the title and the last line. The writer replied that the body was missing,
  and that reply was stored, previewed and confirmed as the article body
  (commit `4d0832b`).
- Vercel created no deployment for that commit, so the bot's live check timed out
  after 9 minutes. Earlier and identical bot commits had deployed normally, so the
  Git webhook most likely never reached Vercel. The Hobby plan keeps runtime logs
  for one hour, so the exact cause could not be recovered.
- Every retry built a new-article preview for the slug the first commit already
  used. The clash only surfaced after confirmation.
- Retries without a new attachment used generated artwork instead of the uploaded
  header image.

The fixes above address each cause. The article file was replaced by hand with
the author's text, as in the preview he confirmed, and his uploaded image.
