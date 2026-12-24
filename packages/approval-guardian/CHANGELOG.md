# Changelog

All notable changes to this project are documented here. This project uses [semantic versioning](https://semver.org/); before `1.0.0`, minor versions may include intentional compatibility changes.

## Unreleased

### Fixed

- **Security, breaking:** a project's `model`, `fallbackModel`, `timeoutMs` and `policy` are ignored with a warning, even in a trusted folder; set them in the global config. Pi can trust a folder, and on `/reload` save that, without asking, so a cloned repo's `.pi/approval-guardian.json` could pick the reviewer and its policy. `review` and `deny.paths`, which only tighten, still count.
- A quoted Gradle test filter such as `--tests '*Ring*'` no longer counts as a private-data read just because its wildcard matches `keyrings`.

## 0.9.0

### Added

- **Settings menu.** In interactive TUI mode, bare `/approval-guardian` opens a settings menu for the reviewer model, fallback model, review timeout, custom policy, per-tool review rules, and the temporary bypass.
  - The model rows open a picker listing models with configured authentication. Typing filters the list; every space-separated word must appear in the model name.
  - The policy row opens an editor. Saving empty text removes the custom policy.
  - Changes are saved to the global config file (`approval-guardian.json` in the Pi agent directory). The file is written atomically with mode `0600`. Keys the menu does not manage are preserved. Choosing a `default (…)` value removes that key. A file that is not a JSON object is never overwritten.
  - The bypass row uses the same transition as `/approval-guardian bypass` / `enable`. It is never written to config.
  - When an environment variable or a trusted project config overrides a value, the row's description says so. The menu does not edit those sources.
- `/approval-guardian status` prints reviewer readiness, channels, config sources, and warnings.
- Temporary bypass survives `/reload` of the same TUI session. It is held in process memory only; `/new` and `/fork` record a copied bypass as off.
- A session that ended bypassed gets the bypass turned back on when it is resumed or restarted into, in interactive TUI mode only, through the same path as `/approval-guardian bypass`: the below-editor warning, the state event, the process slot and a warning notice saying so (no duplicate session entry). The last `approval-guardian-bypass-state` entry is read in file order, so navigating the tree back to a bypassed node restores nothing. A guardian-owned marker, `approval-guardian/bypassed-sessions.json` in the Pi agent directory (mode `0600`, directory `0700`, atomically written, at most 200 rows and 64 KB, deleted by `enable`), records which sessions ended bypassed: a session entry alone, from an imported or copied session file, only prefills the editor with `/approval-guardian bypass` (warning included, editor left alone when it holds text) and never turns the bypass on. Nothing is restored on `/new`, `/fork`, `/reload`, or in RPC, JSON, and print modes; `/new` and `/fork` append an `active:false` entry for a bypass they copied. `pi-restart-all` no longer types the command: the guardian restores it.
- Bypass control requests can set `quiet: true` to skip the activation notice when the caller already shows the bypass state. The below-editor warning is still shown.
- `@earendil-works/pi-tui` is now a declared peer dependency (`>=0.80.7 <0.81.0`).

### Changed

- **Bare `/approval-guardian` in TUI mode opens the settings menu instead of printing status.** Use `/approval-guardian status` for the previous output. Outside TUI mode, bare `/approval-guardian` still prints status.

### Fixed

- Shell commands are now classified using each word as the shell would see it: quoting is tracked, `\x` escapes are resolved, and every brace expansion is checked.
- Regex patterns, prose, and extension-only globs no longer cause false private-read reviews. These exemptions are switched off when the command runs a shell (including escaped names such as `ba\sh` and variables such as `S=sh; $S -c …`) or names a directory that holds private data.
- Confidential Pi paths stay private when they are hidden behind brace expansion or reached through a symlink.
