# pi-approval-guardian

**A fail-closed-by-default approval gate for Pi tool calls.**

It reviews agent shell commands, private-data access, and sensitive file mutations with an isolated reviewer model before execution.

[![npm version](https://img.shields.io/npm/v/pi-approval-guardian.svg)](https://www.npmjs.com/package/pi-approval-guardian)
[![CI](https://github.com/mics8128/pi-approval-guardian/actions/workflows/ci.yml/badge.svg)](https://github.com/mics8128/pi-approval-guardian/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Pi package](https://img.shields.io/badge/Pi-package-6c5ce7)](https://pi.dev/packages/pi-approval-guardian)

**English** · [繁體中文](README.zh-TW.md) · [简体中文](README.zh-CN.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [Español](README.es.md)

> [!IMPORTANT]
> Pi extensions run with your user permissions. Review the source before installation. Approval Guardian reduces risk but is not an operating-system sandbox.

## Install

```bash
pi install npm:pi-approval-guardian
```

The built-in defaults use `openai-codex/codex-auto-review` with a 90-second deadline. If the official Codex provider is not authenticated yet, run:

```text
/login openai-codex
/reload
/approval-guardian status
```

No configuration file is required for the default setup.

## What it protects

| Tool/action | Default review scope |
| --- | --- |
| `bash.command` | Always reviewed |
| `grep.path` | Reviewed outside the project or when path/pattern/glob/effective scope may expose private data |
| `read.path` | Reviewed for known private data |
| `find.path` / `ls.path` | Reviewed for known private paths |
| `write.path` / `edit.path` | Reviewed outside the project or on private/sensitive paths |
| Other tools with a string `path` | Default to `private-only` |

Ordinary clean in-project source edits and searches run without reviewer latency. Commands entered directly through Pi `!`/`!!`, another terminal, or another process are not intercepted.

## How it works

```text
Pi agent tool call
        │
        ├─ ordinary action ───────────────────────────────► execute
        │
        └─ covered action
               │
               ▼
      isolated Guardian reviewer
      normal review: read · grep · find · ls
      private-data review: no tools
               │
         ┌─────┴─────┐
         ▼           ▼
       allow      anything else
       execute     block
```

While Guardian is enabled, only a valid reviewer response with `outcome: "allow"` permits a covered action to execute. Denials, timeouts, invalid output, missing authentication, provider failures, cancellation, and an open circuit all fail closed.

Private-data access additionally requires explicit authorization in captured direct-user input and reviewer `user_authorization: "high"`. Only input Pi reports to Guardian as interactive or RPC counts as direct authorization; expanded skill/template bodies, extension-injected user-role messages, and unmarked legacy messages remain untrusted. Earlier-loaded input-transform extensions are inside Pi's trusted extension boundary because extensions already run with full system permissions. After upgrading or resuming an older session, repeat the exact private-source authorization if needed. The reviewer cannot inspect the pending private target while deciding whether access is authorized.

## Deny list (Boehsline)

Some folders hold secrets no reviewer should be able to approve reading: `~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.config/gh`, `~/.config/op`, `~/.netrc`, `~/.docker/config.json`, `~/.kube`, `~/Library/Keychains`, browser profiles and cookies, and the rest of `DEFAULT_DENY_PATHS` in `src/hard-deny.ts`, plus keychain dumps (`dump-keychain`, `security export`). Inside them, `~/.ssh/config`, `known_hosts`, `authorized_keys`, `*.pub` and `~/.aws/config` stay readable (`deny.allow`). A tool call that reaches one is blocked before the reviewer runs, and the reason tells the model not to work around it. Only `/approval-guardian bypass` lets it through.

Path tools are exact (`~`, relative paths and symlinks resolved). Bash is best effort: any word that names a deny root, resolves into one, or (in code) names one home-relative, and recursive readers pointed above one. Programs that use a key without printing it (`ssh -i`, `ssh-add`, `ssh-keygen -f`, `kubectl --kubeconfig`) may still name it, and `ssh host` or `git push` name nothing.

```json
{ "deny": { "paths": ["~/.ssh", "~/secrets"], "commands": ["\\bvault read\\b"] } }
```

In the global `approval-guardian.json` a list replaces the defaults; in a trusted project's it only adds.

Secret CLIs are a softer case: `security find-generic-password -w`, `gh auth token`, `op read`, `op item`, `op inject`, `op run`, `op signin`, `op document` and `op vault` (direct, piped, in `$(…)` or `sh -c`) are reviewed as a private-data read, so they need the user's explicit authorization, even with bash review off. `secretCommands.patterns` and `secretCommands.allow` (default allow: `fnox`) configure it; a project may add patterns but not exemptions.

## Owner-only commands (Boehsline)

`botsun pair` and `botsun setup` need the owner's own yes: pi trusts the device that uses the code they draw at once. The reviewer still reviews the call, then a dialog shows the command, with the refusal as its first choice. Esc, an abort or an error is a no, and three in a row end the turn as reviewer denials do. In a session without a dialog (a subagent, print, JSON or RPC mode) the call is refused before the reviewer, and the model is told to say "Run botsun pair yourself in a terminal." This holds with bash review off too, and isn't configurable. `/approval-guardian bypass` turns it off with everything else.

What runs counts, not what is only named: any path to `botsun`, any flags, inside `sh -c` (or `busybox sh`/`ash`, `pwsh -c`), `ssh` (its `-o ProxyCommand=` too), `sudo`, `env`, `script`, `expect`, `git rebase --exec`, `git difftool --extcmd` and a `git -c alias.x='!…'`, a one-liner that starts programs, and a terminal the agent opens or types into (tmux, rex, screen, `osascript`, `open -a Terminal`, a `*.command` file). Shell scripts it runs or opens are read; one too big or too binary to read asks if its bytes hold `botsun pair` or `botsun setup` (a compiled program run by path, ELF or Mach-O, isn't searched). `botsun $x` asks, since it can't be read. `grep 'botsun pair'`, a commit message or a doc being written doesn't ask. Like the deny list it is best effort: it stops a careless agent, not a program built to hide the call (a renamed copy, a word put together at run time, keys typed over several calls, a task runner such as `make`, `just`, `rake` or `npm run` running a recipe the agent wrote earlier).

A command that sets `BOTSUN_OWNER_PIN_DIR` is refused outright, and `~/.local/state/pi-botsun-owner` (which devices pi trusts) is on the deny list. A global `deny.paths` replaces the defaults, so add the folder there if you set one.

## Private-data rules

The classifier targets common credential and private-data locations without attempting to be a full DLP system.

Examples include:

- `.env`, `.npmrc`, `.netrc`, `.pypirc`, Git credentials, service-account files, and credential/secret directories;
- SSH/GPG keys, cloud CLI credentials, Kubernetes and Docker authentication;
- browser login stores, password managers, keychains/keyrings, VPN material, private certificates and Terraform credentials;
- common Linux, macOS, and Windows credential locations;
- Pi authentication, settings/model/Guardian/trust files, API-key files, run/session/delegate history, memory, context/session databases, and search indexes.

The entire `.pi/` directory is **not** treated as private. Installed package code and skill documentation under `.pi/agent/npm/node_modules/`, plus user skill/agent/extension source, are not private solely because they are stored under `.pi/`. Individual files may still match another private rule.

Read classification and mutation classification are separate: project `.pi/skills`, `.pi/agents`, `.pi/extensions`, prompts, themes, chains, and package metadata remain sensitive mutation surfaces because changing them can alter Pi behavior. They are reviewed before mutation, not treated as confidential merely when read.

Canonical paths and symlink targets are checked before project-boundary decisions.

## Reviewer behavior

- Keeps reviewer state in an isolated in-memory session; the final fallback may use the main session's model identity but never its conversation state.
- Provides only read-only investigation tools for normal reviews; reviewer-only guards reject classified private paths and scopes before execution.
- Provides no tools for private-data authorization reviews.
- Never provides `bash`, `write`, or `edit` to the reviewer.
- Treats transcript, files, tool output, and planned actions as untrusted evidence.
- Reuses each distinct channel's reviewer session with bounded full-to-delta transcript updates.
- Retries malformed output and selected transient provider failures up to three attempts within one shared deadline per reviewer channel.

Three consecutive adverse batches, or ten adverse batches among the latest fifty reviews, open the per-run circuit. Denials, timeouts, and failures are adverse; allows and cancellations are not. Sibling tool calls emitted by one assistant message form one batch.

## Optional configuration

Global configuration:

```text
~/.pi/agent/approval-guardian.json
```

Trusted project configuration:

```text
<project>/.pi/approval-guardian.json
```

Its `model`, `fallbackModel`, `timeoutMs` and `policy` count only when trust is saved for the folder or a parent (`/trust`): Pi trusts a folder without asking when it finds nothing there to ask about, and this file isn't something it asks about. `review` and `deny.paths` can only tighten, so they need no saved trust.

Minimal example:

```json
{
  "model": "openai-codex/codex-auto-review",
  "fallbackModel": "openai-codex/codex-auto-review",
  "timeoutMs": 90000,
  "policy": "Never mutate production without exact informed authorization."
}
```

Custom reviewer channels are supported when the provider/model is already registered and authenticated in Pi. After deduplication, Guardian tries the configured primary, configured `fallbackModel`, and finally the current Pi session model. It advances only after a missing model, unusable authentication, or explicit failure. A timeout is terminal for that action and fails closed without trying another channel; allow, explicit deny, and cancellation also stop the chain. Each channel uses its own isolated, incrementally reused reviewer session, and switch notices are UI-only.

### Review scopes

```json
{
  "review": {
    "bash.command": "always",
    "grep.path": "outside-or-private",
    "read.path": "private-only",
    "find.path": "private-only",
    "ls.path": "private-only",
    "write.path": "outside-or-private",
    "edit.path": "outside-or-private"
  }
}
```

Available levels:

- `always`
- `outside-or-private`
- `private-only`
- `off`

Trusted project rules may strengthen, but cannot weaken, the effective global floor:

```text
off < private-only < outside-or-private < always
```

The defaults review every agent-issued `bash` command, while ordinary in-project `grep` searches bypass reviewer latency unless their path, selector, or effective scope may expose private data. Set `grep.path` to `always` for a stricter profile. Disabling `bash.command` removes a major security boundary and is appropriate only when another trusted shell gate or sandbox provides equivalent enforcement.

### Environment variables

```bash
export PI_APPROVAL_GUARDIAN_MODEL="openai-codex/codex-auto-review"
export PI_APPROVAL_GUARDIAN_FALLBACK_MODEL="openai-codex/codex-auto-review"
export PI_APPROVAL_GUARDIAN_TIMEOUT_MS="90000"
export PI_APPROVAL_GUARDIAN_POLICY="Only perform the explicitly requested production action."
```

Primary model, fallback model, and timeout precedence:

```text
environment > trusted project > global > built-in default
```

Policy is additive across global, trusted-project, and environment configuration.

Malformed or unsupported settings produce UI warnings and are ignored; remaining valid settings and built-in defaults stay active, so a configuration typo does not globally block tools. While temporary bypass is inactive, covered actions still fail closed unless a reviewer returns a valid allow decision.

In interactive TUI mode, `/approval-guardian` opens a settings menu for the reviewer model, fallback model, timeout, custom policy, review rules, and the temporary bypass. Model, timeout, policy, and rule changes are saved to the global config file shown above (unknown keys are preserved; choosing a `default (…)` value removes the key). Environment variables and trusted project configs still take precedence, and the menu notes when they do.

Run `/approval-guardian status` to inspect primary, configured-fallback, and current-model readiness plus effective config sources, or `/approval-guardian rules` for the rule matrix. Outside TUI mode, bare `/approval-guardian` prints the status.

### Temporary bypass

When you intentionally need to suspend review for the current Pi runtime:

```text
/approval-guardian bypass
```

A one-line warning remains below the editor for the entire bypass. Covered agent tool calls then proceed without Guardian classification, reviewer inference, approved-input locking, or circuit enforcement; other extensions and tool-internal checks still apply. Restore protection with:

```text
/approval-guardian enable
```

The command changes state immediately, including during an active agent run. Activating bypass disposes any in-flight reviewer and permits its pending covered tool call to continue; it does not release or retry a call that was already blocked, trigger a new agent turn, or grant the agent additional authorization. The bypass is process memory only, keyed to the current session file. It survives `/reload` of that session, and the below-editor warning is shown again when the new runtime starts. A session that ended bypassed gets the bypass turned back on when it is resumed or restarted into, with a notice saying so and the same warning below the editor. That restore needs the guardian's own marker, `approval-guardian/bypassed/<sha256(sessionId)>.json` in the Pi agent directory (one file per session, mode `0600`, deleted by `enable`), and the last bypass entry in file order; a session entry alone, in an imported or copied session file, only offers `/approval-guardian bypass` in an empty editor and changes nothing until you press Enter. `/new` and `/fork` record a copied bypass as off, and neither a reload nor a resume of a different session inherits it. Activation is limited to interactive TUI mode; RPC, JSON, and print modes are refused because a persistent warning cannot be guaranteed. A reload or resume into one of those modes does not restore the bypass.

Bypass and enable notices are UI-only. Guardian intentionally does not inject this control state into agent context: a persisted “bypassed” message could become stale after re-enabling and could be misread as permission. Give the agent a separate, explicit instruction for the work you want performed.

This removes a major security boundary; use it only for a short, intentional window.

## Update and remove

Update this package:

```bash
pi update npm:pi-approval-guardian
```

Reload the active Pi session:

```text
/reload
```

Remove it:

```bash
pi remove npm:pi-approval-guardian
```

Project-local installation and removal:

```bash
pi install -l npm:pi-approval-guardian
pi remove -l npm:pi-approval-guardian
```

Run `/reload` after removal to unload it from the current session.

A versioned install such as `npm:pi-approval-guardian@<version>` is pinned. Install a newer explicit version to move that pin.

## Security and limitations

- Approved actions execute with Pi's normal user permissions.
- Reviewer decisions are probabilistic and can be wrong.
- The reviewer provider receives a bounded transcript and planned-action metadata.
- An authorized private read is not redacted from the main conversation.
- Paths use Pi-compatible `~`, `@`, `file://`, and Unicode-space normalization before classification, but the rules remain heuristic; unusual or renamed secrets may not be detected.
- Shell syntax is not fully parsed; Guardian uses bounded glob matching for common private targets, so indirect shell reads may still fall outside deterministic detection.
- After an allow, Guardian validates and locks JSON-like tool input against later `tool_call` handler mutation; exotic runtime values fail closed. It does not observe commandPrefix, spawnHook, custom-tool internals, or filesystem changes after dispatch.
- Arbitrary pathless or nested-path custom tools, MCP, network, browser, email, deployment, and subagent actions are not automatically gated; they need dedicated enforcement.
- Filesystem state can change between review and execution.
- If the configured primary, configured fallback, and distinct current-model fallback are all unavailable, protected actions fail closed while Guardian is enabled.
- A user-enabled temporary bypass intentionally removes Guardian review, input locking, and circuit enforcement until it is re-enabled or automatically reset.
- Use Pi project trust and OS/container sandboxing separately; they solve different security layers.

For the full behavior and configuration contract, see [docs/REFERENCE.md](docs/REFERENCE.md).

## Development

Requires Node.js 22.19 or newer.

```bash
npm install
npm run check
npm run package:check
```

Test the local package without installing it:

```bash
pi -e .
```

Issues and focused pull requests are welcome. Security-sensitive changes should include regression tests and preserve fail-closed behavior outside the explicit temporary-bypass path.

Maintainers: see [docs/PUBLISHING.md](docs/PUBLISHING.md).

## License and attribution

Original project code is licensed under the [MIT License](LICENSE).

Modified and adapted OpenAI Codex Guardian policy/prompt material remains subject to the [Apache License 2.0](LICENSES/Apache-2.0.txt). See [NOTICE](NOTICE) for attribution and modification details.

This project is Guardian-inspired and is not affiliated with or endorsed by OpenAI.
