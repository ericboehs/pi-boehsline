# codex-fast

Use `/fast` to toggle priority requests for `openai-codex`. The footer shows `⚡fast` while enabled. On GPT-6.3 Astra, expect roughly twice the speed for twice the allowance. Other providers are unaffected.

Start pi with `PI_CODEX_FAST=1` to request it at startup. The toggle isn't saved. [Subagents](../subagent/README.md) opt in separately with `:fast`.

Startup, `/fast` and `:fast` check the [provider-usage](../provider-usage/README.md) cache before enabling priority. Above 50% of the weekly Codex allowance, the request stays on Standard and you get a notice. Set `PI_CODEX_FAST_MAX_WEEK` to an integer from 0 to 100 to change the cutoff. Missing, unreadable or older-than-six-hours usage allows Fast with a `Fast: usage unknown` notice.
