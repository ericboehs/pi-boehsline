# rex-tab

Names the [Rex](https://www.superlogical.com/rex) tab that holds pi after the session's name, and puts the tab's old label back when pi quits.

Rex labels a tab after the program and directory (`pi-ericboehs`) and ignores the title pi sets, and its agent integration has no hook for pi. With this, seven pi tabs read `Earl`, `iFAMS`, `Victor`… instead of `pi-ericboehs` four times.

- **When:** at startup, on `/name` or an auto-name, and on `/new`, `/resume` and `/fork`. An unnamed session puts the original label back.
- **Which tab:** the window that holds `$REX_BLOCK`, looked up each time, so a pane moved to another tab still works.
- **Restoring:** the label the tab had before is saved per window in `$TMPDIR/pi-rex-tab/`, so `/reload`, a restart or a crash doesn't lose it. It's only put back while the tab still shows the name pi set; a tab you renamed yourself is left alone. A tab that had Rex's default label (`Window 1a2b3c4d`) goes back to the default.
- **Where it stays off:** outside Rex (`$REX_BLOCK` unset) and outside the TUI, so subagents and other headless pi runs that inherit `$REX_BLOCK` don't touch the tab.

Needs the `rex` CLI on `PATH` (Rex puts it there). Failures are silent: a missing `rex` or an unreachable server just leaves the tab as it was.
