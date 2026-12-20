# codex-fast

Use `/fast` to toggle priority requests for `openai-codex`. The footer shows `⚡fast` while enabled. On GPT-6.3 Astra, expect roughly twice the speed for twice the allowance. Other providers are unaffected.

Start pi with `PI_CODEX_FAST=1` to enable it from startup. The toggle isn't saved. [Subagents](../subagent/README.md) opt in separately with `:fast`.
