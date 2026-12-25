# session-icon

**Command:** `/icon` when [botsun-owner](../opt-in/botsun-owner/README.md) isn't enabled (it has its own, which sets the look on Botsun too).

Draws this session's look (its Botsun icon: a shape or a character, in a color) just left of the session name, in the editor's top border or the footer. It works with or without Botsun.

Where the look comes from:

- **auto-session-name.** When it names a fresh session it also picks a look and color that fit the name ([auto-session-name](../auto-session-name/README.md)), from Botsun's catalog when connected, else from Botsun's icon export on this Mac. The pick is taken only while the session has no look: it never covers one.
- **You.** `/icon` with Botsun away ([botsun-owner](../opt-in/botsun-owner/README.md)), or `/auto-name` run by hand, sets the look outright (`session-icon:set`), replacing whatever it was. Botsun gets it once it's back.
- **Botsun** ([botsun-owner](../opt-in/botsun-owner/README.md), `botsun:icon`): the look saved there, a `/icon` pick, the phone's icon sheet, or the suggestion Botsun took. Botsun's word wins, "automatic" included. One exception: a look picked here that Botsun never had (picked with Botsun away, then pi restarted) is offered to it again when it says it has nothing, instead of being lost, and a look you set that Botsun hasn't taken yet is offered whenever Botsun says otherwise. Each is offered once a run, so a refusal stands, and only if botsun-owner takes it then (its own `/icon` in flight, or another session, leaves Botsun's word drawn); a pick botsun-owner already holds itself (an offline `/icon`, said as `held: true`) is not offered back when Botsun refuses it. `session-icon:query` (`{reply}`) answers the look drawn now.

- **Botsun's core** ([botsun-adapter](../botsun-adapter/README.md), tests only for now) sends the same events in place of botsun-owner, and `botsun:icon-unsaved` when Botsun has nothing saved for this session: a look picked here that Botsun never had goes over then, once a run. If Botsun refuses a choice and has nothing of its own to put back, the look from before the choice returns.

The look is kept in the session as a custom entry (never sent to the model), so a resumed session shows it again with no Botsun running.

**`/icon` with Botsun's core.** While core holds the session, this `/icon` hands the choice to core and reads as botsun-owner's does. It asks who is there each time it runs, so there is one `/icon` whichever side has the session, also when core comes up late.

**`/icon` without Botsun.** On a machine without botsun-owner (not enabled, or a subagent's child), this extension registers `/icon` itself, with the same picker and arguments: no arguments shows the looks, then the colors (drawn where the terminal can, else a list); `/icon <look> [color]` sets one (a missing color keeps the session's, else gray); `/icon auto` or `/icon off` clears it. The looks and colors come from Botsun's icon export on this Mac (`~/.local/share/botsun/icons`, `BOTSUN_ICONS_DIR`), which can be copied over from a Mac that has Botsun; without it, `/icon needs Botsun's icon export`. The pick is kept in the session like any other, and goes to Botsun later if botsun-owner is ever enabled.

**Drawing.** In Ghostty, Kitty, WezTerm or Rex (tmux too), the look is drawn 2 cells wide with Kitty graphics placeholders. It plays its busy loop while the agent works, and otherwise rests and blinks like the phone's avatar. The picture is the strip Botsun's host drew of the look (named on its `icons` line; the only one a custom look has), else Botsun's exported strip (`~/.local/share/botsun/icons`, `BOTSUN_ICONS_DIR` to move it). Elsewhere, or until there is a strip, it's a dot in the look's color. The badge goes through the footer's `footer:name-badge` event.

| Variable | Effect |
|---|---|
| `PI_SESSION_ICON=0` | not drawn (the look is still kept) |
| `BOTSUN_ICON_IMAGES=0` | the dot instead of the picture |
