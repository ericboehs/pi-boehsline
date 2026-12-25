# botsun-adapter

Shares footer statuses, todo progress, the message stash and the session's workers with an elected full-mode Botsun core through version 1 of its extension API. No commands or tools. Without that API, including when botsun-owner wins, it does not subscribe to the stores.

The stash group lists the last 50 drafts of a session as previews and pushes, takes or drops one for a phone. Core has checked the phone's signature by then; the adapter never sees the request. `lib/stash-store.ts` stays the only writer. A draft too long for one reply is refused under the store's lock and stays in the stash. A phone that never got its answer can take the same draft again for a week.

The workers group lists a session's subagents and background jobs, reads a subagent's chat, and stops one by its id and start time. `lib/children.ts` masks secrets before it cuts anything. A subagent's own background job and a plain one are both stopped through `bg:kill` with the session and start time, so `extensions/bg` refuses a job of another session or a new job with an old id. It never lists or stops a command still in the foreground.
