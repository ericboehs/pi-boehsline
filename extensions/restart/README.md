# restart

Lets `bin/pi-restart-all` restart every pi running in tmux and resume each one where it was, for
example after a pi update that `/reload` can't pick up. No command.

Each interactive pi in a tmux pane keeps a record in `~/.local/state/pi-restart/live/<pid>.json`
(mode 0600): its session file, cwd, tmux pane and socket, whether the approval guardian is
bypassed, and whether the agent is idle. `SIGUSR2` asks pi to shut down; pi waits until the
agent is idle, so a running turn finishes first.

`pi-restart-all` (in this package's `bin/`) then, for every session at once:

1. sends `SIGUSR2` and waits for pi to exit (15 minutes at most, `--wait`);
2. starts `pi --session <file>` in the same pane (typed into the pane's shell, or the pane is
   respawned when it closed with pi);
3. if the session ended bypassed, the guardian turns the bypass back on itself as the new pi
   starts; `pi-restart-all` types nothing into the pane for it. The bypass is never a flag or a
   file that could start pi bypassed.

A pane left scrolled back (copy mode) leaves it before the command is typed. A pane with tmux's
`synchronize-panes` on is never typed into, since its neighbours would get the command too: its pi is
left running and the output (the log, for a background run) says so. If that is turned on while pi is
still leaving, pi comes back in a new window.

One restart of a pi at a time. The first run to claim it does it; any other says "already restarting" and
leaves that pi alone. The claim is a link, `~/.local/state/pi-restart/claim-<pid>`, that names the run and
goes away with it; one left by a run that was killed doesn't count.

It runs in the background (under the tmux server, so it can restart the pi that started it) and
logs to `~/.local/state/pi-restart/last.log`. `--dry-run` lists what it would do, `--only %12`
restarts one pane. Sessions started before this extension are listed; `/reload` them once, or
pass `--reload-old` to type `/reload` only when agent-link shows idle and pi still owns the
foreground. It skips stopped jobs and panes in copy mode. Save drafts first: it clears the editor line.

With `--only`, `--session FILE` resumes that file instead of the record's, and `--cd DIR` types
`cd -- DIR && pi --session FILE` (a respawned pane's shell starts in `DIR` too), quoting both with
`printf %q`. `--cd` needs `--session` (pi takes its directory from the session header), and neither may contain control characters. [cd](../cd/README.md)'s `/cd <dir>` uses both to continue a conversation elsewhere.

`--only %12 --owner-pid PID` restarts that one pi or nothing. Botsun's core uses it for Restart from the phone. It reads only `live/PID.json`, which must be a file nobody else can write, name that pid and pane, and say pi is idle with a session file that is there. It hands over to that record's tmux server and to no other, without the `nohup` fallback, and passes on only the variables it needs. What it checked goes along: the pid and its start time, the pane and its terminal, the tmux server and socket, and the session. Right before the signal all of it must still hold, no more than 15 seconds after the script started. A pane with `synchronize-panes` on is refused, because the command would be typed into its neighbours too. A pane left in copy mode leaves it before the command is typed. A pi that got the signal can't be told to stay, so this mode waits a day for it to go idle (`--wait` changes that). A refusal before tmux has the job is in the log too, added to the log of the other run when that is why. When another run has that pi, it waits up to 3 seconds for that run to send the signal or give up before it refuses, so Botsun doesn't say "didn't happen" about a restart that is under way. If another tmux server runs on that socket once pi is gone, nothing is typed, and the log has the command to resume. It can't be combined with `--session`, `--cd` or `--reload-old`.

[botsun-owner](../opt-in/botsun-owner/README.md)'s Restart (the phone's info sheet) runs
`pi-restart-all --only <its pane> --owner-pid <its pid>` and requires both the record and a saved session file.
