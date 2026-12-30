# fresh

`/fresh` waits for idle and resumes a smaller saved session with the same live
conversation. Run `/compact` first if there is no summary: otherwise no history
can be trimmed. The notification compares file bytes and entry counts. The
original stays available via `/resume`; the new header points back to it via
`parentSession`. Both have the same display name, so check paths in `/session`.

Pi projects the latest summary **before** the messages it kept, even though
those messages precede the checkpoint on disk. Fresh preserves that disk order,
IDs, timestamps, system snapshot, edits, tool pairs, custom entries, model and
thinking settings, and labels for surviving entries. It prepares the JSONL
before `switchSession` so pi restores the model and tools during startup, not
after runtime creation. Other branches, old usage totals and summarized history
stay in the original. No model call is needed.

Before switching, `/fresh` reopens the new file and checks that its messages,
model and thinking level match. Entries other extensions append during
`session_before_switch` or `session_shutdown` stay only in the old file.
After the idle check and verification, pi waits for `session_before_switch`
handlers. If a queued follow-up starts a turn during that wait, teardown
aborts it and only the old file retains what was saved.

## Continuity

Keep the parent files in place. Canvas and todo follow `freshRoot` only when
readable parent headers lead back to that ID. If the chain breaks, they use
the current session ID instead. This assumes trusted local session files.

| Component | On `/fresh` |
| --- | --- |
| bg and subagent | Ignores PR watches. Refuses and lists running jobs, including quiet jobs, `codemode_bg` scripts and background subagents. Foreground work settles first. |
| Scheduler | Refuses with IDs and `/loop cancel <id>` for session timers, including paused ones. Durable host schedules keep their original creator ID. |
| Canvas | Keeps the original `/s/<id>` page, sections, image signatures and inbox via `freshRoot` in the header, including repeated refreshes. Links guessed from the new ID are not aliases. |
| todo | Same file and claim owner via the original ID or `PI_TODO_AGENT`. Do not run both sessions concurrently: they share the page and owner. |
| auto-session-name, agent-link | Restores pi's display name before startup. Agent-link stops and re-registers under that name with the new ID. Unnamed fallback names and in-flight deliveries are not guaranteed. |
| botsun-owner | Normal resume handoff reuses the live connection and announces the new session file and ID. |
| stash | Moves to the new session, so a draft is never in two stacks; the original's is then empty. |
| goal, watch, meeting | Refuses while active. Meeting arming and skill-mode snapshots carry over. |
| pr-tracker, tmux-attention | Restart for the branch and pane. PR watch preferences belong to the old session. |
| memory | Durable store unchanged; frozen prompt block rebuilt, new writes attributed to new ID. |
| session-icon | Carries the last branch look even before the cut; Botsun can update it. |
| turn-timer, failover | Runtime counters and fallback attempts reset; current model persists. |
| compaction | Native checkpoint and details retained. Idle timer and cached request payload restart. |
| watchers, quiet, prompt-history | Watchers restart with fresh session wake counts. Quiet runtime resets. Shared history remains; new records use the new ID. |
| Other extensions | Normal resume lifecycle. Unknown pre-cut custom state and process-local UI state are not generally migrated. |
