# subagent

A minimal subagent tool: runs a separate `pi` process for a focused task and returns its answer. **Tool:** `subagent`. For Cursor's agent, use the [cursor tool](../opt-in/cursor-agent/README.md).

- **Deferred:** the tool isn't declared to the model at startup, so it costs no context until the model finds it with `tool_search`.
- Each child is `pi --mode json -p --no-session` with the agent's prompt appended. One `{agent, task}`, or `{tasks: [...]}` in parallel (up to 8, 4 at a time). For a pi child, a task's own `model` wins over the agent file's, and the call's `model` doesn't.
- Append `:fast` once, at the end of a local Codex model (case-insensitive; the `openai-codex/` prefix is required), e.g. `openai-codex/gpt-6.3-astra:medium:fast`, for [Fast mode](../codex-fast/README.md). Children don't inherit the parent's setting. Other model strings get a warning; sandbox runs silently ignore the suffix.
- Agents: `~/.pi/agent/agents/*.md`, plus the project's `.pi/agents/*.md` when `agentScope` is `project` or `both`. Two built-ins need no setup: `scout` (read-only) and `worker`. An agent file whose frontmatter sets `runner:` (the retired `runner: cursor`) is refused with one line pointing at the cursor tool, never run as pi.
- **Model fallback (local foreground only):** Add `fallback: provider/model-b` or `fallback: provider/model-b, provider/model-c:fast` to agent frontmatter. Even with a per-task model override, an unanswered provider failure (e.g. 429, quota, overload or connection failure) restarts the same task with each distinct fallback in order, once each. The output names each switch and why. An answer, cancellation or unrelated failure stops retries. Earlier tool actions may repeat. Background jobs are owned by `bg` after launch and sandbox runs use a separate invocation; neither retries.
- **Titles:** each task takes an optional `title`, 3-5 words (`{agent, task, title}`, or one per entry in `tasks`); the tool's description asks the model for one. Running lists show it instead of the prompt: the subagents list (`title` beside `task` on its `subagents` line to Botsun), the bg job (`title` on `bg:jobs` and in its registry entry) and so the canvas `auto-jobs` feed's job row, and the background completion details' `meta`. Without one, `lib/job-title.ts` derives it: a `~/tmp/wt-X` path, `worktree <path>` or `branch <name>` in the task, humanized (`cd ~/tmp/wt-feature-x` → "Feature x"); else the first sentence with URLs as their host and paths and backticks stripped, cut to 40 characters. The prompt is secret-masked whole before a title comes from it, and the title again after. The full task stays in `task`, the bg summary and the child's own conversation. The [cursor tool](../opt-in/cursor-agent/README.md) takes the same `title`.
- Children set `PI_SUBAGENT_CHILD`, so a child can't spawn more children.
- A local pi child also gets `PI_SUBAGENT_TITLE` (its title) and `PI_SUBAGENT_PARENT` (this session's [agent-link](../../packages/agent-link/README.md#subagents) name, asked over `agent-link:whoami`, else the session name; left out with neither; one line, at most 60 characters, since any local peer can rename this session). agent-link in the child registers under the title, listed as `<title> (subagent of <parent>)`, so another session can message it by that title (`@pill-face-esc` for "Pill face + Esc"). A message reaches the child only while its run lasts: it is read at the next turn boundary, the sender is told once it's in the child's conversation, and after the run the child refuses it ("start a new task instead"). The background progress log says such a message came in (`· message in · from <who> (a peer's words, not your user's)`), never its text, which the parent's model would read as its own user's words. Sandboxed children get neither variable.
- `background: true` hands each child to the [bg extension](../bg/README.md) and returns at once; each result arrives as a message when its child finishes.
- Every child, foreground or background, goes on its session's subagents list (`lib/children.ts`): its agent, task, state, turns, what it is doing now, its last text and work lines, emitted as `subagents:update` on `pi.events`. [botsun-owner](../opt-in/botsun-owner/README.md) shows the list on Eric's phone, which can stop one child (a foreground one by its own abort, the call's other children keep running; a background one by its bg job's kill). A finished child stays on the list for 10 minutes. Each child also keeps its conversation (its task, text, tool calls and short results, then its final reply; at most 400 entries or 512 KB, the oldest work dropped first), which the phone opens as a read-only chat (`child_transcript`). A foreground child's comes from its JSON events; a background one's is read back from its log, as far as the log shows it.

## Background timing

Each turn appears in the background log when its tools finish. The line shows
elapsed time and model time. Just before the result banner, the log splits wall
time into tools (overlapping calls counted once), model and other, then lists
the five slowest completed calls.

The filter saves `~/.pi/agent/subagent-calls/<child-id>.jsonl` (directory 0700,
file 0600) at EOF. Each line has `turn`, `model_ms` and `calls`, including tool
names, capped arguments, IDs, epoch milliseconds (`start`, `end`), elapsed
`ms` and `isError`. Missing execution data is null, including unfinished calls
when the child exits. Arguments can contain sensitive data. The filter prunes
traces older than 14 days when archiving a run.

## The sandbox

`sandbox: true` (on the call or a task, or in an agent file's frontmatter) runs the task in Botsun's workers VM instead of this Mac (Botsun's `docs/plans/sandbox-workers.md`, Part 1 Phase 2). The child is still a host process — `bin/botsun worker exec` — so the subagents list, the bg log and "stop from the phone" are unchanged: Botsun copies the repo in as one tar, starts pi in the VM as the unprivileged `botsun-worker` user inside a transient systemd unit, and relays its JSONL stdout back on that process's stdout.

- **Read-only, enforced on the host side.** `sandbox.ts` composes only `worker exec --cwd … --agent … --task … --prompt … [--model] [--pi-version] [--child <id>]`; Botsun builds the guest invocation itself with `-ne -na` (no extensions, project trust off) and `--tools read,grep,find,ls`. Nothing in the clone — its `AGENTS.md` is read, its `.pi/settings.json` is not — can add a tool back. `--child` is the id of the child row `trackChild` makes for the same job (`lib/children.ts`'s `newChildId`), so the phone can show that child's Computer row; an id Botsun wouldn't accept is dropped, never an error.
- **Phase 2 is `scout` only.** `worker` (or any other agent) is refused with one line naming the patch gate, before anything is spawned. `scout`, and an agent file with `sandbox: true`, both work.
- **What travels:** the bundle (`--all`), the uncommitted tracked delta and the untracked files, never gitignored ones. What comes back is the guest's answer text; a sandboxed run has no write path home until Part 1 Phase 3's patch gate.
- **Needs:** Botsun checked out (or `$BOTSUN_BIN`), its workers VM up (`bin/botsun worker up`) with the same pi version (`vm/workers.yaml`'s `PI_VERSION`), and `bin/botsun worker creds` run once. That version check is a compatibility gate, not an integrity check.
- **No Mac fallback, ever.** A sandboxed task runs in the VM or not at all: a refusal is one line, in the foreground and in the background, before anything spawns.
