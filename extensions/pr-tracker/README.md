# pr-tracker

The current branch’s PR appears in the [canvas](../canvas/README.md) and supported chats. `/pr-tracker` refreshes it. Saved cards start stale. A successful read clears the warning; only a confirmed absence removes the card.

Open Files, Checks or Conversation. Tap a line to queue a note, then Review. **Bring Back** restores the last review or comment ahead of newer drafts until the next send or page close. Messages over 3,800 characters stay in the form. Actions send chat messages, not GitHub writes. Merge requires a fresh card and confirmation.

`gh pr view` finds the PR at startup and after turns. Open PRs refresh more often during activity and running checks. GraphQL adds reviews, threads and auto-merge permission. Diffs are cached by head and shortened at file boundaries. A private `canvas-card` entry anchors each PR by host, repository and number.
