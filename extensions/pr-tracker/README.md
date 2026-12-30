# pr-tracker

The current branch’s PR appears in the [canvas](../canvas/README.md) and supported chats. `/pr-tracker` refreshes it. Saved cards start stale. A successful read clears the warning; only a confirmed absence removes the card.

## Card

Open Files, Checks or Conversation. Tap a line to queue a note, then Review. **Bring Back** restores the last review or comment ahead of newer drafts until the next send or page close. Messages over 3,800 characters stay in the form. Actions send chat messages, not GitHub writes. Merge requires a fresh card and confirmation.

`gh pr view` finds the PR at startup and after turns. Open PRs refresh more often during activity and running checks. GraphQL adds reviews, threads and auto-merge permission. Diffs are cached by head and shortened at file boundaries. A private `canvas-card` entry anchors each PR by host, repository and number.

## Watching

One interactive chat per computer watches an open PR automatically. Subagents, residents and sessions without a UI don't watch. Stop with `x` in `/bg`, Stop on the phone or `/pr-tracker watch off`. That choice follows this chat and PR through reload and resume. `/pr-tracker watch on` enables it again. `pr-tracker:watch` takes `{url, on?, reply}` for the current PR; omit `on` to ask for the preference. A branch change, detached HEAD, another PR, merge, close or session shutdown ends the watch. It never opens a closed chat.

The watch uses the card reads below, including check completion times, viewer login, repository privacy, comment and review IDs and author associations. On github.com only, one `gh event listen --follow` for this URL asks for refreshes on review, comment, state, head, conflict and check-suite events. Lines aren't stored or used as facts. Bursts share a read, at least 30 seconds from the last look. Stream events can request at most 40 reads per hour per chat. Regular card polling continues at the limit or if the stream ends. There's no second reader, log or job history. The watcher holds an exclusive SQLite lock on an empty file beside the bg state directory. Other chats try again on their next read. If Node lacks SQLite or can't open the lock, only the card runs.

A wake collects 30 seconds of news and waits at least five minutes after the last wake. A conflict counts once until mergeable. Failed checks wait for all checks to finish or ten minutes since the first failure. After three failure wakes they pause until checks pass or a user-role message (including reminders or agent messages). Reviews and non-bot comments from owners, members and collaborators count, including the latest reply in an open thread; private reviews count regardless of association. Your own activity never counts. Only activity visible in the card reads can be detected. A new pi takes the first comments and reviews as known. Without any previous watch state, an existing conflict and checks that failed more than 15 minutes ago also count as known.

The watch keeps news in memory across reloads. It never queues a wake while a turn runs, messages wait or a question is open. It waits at least five seconds after a turn settles and checks the branch and PR again before telling an idle chat. The wake includes links, up to five masked check names and a count of any remaining failures, not comment text. On the next look, the saved message confirms delivery. If it's missing and the chat is idle, the watch tries again. A separate entry records a reset when no wake is needed.

Limit: If the same chat is open in two pi processes at once, one may miss the other's Stop or repeat a wake.
