# auto-session-name

Names a fresh session as soon as its first run starts, from your opening prompt (a prompt too short to name from, like "hi", waits for the first reply), unless you already named it. **Command:** `/auto-name` (regenerate now).

Names read like a character on the job: the thing being worked on, then one role noun, in Title Case with spaces and at most 30 characters. A chicken coop door that alerts every morning becomes **Chicken Door Alert Tamer**; a flaky CI test, **Flaky CI Wrangler**.

- A fork keeps its inherited title until its first new prompt or reply gives it a title of its own. Copied messages don't count. Subagents and Botsun residents keep their starting titles.
- `--name` and `/name` always win, and a resumed session is never renamed automatically.
- A subagent's child with a task title (`PI_SUBAGENT_CHILD` and `PI_SUBAGENT_TITLE`, set by the [subagent extension](../subagent/README.md)) is never named: agent-link registers it under its title.
- Names that look like agent-link's derived peer ids (`pi-myrepo`, `pi-myrepo-2`) count as unnamed, so they still get a real title.
- One cheap call to a fast model, trying a short list in order until one answers; a 402 or quota error just moves to the next. The default list is OpenCode Go's flash models (a flat subscription). Without OpenCode Go, the session's own model names it, so the conversation only goes to a provider the session already uses. With no usable model at all, it stays quiet.

**Icon.** The same call picks the session a look (a Botsun icon: a shape or a character) and a color that fit the name: a cactus tamer gets a cactus. The choices come from Botsun when it's connected, else from Botsun's icon export on this Mac (`~/.local/share/botsun/icons`, with the words Botsun last sent for each look), so no Botsun is needed. The pick shows by the session name in the footer ([session-icon](../session-icon/README.md)) and, with [botsun-owner](../opt-in/botsun-owner/README.md) loaded, goes to Botsun as soon as it can take it. The automatic naming only suggests: a session that already has a look (a `/icon` pick, the phone's, or an earlier suggestion) keeps it. `/auto-name` run by hand re-picks the look along with the name and replaces the old one, on Botsun too (now, or once it's back); its note says both (`named Cactus Winter Keeper · icon: nature.cactus, green`). With no export and no Botsun, it's a name alone.

| Variable | Effect |
|---|---|
| `PI_AUTO_NAME=0` | turns it off |
| `PI_AUTO_ICON=0` | names without picking a look |
| `PI_AUTO_NAME_MODEL=provider/id[,provider/id…]` | the models to try, in order; an explicit list never falls back to the session's model |
