# provider-usage

Usage and quota chips for your providers, shown by the [footer](../footer/README.md). **Tool:** `provider_usage`, deferred: the model finds it with `tool_search` when needed, so it costs no context otherwise (reads the cache; refreshes one named provider on request). Each provider also gets a command, such as `/copilot-window`.

| Provider | Shows | Credentials |
|---|---|---|
| openai-codex | rate-limit windows | pi's own login |
| github-copilot | premium request allowance and pace | pi's own login |
| xai (grok) | rate-limit windows | pi's own login |
| anthropic (Claude Pro/Max) | the 5h session plus the weekly meter of the model family in use (opus/sonnet; `weekly_all` when the family has none), from the response's `limits[]`; a meter with no reset (an unused window) has nothing to pace against, so it is skipped until you use that model family. `is_active` says which window is being enforced, not which has usage. `/claude-window`'s detail lists every meter. The footer hides the $ estimate | pi's own OAuth login (`/login` → Anthropic) |
| cerebras | rate-limit windows | `CEREBRAS_API_KEY` |
| opencode-go | usage windows | `OPENCODE_SESSION_COOKIE` + `OPENCODE_WORKSPACE_ID`, or Safari's cookies |
| ollama | usage | `OLLAMA_SESSION_COOKIE`, or Safari's cookies |
| fireworks-nexus (nexus) | Nexus plan windows: the rolling 5h session (`5H`) and the month (`1M`), with resets in `/fireworks-nexus-window`; an overage status other than active is a short note, such as `(overage off)` | `FIREWORKS_NEXUS_API_KEY` (the Nexus inference key, the same one `models.json` uses). No browser cookies. Its user name (`accounts/{a}/users/{u}`, no secret) is looked up once and cached in `nexus-user.json` |
| openai-api | organization API spend this UTC month, with the organization spend limit | `OPENAI_ADMIN_KEY`; `OPENAI_MONTHLY_BUDGET` overrides the limit |
| anthropic-api (claude-api) | organization API spend this UTC month, excluding Priority Tier | `ANTHROPIC_ADMIN_KEY`; `ANTHROPIC_API_MONTHLY_BUDGET` sets an optional bar |
| fireworks | rated account costs this UTC month (including credit-paid usage), with the monthly quota | `FIREWORKS_API_KEY` and `FIREWORKS_ACCOUNT_ID`; `FIREWORKS_MONTHLY_BUDGET` overrides the quota |
| baseten | spend this month | `BASETEN_API_KEY`; `BASETEN_MONTHLY_BUDGET` sets the bar |
| openrouter | spend | `OPENROUTER_API_KEY`; `OPENROUTER_MONTHLY_BUDGET` sets the bar |

The window providers (Claude, Copilot, Codex, Grok) also publish their numbers as data through `lib/usage-snapshot.ts` (`{provider, windows: [{label, percent, resets_at?}], extra_usage?, stale?}`), whether or not the footer shows the chip: [botsun-owner](../opt-in/botsun-owner/README.md) sends them to the phone. Claude publishes every meter with a reset (`5h`, `week`, `opus week`, ...), and `extra_usage` while the overage alarm is on; `stale` means the last fetch failed or nothing refreshed in 15 minutes.

Keys come from the environment, then the secret command (`secrets.command` in `boehsline.json`, `fnox get` by default). Reading Safari's cookie store needs Full Disk Access for your terminal; only the one cookie is read.

A chip shows only while you're on that provider. Fetches never block startup or the model picker: each refresh is fire-and-forget, and a late response is discarded if a newer one started. A failed fetch keeps the last value and warns once.

`~/.pi/agent/usage-cache.json` holds one entry per chip: `value` (the text), `resetDate`/`resetMs`, `fetchedAt`, and — for Copilot — `quota` with the numbers behind the text (`entitlement`, `remaining`, `usedPercent`, `perDayPercent`, `workdaysElapsed`, `workdaysTotal`, `allowanceWorkdays`, `resetDate`). The window drivers also write `windows` — the same meters as data (`{label, percent, resets_at?}`) — and, for Codex and OpenCode Go, the soonest meter as `resetMs`, so a reader can tell a provider is used up and when its window reopens without parsing the text ([failover](../failover/README.md) does). Claude's entry is keyed per model family (`claude-window:opus`, `claude-window:sonnet`) so concurrent sessions on different families never adopt each other's filtered value. Other tools read those rather than parsing `"13.6/22.2W: 66.5% 3.7%/d"`; botsun's work budget uses `remaining` and `allowanceWorkdays` to set its daily dollars. Entries without `quota` were written by an older session and are replaced on the next fetch.

Chips refresh when a session starts, when you switch models, after each turn, and on a 2-minute poll. The poll only calls provider APIs during a run or within 10 minutes of the last turn. An idle session reads the shared cache file instead, picking up whatever an active session fetched, and its next turn refreshes right away. After each turn a session also adopts any newer value in the shared file, even while its own copy is still fresh.

## Announced Codex resets

OpenAI sometimes announces an extra Codex reset. While [codex-resets.com](https://codex-resets.com) lists one, the Codex week is paced from its start to that time instead of to the weekly reset. The footer chip shows the time with a `*` (`14% Sun 6:00p*`), and the details add "extra reset announced for Sun 6:00p, then weekly Jan 2 4:23p".

- It counts only while its status is `scheduled`, its type is `regular` (a banked one is used by hand), and its time is ahead and before the true weekly reset. The 5h window never changes. If the time passes and nothing happened, the weekly pace is back at the next repaint.
- The site is asked only along with a Codex usage fetch, at most once per 15 minutes per user across agent directories (stamped in `$XDG_STATE_HOME/pi-provider-usage/usage-codex-reset.json` first, default `~/.local/state`, failures included), with its ETag, a 2-second timeout and a 64 KB limit. Nothing about your account is sent, and only the date is kept. While the site is down or odd, the last good answer counts for 6 hours.
- In `usage-cache.json` it is its own optional field on `codex-window`: `scheduledReset: { at, until }` (ms). It stays for up to 6 hours after `at` while still trusted and the same week is running (a start at or past `at`, or more than an hour later than first seen, retires that announcement), so a reader can say the reset is late; nothing paces against it by then. `resetMs` and `windows` stay the true ones. Anything that waits for a reset or acts on one must use those, not the announcement.

```jsonc
// ~/.pi/agent/boehsline.json: off hides cached announcements too and never asks the site
{ "provider-usage": { "codexAnnouncedResets": false } }
```

## Saved Codex resets

The Codex usage answer also counts the resets saved on the account. When there are any, the details add "1 saved reset, expires Jan 14". The dates come from a second GET to the same service, made only when the count is above 0 and at most once an hour (stamped in `usage-codex-saved.json`). Usage never waits for either lookup. New dates appear on the next usage fetch, even after a manual refresh. Saved dates and week history are private to the account. The Codex chip adopts a shared sample only if its private stamp in `usage-codex-owner.json` matches both the sample and the current account. Switching accounts or changing the count clears the old dates without resetting the hourly limit. Without a known account or dates the count shows alone. The cache entry carries `savedResets: { count, expiresAt? }`, no ids. It is read only: nothing in pi uses a reset.

## Background polls

A provider nobody is on would never refresh: its cache entry goes stale, and its OAuth token expires unrefreshed. So SuperGrok (`xai`) is also polled every 30 minutes while any pi is running, whatever model it uses, as long as you are signed in with `/login` (never with an `xai-` API key). Set the interval per provider:

```jsonc
// ~/.pi/agent/boehsline.json
{ "provider-usage": { "backgroundPollMinutes": { "xai": 30 } } }
// 0 turns one off; "openai-codex" and "github-copilot" may be added (minimum 5)
```

`fireworks-nexus` polls every 15 minutes by default (also its minimum); a missing key skips the poll silently, and a rejected key (401/403, "Nexus API key rejected") is not retried for 15 minutes. `openai-api`, `anthropic-api`, `fireworks` and `baseten` also poll hourly by default (minimum 60 minutes). Set the corresponding name to `0` to disable it. Missing credentials skip the poll silently. The admin keys are separate from model credentials; use a secret store. API costs may lag a UTC day or more. If a spend limit is unavailable, the chip still shows dollars.

Grok, Codex and Copilot require pi's own OAuth sign-ins. Their polls go through pi's auth (`getProviderAuth`), so pi refreshes the token itself. Claude subscription entries are per model family and do not poll in the background.

One pi on the machine fetches per interval: each checks every 5 minutes (first 15 s after start) and skips when the cache entry is younger than the interval. The winner of the shared fetch lock stamps the attempt in `usage-background.json` before fetching, so a failed refresh or a sign-out is retried at most once per interval machine-wide. Failures are quiet: no UI, one line per streak in `provider-usage.log`, and the cache keeps the last value with its `fetchedAt`. Timers don't keep pi alive, stop at session shutdown, and never start in `-p` or json mode.

## Without pi: `pi-usage-refresh`

`bin/pi-usage-refresh` (what `pi-usage` runs) refreshes stale rows with plain Node, through the same cache lock, attempt stamps and cooldowns. It loads `headless.ts` and `drivers.ts` only: no pi, typebox or tool-search. Every driver runs except Cerebras, whose probe spends quota on a completion.

- Due at: windows 2 minutes (Claude 110 s), Ollama and OpenCode Go 60 s, Nexus 15 minutes or its longer configured interval, billing 60 minutes or longer, OpenRouter 5 minutes.
- Codex, Claude and Grok use the stored OAuth access token, read once per batch from `<agentDir>/auth.json` without pi's lock. Only `type: "oauth"` with at least 10 minutes left counts (pi refreshes inside 5); anything else, or a half-written file, is skipped. It never writes auth.json, creates `auth.json.lock`, calls a token endpoint or retries after a 401. A skipped sign-in holds nobody back, so pi itself can refresh and fetch.
- Copilot uses the stored GitHub token (`refresh`, never rotated by pi) against `copilotUsageEndpoint(enterpriseUrl)`.
- Claude makes one request and rewrites each family entry already in the cache (`claude-window:opus`, ...), else the base key.
- Ollama and OpenCode Go read the same sources as the extension (environment, Safari cookies, secret command); OpenCode Go and OpenRouter also take a literal stored API key, never a `!command` or `$ENV` one. Cookies stay in memory. With no readable source the row is skipped.
- Nexus needs no `auth.json`: it reads `$FIREWORKS_NEXUS_API_KEY`, else runs the secret command with stdin closed (no TTY). With no key the row is skipped.
- Skips carry a fixed reason: `secret-unavailable`, `not-signed-in`, `token-expiring` or `auth-unreadable`.
