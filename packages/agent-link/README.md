# pi-agent-link

Two-way messaging between [pi coding-agent](https://github.com/earendil-works/pi)
sessions and [Claude Code](https://claude.com/claude-code) sessions.

A pi session running this extension shows up in Claude Code's `/list-agents`, and
the two can message each other **in real time** — no daemon, no broker, no extra
services. It works by speaking Claude Code's own cross-session messaging protocol
(the mechanism behind `/list-agents` + `SendMessage`), so pi and Claude interoperate
natively.

Inspired by [pi-intercom](https://github.com/nicobailon/pi-intercom) (pi↔pi);
pi-agent-link does pi↔Claude.

---

## What you get

- **Pi appears in Claude.** Every pi session auto-registers as a peer — it shows in
  Claude Code's `/list-agents`, and Claude can `SendMessage` to it. Pi peers publish
  live `idle`, `thinking`, and `tool:<name>` status.
- **Real-time inbound.** A message from a peer is injected into the live pi session
  immediately (idle → starts a turn; busy → steers the current turn). A blocking
  `ask` gets pi's next turn relayed back automatically; a plain `send` does not,
  so answering one is a deliberate act.
- **An `agent-link` tool for the pi model:**
  - `agent-link({ action: "list" })` — list reachable sessions and live status
  - `agent-link({ action: "send", to, message })` — fire-and-forget; nothing is relayed back
  - `agent-link({ action: "ask", to, message })` — send and block until the reply, returned as the tool result
  - `agent-link({ action: "reply", message })` — answer the sole pending inbound ask (`to` disambiguates)
  - `agent-link({ action: "pending" })` — list unanswered inbound asks
  - `agent-link({ action: "model", to, message: "provider/id:high" })` — [switch a running child](#switch-a-running-child) without restarting it.
  - `agent-link({ action: "reload", to })` — reload another pi session (pi's `/reload`);
    `to: "*idle"` reloads every idle one, no `to` reloads this session after the response.
    See [Remote reload](#remote-reload)
- **`/agent-link`** command to list sessions from the pi UI, plus a bundled skill so
  natural language ("message the other session…") just works.
- **`@` mentions in the pi prompt.** Typing `@` autocompletes live agent names
  alongside files. `@foo check the tests` tells this session to message `foo`
  via agent-link. A session on another host is `@foo@devbox`.
- **Across hosts, over ssh.** With a hosts file, the same actions reach sessions
  on other machines: `list` merges them and `send`, `ask`, `reply` and `reload`
  route by `name@host`. No daemon, no tunnel, no port. See [Across hosts](#across-hosts).

## Requirements

- **pi coding-agent** — `npm i -g @earendil-works/pi-coding-agent` (or have `pi` on PATH).
- **Node ≥ 20.19 (22+ recommended).** ⚠️ On older Node, pi itself crashes at startup
  with `webidl.util.markAsUncloneable is not a function` (a bundled-undici
  incompatibility). If you see that, run pi under a newer Node (`nvm use 22`). This is
  a pi requirement, not specific to this extension.
- **Claude Code with cross-session messaging enabled.** It's on by default in recent
  builds; if your Claude sessions don't appear in each other's `/list-agents`, start
  them with `CLAUDE_CODE_HARBOR_KITE=1`. (pi-agent-link auto-discovers Claude's socket
  directory — usually `/tmp/cc-socks` — and co-locates with it.)
- **For other hosts:** working `ssh` (key-based) to each one, and Node >= 22.18
  with the relay from this package on its PATH. See [Across hosts](#across-hosts).

## Install

Agent-link ships with [Boehsline](../../README.md). If you already use
Boehsline, don't install a second copy. For agent-link alone, from the root
of a Boehsline clone:

```bash
pi install ./packages/agent-link
```

Start pi normally or run `/reload`. Verify with `pi list`. To remove the
standalone install, run `pi remove ./packages/agent-link` from the same clone.

## Usage

**From pi → Claude** (in a pi session):

```
list the agent sessions             → calls agent-link({action:"list"})
message claude-code-7b: build passes → calls agent-link({action:"send", ...})
@foo check the tests                → @ autocompletes live agents; this session
                                      messages foo via agent-link
```

or `/agent-link` to list. Replies arrive back in your pi session automatically.

**From Claude → pi** (in a Claude Code session):

```
/list-agents            → shows  pi-<dir>
SendMessage to pi-<dir>: "what's the test status?"
```

The message appears in the pi session in real time; pi's answer is relayed back to
your Claude session.

## Delivery: "delivered" means in its conversation

A pi session that is mid-run can't read a message at once: pi queues it as a steer
and reads it at the next turn boundary (after the current tool calls, before the
next model call). A message reaching the socket is not the same as the model seeing
it, so between pi sessions `send` reports how far it actually got:

- **Delivered into "x"'s conversation** — the receiver saw the message enter its
  conversation (pi's `message_start` for it).
- **Received by "x" but not yet in its conversation (it may be finishing; the
  message is queued)** — after 5 s it was still queued (a long tool call, say).
  If it's dropped later, a notice comes back into this session (and a toast).
- **Error: not delivered: …** — the receiver refused it (see print mode below), or
  its run ended, or it shut down, before reading it ("dropped: …").

How: the sender's user frame carries `ack: "conversation"`. The receiver answers
with two `peer_message_status` receipts: `delivered` with `ack: "conversation"`
(it's queued, and a second receipt follows), then `in_conversation` or `dropped`.
It finds its message entering the conversation by a short `ref <nonce>` it puts in
the message's header line. A receiver that can't take a message answers `refused`
with the reason. Senders that don't ask (Claude Code) get the single `delivered`
receipt they always had; Claude targets aren't waited on, and an older agent-link
that sends only the first receipt is reported as "Delivered (its agent-link can't
confirm when it's read)". `ask` uses the same receipts: a refusal or drop ends the
wait at once instead of after 120 s. A reason is the receiver's text, so it is
shown as theirs: one line, quoted, at most 200 characters, and marked "not your
user's" (a peer never gets the `frameInbound` header). See `delivery.ts`.

### Print-mode sessions (subagents)

`pi -p` / `pi --mode json` runs one prompt and exits. During that run a message is
read at the next turn boundary like anywhere else (and shows in its JSON output as a
`message_start`/`message_end` with role `user`). Outside it there is no turn to read
it: before the run starts it would collide with the prompt, and after it ends it
would start a run the exiting process cuts off. So a print-mode session takes
messages only while its run lasts, and otherwise refuses them:

```
Error: not delivered: "Fix flaky test" is a print-mode subagent and can't take messages: its run has ended. Start a new task instead.
```

A steer still queued when its run settles is reported `dropped`.

### Subagents

The [subagent extension](../../extensions/subagent/README.md) starts each pi child
with `PI_SUBAGENT_CHILD=1`, `PI_SUBAGENT_TITLE=<task title>` and
`PI_SUBAGENT_PARENT=<this session's agent-link name>`. Such a child registers under
its title (suffixed `-2`… if a sibling has it), keeps it for its whole run, and its
registry entry carries `subagent: true`, `parent` and `printMode: true`. `list`
shows it as `Fix flaky test (subagent of pi-work)`, and its `details.sessions[]`
entry has `subagent: true` and `parent`. It's reachable by its title, by its handle
(`@fix-flaky-test`: lowercase, every run of spaces and punctuation one hyphen, or a
unique prefix of it) or by the label copied from the list. agent-link answers the
subagent extension's synchronous `agent-link:whoami` event (on `pi.events`) with
this session's name, which is how the parent's name gets to the child.

### Switch a running child

From the session that started the task:

```js
agent-link({ action: "model", to: "Fix flaky test", message: "openai-codex/gpt-6.3-astra:medium" })
agent-link({ action: "model", to: "*children", message: "openai-codex/gpt-6.3-astra" })
```

Use an exact `provider/id` with an optional pi thinking level (not `:fast`).
Only the caller's own local pi subagents are eligible, not interactive sessions,
other people's children, SSH targets or sandbox workers. The child checks its own
configuration and login. The current call finishes normally. At the next
`turn_start` pi selects the model and applies the requested thinking level
(clamped to what it supports). No restart, injected prompt or extra turn.

`applied` names the actual selection. `sent, not confirmed` after three seconds means
the switch could still take effect. Check `list` for the current model; a run that ends
without another turn won't switch. A refusal leaves the old model in place.
If a child is too old it needs a new run. Update both extensions in the parent
before launching children. The real CLI integration test uses a local fixture
provider: `node --test packages/agent-link/test/model-live.mjs` from the repo root.

## Remote reload

After changing extension code, other sessions keep running the old version until
they `/reload`. Sending them the text `"/reload"` does nothing: it arrives as a chat
message, and a model can't run slash commands. Use the `reload` action instead:

```
agent-link({ action: "reload", to: "pi-foo" })    → "pi-foo": reloaded
agent-link({ action: "reload", to: "*idle" })     → one line per idle pi session
agent-link({ action: "reload" })                  → this session, once this response ends
```

or from the pi UI: `/agent-link reload <name|*idle> [--force]`.

The request is a control frame on the agent-link socket, not a message: the target's
model never sees it, and nothing lands in its transcript. The target answers with one of:

- **reloaded** — it was free and is reloading now (the answer goes out first, from
  the reload command, once it has checked the session is still idle);
- **queued (busy, reloads when it is free)** — it is in an agent run (it reloads at
  `agent_settled`), or busy otherwise: a manual `/compact`, a blocking dialog from
  any extension, or one of agent-link's own commands. Outside an agent run it
  re-checks on `session_compact`, when the dialog closes, and every second, and
  gives up after 2 minutes with a notice. A queued reload is skipped, with a
  notice, if the user starts typing or aborts the run (Esc) first, unless forced;
- **refused: …** — it has unsent text in its editor (`force: true` overrides), it
  reloaded for another request less than 30 seconds ago, or it isn't reloadable: a
  session whose registry entry names another program (a Claude session) is refused
  at once without a frame, and one with no program recorded that doesn't answer
  within 5 seconds is reported as no answer (an agent-link without reload).

A request from a socket that isn't in this user's registry gets no answer at all.

`*idle` covers live pi sessions whose status is `idle`, except the caller; busy
sessions and Claude sessions are left alone. One session sends `*idle` at most once
per 60 seconds. Under the hood the target dispatches its own `/agent-link-reload`
command (marked internal; pi has no hidden commands), which calls `ctx.reload()`
(pi reloads only from a command, never mid-run). After the reload agent-link
registers again under the same name, including one set by `/agent-link dedupe` or
a rename, and keeps its start time, so a session that took the name in the gap
yields it back.

Not detectable: another extension's command that is busy without a dialog open. A
reload then would invalidate that command's `ctx`.

## Across hosts

Everything above is one machine. With a hosts file, an action can also reach a
session on another host over ssh, addressed as `name@host`:

`~/.config/pi-agent-link/hosts.json` (the file named by `PI_AGENT_LINK_HOSTS`
overrides the path):

```json
{
  "self": "devbox",
  "hosts": {
    "laptop": { "ssh": "user@laptop.example.com" },
    "buildbox": {
      "ssh": "buildbox",
      "pi": "/opt/homebrew/bin/node /Users/me/src/pi-boehsline/packages/agent-link/bin/pi-agent-link-relay",
      "sshOptions": ["Port=2222", "ProxyJump=bastion"]
    }
  }
}
```

- `self` is this host's name, which remote receivers see in the origin tag
  (`from: worker@devbox`). It defaults to the short hostname. Give each host a
  different one.
- `ssh` is an ssh target, or a `Host` alias from `~/.ssh/config`. Host names are
  lowercase letters, digits and dashes, up to 32 characters; a bad name or shape
  is an error naming the file, not a silent skip. For safety it may not start
  with `-` or contain whitespace or control characters, and it is always passed
  after a `--` so ssh can never read it as an option.
- `pi` is how to run the relay there; the default is `pi-agent-link-relay` on
  that host's PATH. Use an **absolute node path** (for example
  `/opt/homebrew/bin/node` on macOS, `/usr/bin/node` on Linux, or whatever
  `command -v node` says): a plain `ssh host command` does not get a login
  shell, so Homebrew and `~/.local/bin` are usually not on that PATH.
- `sshOptions` is optional, a list of `Key=Value` pairs passed as `-o` on every
  call to that host. Only route and key settings are allowed (`Port`, `User`,
  `IdentityFile`, `IdentitiesOnly`, `ProxyJump`, `HostKeyAlias`,
  `ServerAliveInterval`, `ServerAliveCountMax`, and `StrictHostKeyChecking=yes`);
  anything that runs a command or forwards a port is refused. This allowlist
  is lint, not a security boundary: an ssh config alias can carry its own
  `ProxyCommand`, and `pi` is a command line the relay is run with. Treat
  `hosts.json` as your own trusted config and do not let anyone else write it.
- No file means local only, and nothing changes. The file is re-read when it
  changes, so no restart is needed after an edit.

What it needs:

- **Key-based ssh in both directions**, for the calls you want to work. Each
  call is
  `ssh -T -o BatchMode=yes -o ConnectTimeout=3 -o ClearAllForwardings=yes ... -- <ssh> <relay> <verb>`
  with the JSON argument on stdin, so a password prompt can't hang a session: a
  host that wants one is reported offline instead. Your `~/.ssh/config`
  forwards and agent/X11 forwarding are turned off for these calls; turn them
  back on for a host with `sshOptions` if it needs a jump host.
- **The relay on the other host**: `bin/pi-agent-link-relay` from this package,
  with Node >= 22.18 there. It runs from a git checkout (it imports the
  package's TypeScript), so point `pi` at that path or symlink it somewhere
  stable:
  `ln -s /path/to/packages/agent-link/bin/pi-agent-link-relay ~/.local/bin/`.
  An absolute path to `node` in `pi` works even when that directory is not on
  the non-login PATH.
- The same extension version on both ends. `pi-agent-link-relay ping` prints the
  relay's version, this host's `self`, and is the first thing to try when a host
  shows as offline:

```bash
pi-agent-link-relay ping                                # on that host
ssh -o BatchMode=yes buildbox pi-agent-link-relay ping  # and from here
```

If that fails with `command not found`, the relay is not on the PATH that ssh
uses; set `hosts.<name>.pi` to its absolute path. If it fails with `env: node:
No such file or directory`, the shebang found no node for the same reason; use
`pi` with an absolute node path and the relay's path as its argument. If it
prints nothing at all, `pi` names something that is not the relay (the relay
prints exactly one JSON line). Keep stdin open when you try it by hand: the relay
exits silently if stdin closes before it answers, so use
`(echo '{}'; sleep 10) | ssh buildbox '<relay> list'`.

What a cross-host action does:

- `list` asks every configured host in parallel, about 3 s each, and merges the
  answers with the local list. An unreachable host is one line, not a failure:
  `buildbox: offline (ssh: connect to host buildbox port 22: Connection refused)`.
  A host that answers with no sessions is one line too, `buildbox: 0 sessions`,
  so reachable-but-idle is never confused with not configured or down, and a
  reply that carries no readable session list counts as down, not idle. A host
  with sessions adds no line of its own: its sessions are the line.
- Remote sessions are listed and addressed as `name@host`; `@` autocomplete
  offers them `name@host` too, from the last `list` (never one ssh per keystroke).
- `send` waits for the remote receiver's receipt the same way a local one does.
  `ask` holds the call open until the answer or the same 120 s timeout, and the
  answer comes back as the tool result.
- A message from another host arrives tagged with where it came from: the
  receiver sees `from: worker@buildbox` and framing that says it is a session on
  that host. Answering with `reply` (or the automatic relay) goes back over the
  open call, which is why a cross-host ask is answered while its relay still
  waits.
- `reload` works for one target, and `*idle@buildbox` reloads every idle pi
  session there. The sender's `*idle` cooldown applies across hosts.
- The local side uses an argv, so a session name or message with spaces, quotes
  or `;` stays data and the payload travels on stdin. On the far side sshd runs
  the `pi` value through your login shell, so treat `pi` as trusted config: the
  verb is a fixed word and the payload is on stdin, but `pi` itself is a shell
  fragment.
- The relay only accepts a `from` of the form `name@host`. Started over ssh, it
  refuses one that claims the receiver's own host; a script on that host may use
  the host's name when it runs the relay itself (`disk-check@buildbox`). The relay
  tells the two apart by sshd's variables (`SSH_CONNECTION`, `SSH_CLIENT`,
  `SSH_TTY`), and any of them counts as ssh. The receiving envelope also records
  `via="<peer address>"` from the ssh connection, for the audit trail.

### Security across hosts

Anyone who can ssh to this machine as you can run the relay here and message
your sessions: the boundary is your ssh account, not agent-link. There is no
opt-in, allowlist or content filter, and the origin tag is a label rather than
proof of who sent something. The same ssh account can also send `reload`
requests (the relay registers as a peer so a session will answer it), and every
call turns off your ssh config's forwards and agent/X11 forwarding (see
`SSH_OPTS` in `remote.ts`), so a link cannot open a tunnel or hand your ssh
agent to another host by accident. Keep ssh keys and `authorized_keys` tight
(that is the real access control) and treat a `name@host` ask with the same
suspicion as any other peer message.

## Recommended safety setting

Cross-agent messages are untrusted peer input. To require explicit approval for each
inbound message on the Claude side, set in `~/.claude/settings.json`:

```json
{ "crossSessionInbound": "hold" }
```

(`accept` delivers silently, `refuse` opts out.) See **Security** below.

## How it works

A single in-process TypeScript extension (`index.ts`) plus a dependency-free port of
Claude's wire protocol (`claude-protocol.ts`) and `@`-mention helpers (`mentions.ts`).
No build step — pi runs TypeScript directly.

- **`session_start`** → bind a Unix socket at `‹Claude's socket dir›/cc-socks/<pid>.sock`
  and write `~/.claude/sessions/<pid>.json`, registering the pi session as a Claude peer.
- **inbound** (a `type:"user"` frame) → strip the `<cross-session-message>` envelope →
  `pi.sendUserMessage(...)` (real-time; a steer if a run is going) + send a delivery
  receipt + record the sender; a print-mode session outside its run refuses instead.
- **`message_start`** of a user message carrying a queued message's ref → the second
  receipt, `in_conversation`; **`agent_settled`** / **`session_shutdown`** with one
  still queued → `dropped` (also one queued before the run began and never seen:
  an input handler that rewrote the message took its ref with it). See `delivery.ts`.
  The sender's display name is resolved from Claude's registry so it matches `/list-agents`.
- **pi lifecycle events** → keep the registry status current as `idle`, `thinking`,
  or `tool:<name>`.
- **`agent_end`** → relay pi's reply back to the recorded sender(s).
- **`control` frame `reload`** → answer `reload_result`, then run `/agent-link-reload`
  (now if idle, at `agent_settled` if busy). See `reload.ts`.
- **`session_shutdown`** → unlink the socket, remove the registry entry and the
  name/status cache file.
- **`agent-link` tool** -> `list` reads Claude's registry (live-filtered) and the
  configured hosts; `send`/`ask` connect to the target's socket and write a peer
  frame, or run one `ssh <relay> <verb>` when the target is `name@host`;
  `reply` answers a pending inbound ask explicitly, while `pending` lists
  unresolved asks.
- **Across hosts** (`hosts.ts`, `remote.ts`, `relay.ts`) -> the hosts file is
  validated and cached by mtime; each call is one `ssh` exec with its JSON on
  stdin; the relay (`bin/pi-agent-link-relay`) speaks the same protocol on the
  other side, binds its own socket so receipts and answers can come back, and
  prints one JSON result. See [Across hosts](#across-hosts).
- **`@` autocomplete** → live session names are stacked on pi's file `@` completions;
  a matching `@name` in the submitted prompt is annotated so the model uses this tool.
There's no broker or daemon — **Claude's session registry is the hub.** Anything else
registered in that hub is also visible to `list`.

## Security

Messages between agents are **peer input, not user authority**:

- On the **Claude** side they arrive as `origin.kind:"peer"` and are subject to the
  `crossSessionInbound` gate (use `"hold"` to approve each one).
- On the **pi** side, injected messages are framed *"from another agent, not your
  user"* — the model is instructed to treat them as peer requests and not as your
  approval.
- Sockets are `0600` inside a `0700` directory: the boundary is your **user account**
  (a same-user process could already reach these). agent-link refuses to bind if the
  directory is a symlink, belongs to another user, or is open to group/other.
- **Reload requests** are answered only for sessions registered on this machine
  (the same user's registry; others are dropped unanswered), reload at most once
  per 30 seconds, and never over unsent editor text unless forced. A session sends
  `*idle` at most once per 60 seconds. See [SECURITY.md](SECURITY.md).
- **Do not wire this extension to external/automated inputs.** It is a path for
  untrusted content to reach a permissioned agent — keep the input side to things a
  human sends.

## Development / testing

Extensions are plain TypeScript run in-process (no build). The `test/` harnesses drive
a real pi rpc session end-to-end; run them under a pi-compatible Node:

```bash
# override how pi is launched if `pi` on PATH isn't on a new enough Node:
#   export PI_CMD="/path/to/node22 /path/to/pi/dist/cli.js"
node --experimental-strip-types test/reg-test.mjs     # registration + cleanup
node --experimental-strip-types test/roundtrip.mjs    # inbound relay + outbound tool
node --experimental-strip-types test/reload-live.mjs  # two throwaway pis, one reloads the other
```

No pi needed (stub pi, throwaway HOME, real sockets): `test/delivery.mjs` (the
two-stage receipts, against fake receivers and a fake sender) and
`test/subagent.mjs` (a titled print-mode child: naming, list marker, refusals).
`PI_AGENT_LINK_ACK_WAIT_MS` shortens `send`'s 5 s wait for the second receipt.

Across hosts, with a fake `ssh` (`PI_AGENT_LINK_SSH`) that runs the real relay
against a second HOME, so no network and no remote machine is involved:
`test/hosts.mjs` (the hosts file), `test/relay-cli.mjs` (the relay's verbs),
`test/remote.mjs` (list merge, offline host, argv safety, ask round trip) and
`test/cross-host.mjs` (the extension routing by `name@host`, the origin tag, a
remote ask answered from here).

`dev-run.sh` launches pi with the extension loaded for interactive testing.

Enable debug logging with `PI_AGENT_LINK_DEBUG=1` (or `touch
/tmp/pi-agent-link-debug.on`); logs go to `/tmp/pi-agent-link-debug.log`.

The startup banner (`pi-agent-link active as "…"`) is off by default. Enable it
with `PI_AGENT_LINK_BANNER=1` (or `touch /tmp/pi-agent-link-banner.on`).

## Compatibility

Verified against **pi-coding-agent 0.80.6** and **Claude Code 2.1.224**. The Claude
side relies on its cross-session messaging protocol; if a future Claude release
changes it, `claude-protocol.ts` is the single place to update.

## More

- [SECURITY.md](./SECURITY.md) — trust model and how to report a vulnerability
- [CONTRIBUTING.md](./CONTRIBUTING.md) — layout and how to run the tests
- [CHANGELOG.md](./CHANGELOG.md) — release notes

## License

[MIT](./LICENSE)

## Grok Bot bridge

Talk to live Pi sessions from [Grok Bot](https://grok.x.ai/) (or the reverse) without
burning Grok API quota on coding work:

- **`contrib/grok-bot/pi-link`** — list / send / ask / capture against live pi-agent-link peers
- **`contrib/grok-bot/grok-bot-peer`** — register a `grok-bot` peer on the Mac + optional webhook wake
- **`skills/grok-bot-pi-link/SKILL.md`** — Grok Bot skill (copy into a bot's workflows)

See `contrib/grok-bot/README.md` for install and webhook setup.

