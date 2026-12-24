# stash

Park a half-typed message with Ctrl+S, as in Claude Code, and get it back later. **Command:** `/stash`. **Key:** Ctrl+S.

- Ctrl+S with text pushes the draft onto a stack; Ctrl+S on an empty editor pops the newest back.
- A draft stashed in the terminal also returns after the next message you type there. One stashed on a phone returns on that phone after its next send, never in the terminal, and a message from the phone, another agent or a job brings nothing back. By hand, any draft can be taken from anywhere, once.
- `/stash`, or a click on the stashed bar above the editor, opens the stack: `j`/`k` select, `J`/`K` reorder, Enter restores, `e` edits in `$EDITOR`, `d` drops, Esc closes.
- Safe mid-turn: it's local UI only and never steers or interrupts the run.
- A draft stays until someone takes or drops it, through `/reload`, a crash and a restart: the stack is kept in `~/.pi/agent/stash/<session>.json`, readable only by you, and never in model context. `/fresh` moves it to the new session. What a phone took is kept there for a week more, in case the answer never reached it.
- The stacks live in `lib/stash-store.ts`, shared with [botsun-owner](../opt-in/botsun-owner/README.md): Eric's phone can stash a draft, take one back or drop one, and the stashed bar follows.

pi also binds Ctrl+S (save model or thinking level, sort sessions). Run `/boehsline defaults` to move pi's to Alt+S. Don't load `@nicknisi/pi-stash` alongside it; both bind Ctrl+S.
