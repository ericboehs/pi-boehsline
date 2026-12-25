# botsun-adapter

Shares footer statuses, todo progress, the message stash, the session's workers, its look and the way to restart it with an elected full-mode Botsun core through version 1 of its extension API. No commands or tools. Core decides whether full mode is on (`BOTSUN_CORE_FULL`, or its file when that is unset) and shows it by offering that API. Without the API, including when botsun-owner wins, the adapter does not subscribe to the stores. `BOTSUN_CORE_FULL` set to anything but `1` keeps it from registering at all.

The restart group is this package's `bin/pi-restart-all` and `busy()`: whether a `codemode_bg` script, goal, watch or meeting would end with this pi, asked with the `fresh:check` event `/fresh` uses. Core checks the script, decides whether pi may restart and starts it itself, with [`--owner-pid`](../restart/README.md). A core that doesn't know this group refuses the whole offer, so the adapter then offers the others without it.

The looks group joins core to `/icon`, the footer picture and auto-session-name: core gets their picks and suggestions, and its announcements go out as the same `botsun:icon` events botsun-owner sends. The looks' words are kept on disk for naming with Botsun away. Core decides what may be sent; the adapter keeps no look of its own and takes back only what it registered.

The stash group lists the last 50 drafts of a session as previews and pushes, takes or drops one for a phone. Core has checked the phone's signature by then; the adapter never sees the request. `lib/stash-store.ts` stays the only writer. A draft too long for one reply is refused under the store's lock and stays in the stash. A phone that never got its answer can take the same draft again for a week.

The workers group lists a session's subagents and background jobs, reads a subagent's chat, and stops one by its id and start time. `lib/children.ts` masks secrets before it cuts anything. A subagent's own background job and a plain one are both stopped through `bg:kill` with the session and start time, so `extensions/bg` refuses a job of another session or a new job with an old id. It never lists or stops a command still in the foreground.
