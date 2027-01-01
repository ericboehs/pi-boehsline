# canvas

<img width="2864" height="1690" alt="Screenshot 2026-10-29 at 14 02 20@2x" src="https://github.com/user-attachments/assets/af4f7034-fa7d-4c40-924a-a99b40eea7cc" />

A live local web page for each session, where the agent posts tables, charts, diffs, checklists and timelines beside the terminal. **Tool:** `canvas`. **Command:** `/canvas`.

Gives each pi session a live local web page for output
that is too wide or long for the terminal. One shared daemon
([`daemon.mjs`](daemon.mjs)) serves `http://127.0.0.1:8790`: an index of
sessions at `/`, and one page per session at `/s/<session-id>`. The page
updates through server-sent events with no reload. Each row of the index
shows the session's goal, its Now line and a one-line plain-text preview of
the agent's last response. A **Simple / Detailed** switch in the index header
(`v`, or `?view=simple`) trims each row to the name, the goal on one line,
the state and the time; the choice is kept per browser. The card renderers (markdown, table, chart, stats, steps,
timeline, json, code, tree, options, kanban, tracker, terminal, diff, mermaid)
live in [`render.mjs`](render.mjs), which the page loads as
`/assets/render.mjs`; botsun's chat bubbles use the same file. Their styles
ship with them in [`render.css`](render.css) (`/assets/render.css`), linked
before the page's own stylesheet so the page's later rules still win. The page
passes its own bits in — copy and Pick buttons, fold storage, the card modal,
the review prompt — so a renderer never reaches for a page global.

- **Status.** After each settled turn that ran tools, Claude Haiku 5.5 on
  Copilot rewrites the status block (goal, now, done, open, next) from a
  digest of that turn and the previous status. It is an in-process
  `modelRegistry.complete()` call, the same pattern as `auto-session-name.ts`.
  The main model does nothing, and a new turn aborts a run still in progress.
  Each run uses one Copilot premium request; tool-free short replies skip it.
  Between Now and the Next / Open / Done columns, **Last response** shows the
  agent's final message of the last turn, without its closing "Next steps"
  block, rendered, below the prompt it answered (clipped to two lines; a click
  shows it all). canvas.ts writes it to `reply.json` when a turn settles (no
  model involved), so a short turn updates it too. The heading folds it,
  remembered per browser. The reply's Next steps options show under it as
  buttons; a click sends that option to pi (see Talk-back). When they are
  there, the status's own Next column is left out, as it would repeat them.
- **Talk-back.** Under Last response, a message box writes to this
  session's pi (`i` focuses it, Esc leaves). Enter sends; while a turn runs
  Enter steers it and ⌥Enter queues the message for after, ⇧Enter is a new
  line. Next steps buttons, an `options` card's Pick and a kanban card's
  Send to pi send at once, with 3 s to undo, and queue behind a running
  turn; ⌥-click copies instead. On an ended session the box is disabled and
  the buttons copy. How it works:
  - The page posts `/s/<id>/send` (`X-Canvas: 1` and a matching Origin, like
    `/clip`). The daemon refuses sessions that aren't running and writes
    `inbox/<ms><seq>-<hex>.json` (mode 600, folder 700), at most 20 waiting.
    The counter keeps two writes in the same millisecond oldest first.
  - An answer to an `options` card (a Pick or a Needs you reply) also sends
    `pick { section, ask }`, looked up in the record at the tap. The daemon
    stages it as `inbox/.<name>.pick`, claims it on Botsun's host socket with
    one fresh `client` id, and only then renames it to `<name>.json`, the one
    form pi reads. A lost reply repeats the same claim once; after that the
    page says "Not sent", the file becomes `.undo`, and the daemon releases
    the claim, at any age, until the server says ok, then once more about
    10 s later (a claim may land late) before the file goes. Until the first
    ok the page shows that question as open. A new tap releases the old claim
    first and gets a `client` of its own. `settlePick` settles all of these,
    also at the daemon's start: a tap cut off before it was answered goes in
    once within a minute, and is only taken back after that. A tap on an
    unknown question asks once more. If the lookup or claim still fails,
    nothing goes out. "Already answered" and "the question changed" come
    back as 409 and queue nothing. Standalone sessions, older servers and
    ordinary cards from before the host's `since` still send without a record.
  - While an answer waits in Undo or is on its way the card shows it instead
    of the buttons; Undo or an error brings them back, and an error also asks
    for the state again.
  - The daemon reads the chat's card record from the host socket's `cards`
    `state` and returns it as `record` from `/api/s/<id>`; `POST /s/<id>/card`
    passes fold/read/archive marks on. A reply without a record keeps the last
    one of the visit. Card folds are saved in the record (without one they last
    for the visit; automatic cards always do); the embedded read-only page
    writes no marks.
  - Once stored, the draft clears. The page shows when messages are waiting
    for pi, even if you need to reopen the chat for them to go through.
    The watcher leaves files in `inbox/` during compaction and takes them
    when pi can start a turn or accept a steer or follow-up.
  - `inbox-ack.json` records the last 10 results. The sending page shows
    how a message went and offers the text to copy if pi refused it.
  - A file queue, not a socket, so a message survives the daemon
    restarting (as it does after every code change).
  - Dialogs open in pi's terminal (an `ask`, a confirm) can't be answered
    from the page.
- **Review mode.** On `diff` and `code` sections, hovering a line number
  shows a +; a click opens a comment box under that line (drag down the
  gutter, or ⇧-click another line's + while the box is open, for a range;
  ⌘Enter adds it, Esc cancels). In a diff a comment sits on the new line,
  or the old one for a deletion; in split view on the side you clicked.
  Drafts show under their lines with Edit and Delete, and survive a reload
  and the Unified / Split switch (localStorage per session). Once there is
  one, a bar at the bottom gathers them: the count (a click jumps to the
  next), an optional summary, a verdict (Comment, Approve, Request
  changes), Discard (click twice) and **Send review**, disabled during
  Undo and while the page posts the review. It sends one
  message through talk-back: the verdict, the summary, then each comment
  under `path:lines` and its section, with up to 30 of its lines quoted.
  Sent comments stay on their lines, dashed and marked Sent, until their
  section is replaced. On an ended session Send becomes Copy review. The
  Files changed modal's diffs don't take comments.
- **Session info.** Click the session name in the header (or press `I`) for
  a read-only panel: model and thinking level, context use with a bar,
  prompts, replies and cost, repo status (branch, ahead/behind, staged,
  modified and untracked counts, last commit), UniiChat's live stats, and
  provider usage from `provider-usage.ts`'s shared cache (this session's
  provider first; entries over a week old left out). canvas.ts writes
  `info.json` after each reply and on a model, thinking level or compaction
  change; the daemon adds `git status` (with `GIT_OPTIONAL_LOCKS=0`, so it
  never takes the index lock) and the usage cache when the panel opens
  (`GET /api/s/<id>/info`). The panel redraws in place while it's open.
  UniiChat's stats come from `globalThis[Symbol.for("pi-uniichat")]`,
  which pi-uniichat publishes; the row shows only when it is loaded.
- **Sections.** The `canvas` tool adds or replaces a section by id: `markdown`
  (GFM, with ```` ```mermaid ```` fences), `html` (a page in a frame that fits
  its height), `html-plan` (a packed `/html-plan` file), `image`, `mermaid`,
  `chart`, `terminal`, `stats`, `table`, `compare`, `steps`, `pipeline`, `kanban`, `json`,
  `timeline`, `diff`, `code`, `tree`, `options`, `tracker`, `pdf` and `video`.
  The tool's guidelines tell the agent to pick the lightest kind that fits:
  markdown for short tables, table for data, stats for headline numbers,
  chart for numbers over time, mermaid for flows, html only for
  something to interact with. `html` sections get the **design kit**
  (`canvas/kit.css`, put in by the daemon): the page's colours as CSS
  variables in light and dark, styled buttons, inputs, sliders and tables,
  and `k-` classes for rows, grids, cards, stats, fields, tags and bars, so an
  agent-made calculator matches the page with almost no CSS. A page opts out
  with `<meta name="canvas-kit" content="off">`. A `chart` is a small JSON
  spec (`bar` grouped, stacked or horizontal, `line`, `area`, `scatter`,
  `pie`, `donut`; labels, series, axis label, unit and prefix), checked by
  the tool and drawn by the page as SVG in the page's colours, with legends
  and hover values. A `terminal` is command output (raw, or JSON with the
  command, exit code, duration and cwd): ANSI colours (16, 256 and true
  colour) mapped to theme-aware variables, `\r` redraws applied, error,
  warning and pass lines tinted when the output has no colour of its own, the
  middle of long output folded, and a filter box that marks matches. `stats`
  is a row of number cards with an optional change (green or red by which
  way is good) and a sparkline. A `table` is JSON rows (arrays or objects) or
  a `.csv`/`.tsv` path: click a header to sort (numbers high-first, empties
  last, a third click turns it off), type to filter, sticky headers, numbers
  right-aligned, and typed cells (`bar`, `spark`, `tag` coloured by word,
  `link`, `code`); types are inferred when left out, and 500 rows are drawn
  at a time. `compare` takes two image `paths` (copied in and removed with
  the section) and shows them with a draggable before/after slider (arrow
  keys too), side by side, or as an onion skin with an opacity slider.
  `steps` is a checklist (done, active, todo, failed, skipped, blocked, each
  with an optional note and detail) under a progress bar that leaves skipped
  steps out; the agent replaces the same id as work moves. `pipeline` is a live
  metro map of a multi-stage, multi-agent workflow: stages left to right, each
  one node (a bar at the ends, a pill between), a row of steps, or parallel
  lanes (lanes in a row with the same label share a box, like a package of
  work), with an optional `loop` arc such as "revise". Steps are todo, active,
  done, back (sent back), ask (waits for you), failed or skipped, with an
  optional note and badge ("9/10"); lines turn blue where work has reached,
  and active and ask nodes pulse (ask yellow, legend entry only when used).
  A numbered chip per stage runs along the bottom and highlights its stage.
  A map too wide for its card (past 15% smaller) scrolls sideways; step
  labels take up to two lines.
  Under 560px of the card's own width the map is replaced by the route: stages
  top to bottom on one line, each with a round mark and its note, and its
  lanes as cards (name, where it stands, a bar with a piece per step). A tap
  opens a card's steps in place and keeps them open across updates; a stage's
  loop reads "Repeats: revise, 2 rounds left". The switch follows the card's
  width through a ResizeObserver, in the canvas page and in chat bubbles.
  While the newest pipeline still runs, the side panel carries a compact copy:
  the current step ("Build › Package 2 › critic: sent back") and the chips,
  which jump to the section. Its × hides that pipeline from the panel (per
  browser, kept across reloads) until the agent updates it again, and one
  nobody updated for 30 minutes leaves by itself. A `kanban` is a board of work items by state:
  up to 8 columns left to right, each with a tone, an optional WIP `limit`
  (the count reads `3/2` in amber past it) and `more` ("+6 more" for cards
  left out); a card has a title and an optional `#id`, note, tag, owner,
  tone (a stripe down its left edge) and `href` (http or https; the title
  becomes the link). Titles and notes take `` `code` ``, **bold** and
  `[links](https://...)`, built as DOM so nothing becomes markup; long titles
  clamp at four lines. `progress: true` adds a bar of counts per column
  ("2 open · 1 claimed · 10 done"), and a `compact` column has one-line,
  dim cards and folds when nothing else is on the board (a click opens it,
  remembered for the tab). Empty columns shrink to a thin strip with the
  label running down. In a narrow card (the side panel, a
  phone) the columns stack, by a container query, so one board fits both.
  An owner like `pi-a1b2` (the todo tool's name for a session) shows that
  session's name and state dot (working, your turn, or a hollow ring once
  it has ended) and links to its canvas, or reads "this session"; the dots
  follow the session list as states change. Cards that are **new or moved**
  since this browser last saw the board get a `new` or `→ Done` badge,
  kept for 15 minutes after they were first seen (a board that changed in a
  background tab keeps its marks until you look). A click on a card (or
  Enter on a focused one) opens its **details** over the page: the full
  title and note, tag, owner and link, and a prompt to paste into pi with
  a Copy prompt button (and Send to pi, see Talk-back); ← / → step through the board's cards. On the Tasks
  board the prompt is the todo's next move for its column ("Claim todo #5
  (...) and start on it.", "Help unblock todo #6 (...): it's blocked on
  ..."); on any other board it hands over the card with the board and
  column. The daemon never writes to the project, so the page can't move
  cards; the prompt is how a card becomes work. `json` shows any
  JSON (body or a `.json` path, stored as written) as a tree built as nodes
  open: two levels open to start, a filter that keeps and opens the paths to
  matching keys and values, Expand all and Collapse, 200 children at a time,
  and a click on a key copies its jq-style path (`.shop["created-at"]`). It
  is stored as `.jsonv`, since a section called `meta` or `sections` would
  otherwise overwrite the page's own files. A `timeline` lists events down a
  line with a coloured dot per tone and an optional tag; when every event
  has a real time they are sorted, grouped under day headings and marked with
  the gap since the one before (`+1h 32m`), and text times (`T+5m`) are
  shown as written in the given order. A `diff`
  takes a unified patch in `body` or `path`, or `ref` (default `HEAD`; a
  commit, a `a..b` range, or `staged`), `paths` and `repo`, and the extension
  runs `git diff` itself. Untracked files named in `paths` show as new, and
  secret-looking files are left out and named in the result. The page shows
  a file list with +/− counts, then one collapsible block per file:
  unified or split (the toggle is remembered per browser), coloured by
  extension, with the changed words marked in paired −/+ lines, and Expand
  opens it in the modal. A `code` section shows lines of a source file: the
  tool reads `path` when posted (the copy stays put when the file changes;
  secret-looking files are refused) and the body picks `lines` (`"40-80"`, at
  most 2,000), `highlight` ranges (a tinted band) and `notes`, each a callout
  under the last line of its range with a tone stripe that runs down those
  lines, and text that takes `` `code` ``, **bold** and links. Line numbers,
  the path and "lines 40–80 of 312" head it; highlight.js colours the whole
  range at once and the result is split back into rows, so a comment that
  spans lines stays coloured. Its copy button copies the code itself (⇧ for a
  ``` block). A `tree` is a file tree from flat paths
  (`{"src/a.ts": "added"}`, a note, or `{tag, note}`; a trailing `/` names a
  folder): folders first, natural order, a chain of lone folders merged
  (`src/lib/util/`), tags colouring the name (added green, changed amber,
  deleted struck through red, renamed/moved purple), and folders that fold
  (remembered per browser; trees over 150 entries start with only the top
  level open) and show "3 changed · 1 added" while folded. It copies as
  `tree`-command text. `options` puts 2–6 choices side by side as cards
  (A, B, C): a summary, ✓ pros, ✗ cons, a cost, 0–5 score bars per
  criterion, and at most one Recommended card, outlined. With `needs` (one of
  `decision`, `blocked`, `deadline`, `ready`, `asked`, `failed`) it takes 0–3
  choices and is a Needs you card: only `canvas:put` can set `needs` (the tool
  ignores it and `over`), a new card with `needs` sets `over: true` on every
  other `needs` entry in the same write, and removing one emits `quiet:done`
  `{ card }`. Each card's **Pick**
  sends pi a prompt that picks it (its `pick` text, or "Go with option B:
  ..."), or copies it on ⌥-click or once the session has ended; the section copies as markdown.
  On the page a Needs you card looks like variant A (word and colour per kind,
  question, detail, reply buttons with their plain words, "Got it" without
  replies, "Answer in my own words"); once answered or closed it is the
  question with "You answered: …" under it. An ordinary card then has no Pick:
  the chosen option is marked, or the answer's own words stand below. A card archived in the record is one line with
  "Move back". The page's `canvas` tool takes `answered: "his words"` (1–300
  characters) on an `options` card: it settles the answer on Botsun's host
  socket, sets `over: true`, emits `quiet:done`, and says when the inbox has no
  record of it. `decided: true` lists this chat's last 50 decisions as short
  lines, marked notes, not approvals. Posting an `options` card whose question
  is already answered names the answer. At the start of the owner's own run
  (typed, RPC, the web canvas, or an extension right after `quiet:mine`; never
  the scheduler, another agent or an unknown origin), `before_agent_start` adds
  one hidden message listing up to three open questions of the chat (at most
  100 characters each) and how to answer them;
  the system prompt is unchanged. `pdf` and `video` (mp4, m4v, webm,
  mov) copy a file in by `path` (up to 50 and 200 MB) and show it in the
  browser's own PDF viewer or a `<video>` player with controls, opened on
  its first frame. The daemon streams both from disk and answers byte
  ranges (206), which Safari needs to play video. `/html-plan` now puts
  its packed page here instead of opening Safari. The tool's guidelines tell
  the main agent to use it without being asked: a section for tables, diagrams and
  command lists, plans as a `steps` checklist, work run through other agents
  (subagents, agent-link handoffs, pstack) as a `pipeline` kept current as
  each one starts, finishes or sends work back (independent items that move
  at once, like several PRs, as parallel lanes of one stage rather than
  stages in a row), and a file `path` instead of
  an inline body over ~2 KB so the data stays out of its context. The status
  digest names each canvas post by kind and id, and lists the page's
  sections with their kinds so Haiku doesn't restate one in another form.
- **Auto content.** The same Haiku call may add one `auto-*` section per
  turn.
  Haiku's section is skipped when the agent wrote one that turn, and only the
  newest six are kept. After every turn the page also updates a **Files
  changed** table (paths and edit counts from tool calls, with the last change
  as "4m ago" within 18 h; the newest five
  show, the rest behind "Show N more", which stays open across updates) and a
  **Screenshots** gallery of the last 12 images the agent `read`, copied into
  the session folder (the newest four show, the rest behind "Show N more";
  captions use the same relative times). On startup and `/reload` these cards
  and Agents are redrawn at once, so new markup shows without waiting a turn.
  Everything a settle does (`reply.json`, `info.json`, these cards) waits for a
  macrotask after pi reports the run settled, so the extensions whose
  `agent_settled` handlers come after canvas's (botsun-owner's `idle`, say)
  run first, on their own, instead of behind a branch read and a git diff per
  tracked file.
  When the project has a `.pi/TODO.md` (the todo tool's shared checklist)
  with a task in it, a **Tasks** card at the top of the side panel shows it
  as a kanban with a progress bar: Open, Claimed (with the owner, linked to
  its session), Blocked (with the reason) and Done (compact, the newest
  five, folded when nothing is open; dropped ones are only
  counted). It is built on startup and after each turn, and a watch on
  `.pi/` redraws it within a second when another session claims or finishes
  a task. The extension parses the file itself; it doesn't need the todo tool.
  When this session has used agent-link, an **Agents**
  card lists each agent it sent to or heard from, newest exchange first: a
  live dot (working, idle, or a hollow ring once it has exited; the page asks
  the daemon every 4 s while the tab is visible, and `GET /api/peers` reads
  agent-link's registry in `~/.claude/sessions` and returns live names and
  statuses only), ↑ sent / ↓ received counts
  and the last message's first line. Agents that have exited wait behind
  "Show N inactive" (refolded as the dots change; an open row stays). Times
  within the last 18 h read "4m ago" and stay current; older ones show the
  date and time. A click opens the agent full screen: its last 30 messages
  (newest first, each in full) and its folder, with a link to its canvas
  page if it has one; ← / → step through the agents. It's
  rebuilt from the session's own history (sends, asks and their answers,
  replies, and agent-link's headers on incoming messages) after each turn,
  when a message arrives, and on startup, so nothing in agent-link changes.
  A `bash` command still running after 5 s gets a **Running** card (a
  terminal section, `auto-running`): the command, a ticking elapsed time and
  the newest 40 of its last 200 lines, rewritten at most once a second from
  pi's `tool_execution_update` events. When it ends the card becomes **Last
  long command** with the exit code and duration, until the next long command
  replaces it; one cut off by a dying pi is marked interrupted on the next
  start. Commands likely to print secrets (`op read`, `security
  find-generic-password`, `printenv`, `env`, `gh auth token` and the like)
  never stream. Haiku neither trims nor sees the Running card.
  While a background job runs (the `bg.ts` extension: a `bash` call sent to
  the background or adopted after its budget), or a scheduled task is armed,
  the extension keeps a **Background jobs** section (`auto-jobs`, kind
  `jobs`, file `auto-jobs.jobs`) in `sections.json`. It is Botsun's feed
  (`lib/botsun/session_canvas.rb` reads its jobs and `scheduled` tasks for the
  phone's info sheet), so it is written exactly as before, but the canvas page
  no longer draws it: no card, no Contents entry, not in the index's section
  count, no "new" dot, and its 2 s rewrites don't reload the page (the daemon
  leaves it out of `/api/s/<id>` and ignores changes to its body; the page
  also drops it if an embedding host passes it through).
  The body is `{ jobs: [...], scheduled: [...] }`. A job started through
  `bg:start` with a `title` (a subagent's or Cursor run's 3-5 word title, or
  one derived from its prompt by `lib/job-title.ts`) has `title` beside its
  `name`, for the row; a plain `bash` job has none, and `command` is
  unchanged. Each scheduled task has `scope`: `"session"` for this session's
  own timers (session-scheduler's `/once`, `/loop` and tool timers, and a
  durable `/schedule` task whose `createdBySession` is this session's id),
  `"host"` for a durable task that runs on this Mac on its own (one made by
  another session or by the `pi-scheduler` CLI). Every durable task on this
  Mac is listed, whatever its cwd, so "On this Mac" shows memory-review,
  nightly-backup and the like in every session (session-scheduler timers are
  this session's alone). A running durable task has `since`, when the current
  run started (its `runningSince`), so a running clock counts from this run
  and not from `last`, the previous one; it is `null` otherwise. It also has
  `runId` (the run's id, its `runningSince` in ms), from which Botsun builds
  the run's live output log, `scheduler/runs/<id>/<runId>.log`, to tail it:
  no path goes in the feed. A claim whose runner is gone (or that outlived its
  timeout by the scheduler's stale-claim margin) is not a run: the task shows
  its last status, with `since` and `runId` `null`. `status` can be `"stopped"`, a run ended by
  `pi-scheduler stop`. `/fork` (and anything else that starts a new session
  id) leaves a task the parent created behind: in the fork it shows as
  `"host"`, not `"session"`. These fields are additive: an older reader ignores
  them. For example:

  ```json
  {
    "jobs": [
      { "id": "a1b2c3", "name": "sa:worker", "title": "Work log order", "command": "PI_SUBAGENT_CHILD=1 … 'Task: First `cd ~/tmp/wt-feature-x` …'",
        "log": "/tmp/pi-bg-501/a1b2c3.log", "started": "2026-11-22T15:04:05.000Z", "ended": null, "exit": null,
        "signal": null, "stopped": false, "tail": "· turn 3 · read lib/foo.rb", "hidden": false }
    ],
    "scheduled": [
      { "id": "t1", "name": "check CI", "kind": "interval", "every": "every 5m", "next": "2026-11-22T15:10:00.000Z",
        "last": null, "status": "armed", "source": "agent", "scope": "session", "since": null, "runId": null },
      { "id": "d1", "name": "memory-review", "kind": "daily", "every": "daily 09:00", "next": "2026-11-24T09:00:00.000Z",
        "last": "2026-11-22T09:00:00.000Z", "status": "running", "source": "durable", "scope": "host",
        "since": "2026-11-23T09:00:02.000Z", "runId": "1795424402000" }
    ]
  }
  ```

  `PI_CANVAS_SHOW_JOBS=1` in the daemon's environment (it inherits
  `PI_CANVAS_*` from the pi that starts it; restart the daemon) draws it again,
  as below. Drawn, it sits at the top of the side panel, above Tasks. Each job is
  a row: a pulsing dot, its name, a ticking elapsed time and the command.
  A click (or Enter) opens the job full screen: the whole command, when it
  started and ended, its newest 200 log lines (colours dropped, a redrawn
  progress line kept at its last state) and **Copy log path**; ← / → step
  through the jobs. The modal follows the log while the card is rewritten
  (every 2 s while a job runs, only when something changed, with no flash on
  the card), staying at the bottom unless you scrolled up. A finished job stays, with ✓ or ✗ and its exit
  code or signal and duration, for 10 minutes; when no job is left the card
  goes. The extension learns about jobs from `bg.ts`'s `bg:jobs` events and
  asks with `bg:list` on startup, so neither imports the other. A live PR watch has `kind: "watch"`, `host`, `repo` and `pr` in the jobs feed. The page lists it separately without a log or running clock and drops it when watching ends. Commands
  likely to print secrets show no output, as with Running. Haiku neither
  trims nor sees this card.
  While `/watch` runs, in this session or another, a **Watching** card
  (`auto-watch`) sits at the top of every session's side panel, above
  Background jobs: the watcher
  is one per Mac, so it is not a section of one session. The status line
  (how many need you, offers, waits, snoozed, a meeting, when it last read,
  errors), then each "needs you" row: its #, icon, sender, where, the
  scout's why, age, `×3` for a burst, up to three lines of the message
  text (clipped to 280 characters, codes and `work.redact` patterns masked as in the ledger)
  and any offer. Each row copies `/watch do N` and opens the message in
  Slack; below come offers with no row, **Waiting on** (a maybe-answered
  wait copies `/watch waits close Wn`) and the last hour's **Cleared**; a
  click on either heading folds it, remembered per browser (Cleared starts
  folded).
  The watching session's canvas writes the snapshot to
  `~/.pi/canvas/.watch.json` (mode 600, only when it changed; removed when
  the watcher stops or pi exits) and the daemon adds it to every page's
  state while that pi lives; a change refreshes every open page. The card
  flashes only when a new item arrives. Haiku neither trims nor sees it.
  `PI_CANVAS_AUTO=0` turns all of this off.
- **Meeting.** While [meeting-capture](https://github.com/ericboehs/meeting-capture)
  is following a meeting, a **Meeting** card (`auto-meeting`) sits at the top of every
  session's side panel: a green **Live** dot and ticking elapsed time, the title and
  app, people and slide counts, the newest slide's thumbnail (with the
  copilot's summary of it under the thumbnail when there is one: its title in bold,
  then why it matters to you, or what it shows when that is empty, two lines at
  most, and never a flash) and the last four captions or chat lines. When the [meeting copilot](../opt-in/meeting/README.md)
  is running in a pi session, its **alerts** (someone said your name, a new
  action on you) sit at the top of the card in a warn-tinted box, newest first,
  at most three with their time and who, then **Your action items**; the card
  flashes when a new alert arrives (its id changes; other rewrites stay quiet). The card
  stays expanded for 15 minutes after the meeting ends (the alerts and your
  action items, with the recent list below). Its bottom row is **Open the live
  view ↗** (`/meeting`) and **Previous meetings ↗** (`/meetings`). With no
  meeting live or fresh the card becomes **Recent meetings**: the last four
  (title, "Today 14:00 · 32m", ★ N for your action items), each opening
  `/meeting?id=<id>` in a new tab, and **View all ↗**; with no meetings at all
  there is no card. `/meeting` shows the shared screen's
  current slide large, with a thumbnail strip, and the transcript beside it.
  The transcript has speaker colours, people and slide markers (meeting chat is
  kept out of it, in its own Chat box, below), and
  the in-progress lines greyed at the bottom with a cursor. It follows the
  bottom until you scroll up (then **Jump to live**). A thumbnail or a slide
  marker pins that slide and scrolls the transcript to it; `f` follows the
  slide on screen again, ← / → step through slides, `/` filters the transcript and the chat, and a
  click on the slide opens it full size. A `revisit` (the screen went back to
  a frame saved earlier) makes that slide current again, adds a "↺ Back to
  slide N" marker and marks its thumbnail ↺ (with a count past one); it adds
  no thumbnail, and the slide count stays distinct frames. Under the large slide
  a **summary panel** (from the copilot's slide summaries) gives the shown
  slide's title, what it shows, "Why it matters: …" (only when there is a
  reason), its key points and its numbers as small tags; it says "Summarizing…"
  while a live meeting's newest slide has none yet (only when the copilot's notes
  are there). A thumbnail's tooltip and label carry the title, a slide marker in
  the transcript reads "▣ Slide 3 · title", and a past meeting shows its archived
  summaries the same way. A **Notes** panel
  beside the transcript shows the copilot's alerts, your action items,
  decisions, topics, slides (`n. title`, click to show that slide), questions
  (only if there are any) and the suggested reply;
  from 1400 px wide it is a third column (about 340 px) with the **Chat** box on
  top (about 40 % of its height, its own scroll, following the bottom until you
  scroll up; a one-line "No chat yet" while there is none) and Notes below;
  narrower, a **Transcript / Chat / Notes** switch at the top of the column
  swaps them, and the Chat tab shows an unread count for messages that came in
  while it wasn't shown. A chat row is time, speaker (coloured as in the
  transcript) and text, with `http(s)` URLs as links (`target=_blank`,
  `rel="noopener noreferrer"`; every piece is a text node, never markup). The
  `#e<n>` jump also works for a chat entry (it scrolls the Chat box and, on a
  narrow screen, brings up its tab). Transcript and chat
  lines where someone else says your name get a subtle warn highlight. After
  the meeting `/meeting` keeps the last one until the next starts.
  `/meeting?id=<id>` shows any past meeting the same way (header "Ended · Tue
  Oct 28", whole transcript, its slides and archived notes), `#e<n>` scrolls to
  transcript entry n and flashes it, and an unknown id says "Meeting not found"
  with a link back. `/meeting` has an **All meetings** link beside **Canvas**; `/meetings` has **Canvas**.
  **`/meetings`** ([`meetings-page.mjs`](meetings-page.mjs)) is the history: the
  live meeting pinned on top, then meetings newest first grouped by day (Today,
  Yesterday, "Tue Oct 28"), each row with the first slide's thumbnail, title,
  app · start · duration · people · slides, ★ your action items and up to four
  topic tags, linking to `/meeting?id=<id>`; **Load more** pages through
  `/api/meetings?offset=&limit=` (limit ≤ 100, default 50). `/` focuses the search box
  (debounced 200 ms, Esc clears): `/api/meetings/search?q=` needs every
  whitespace-separated term, in one transcript line or in the meeting's title,
  people, notes or slide summaries (title, what, why, points), case-insensitively, and each meeting shows up to three
  matching lines (terms in `<mark>`) that open the meeting at that line. Chat
  messages are searched too: such a line has `type: "chat"` and a small "chat"
  tag before the speaker, and the meeting's `fields` says `chat` (alongside
  `transcript` when a spoken line matched as well). A search
  needs two characters, stops after 30 meetings and skips transcripts over 20 MB
  (parsed lines are kept in a 50 MB LRU, trimmed back to that after every search).
  One search reads at most 25 MB of uncached transcripts, holds at most 75 MB of
  the cache and runs for about 150 ms; past any of those it stops and the page says "Showing results from the newest N meetings".
  A transcript over 20 MB is listed from its first line and last 64 KB (and
  `/meeting?id=` shows only its last 8 MB), and the first listing of a big
  archive parses for about 50 ms per request, newest files first: the list says
  "Still reading older meetings…" and fills in on the next polls.
  The daemon reads meeting-capture's files directly (the contract is
  meeting-capture's `docs/canvas-contract.md`): `state.json` in
  `MEETING_CAPTURE_STATE_DIR` (default `~/.local/state/meeting-capture`),
  `live.json`, the transcript `.jsonl` (tailed by byte offset; a partial line
  waits) and the slides folder's `index.jsonl`
  ([`meeting-feed.mjs`](meeting-feed.mjs)), plus the copilot's notes file,
  `<root>/.meeting-notes.json` (`PI_MEETING_NOTES_FILE`), read when its stat
  changes and used only while its `meeting.started_at` equals the live state's
  and its pid is alive (or it says `ended`); a notes change is a card refresh
  like a new caption. Its `slides` (the copilot's vision summaries: `{ n, title,
  what, why, points, numbers, at }`) are bounded like the rest (at most 120, `n` an
  integer of 1 or more, one per `n`, clipped strings, at most 4 points and 4
  numbers); `/api/meeting` sends them as a `summaries` map by slide number
  instead of inside `notes`, and the card's `slide.summary` carries only the
  current slide's title, what and why; `slidesOn` and `slidesFailed` stay in
  `notes` (the page says "Summarizing…" only while `slidesOn` and the newest slide
  is not in `slidesFailed`). The card's transcript tail polls
  `/api/meeting?tail=1&since=<n>`, which answers only `{id, from, total, entries,
  live}`. It polls with a few `stat`s
  every 250 ms during a meeting and every 2 s otherwise, and sends a
  `meeting` event on each change. `/meeting`
  ([`meeting-page.mjs`](meeting-page.mjs)) then fetches only the entries
  after its cursor from `/api/meeting`. Session pages refresh the card only
  on a new caption, slide or state, at most every 2 s. A live meeting whose
  meeting-capture pid is gone reads as stopped unexpectedly. Nothing is
  copied into `~/.pi/canvas` and no absolute path reaches the page. Slides
  are served from `/meeting/<meeting id>/slide/<n>[.thumb].jpg`, and only
  names `index.jsonl` lists that resolve inside the slides folder. History comes from
  meeting-capture's data folder: `--meeting-data`, else `MEETING_CAPTURE_DATA_DIR`,
  else the folder of the live state's `jsonl` (remembered after `state.json`
  goes away), else `$XDG_DATA_HOME/meeting-capture`, else
  `~/.local/share/meeting-capture`. Each `<YYYYMMDD_HHMMSS>-<app_id>-<slug>.jsonl`
  (+ `.slides/`) is a meeting, listed at most every 10 s and re-parsed only when its
  size or mtime changes; one with no `stopped` line that isn't the live one
  reads as Ended (it crashed), its duration running to the last line. Real data is
  untidy, so the history copes: the app id is the metadata's `app_id`, else its
  `source` without a trailing `-ax`, else the file name's token (`teams`, `zoom`,
  `meet` or `slack`; older names omit it: `YYYYMMDD_HHMMSS-<slug>`); a
  `<base>-merged.jsonl` hides the fragments its `merged_from` lists and takes
  their slides, numbered consecutively in fragment order (only fragments that exist
  in the data folder count, and a slide is served from its fragment's folder, never
  from a path in the file); a title that is empty or starts with "Meeting join" is
  replaced by the file name's slug, humanized ("Platform weekly sync"); files
  under 300 bytes and `*-slack-notifications-*` captures are not meetings. A meeting's
  id is the same for the live view and its history entry (`sha1(app_id|started_at)`,
  first 12 hex characters; the app id as above, and
  `recorded_at`), the daemon loads a past one whole (three kept in memory) and
  finds its slides by id, never by a client path. Notes for past meetings come from
  the copilot's archive, `<root>/meetings/<id>.json` (`PI_MEETING_NOTES_DIR`),
  validated and bounded like the live file; the live meeting keeps the live-file
  rules. The card's recent list rides on the same `meeting` event: a meeting
  starting or ending is a final change, nothing else is.
- **Diffs and lightbox.** Before the agent's first `edit` or `write` to a file,
  the extension copies what the file held (`base-<id>`, never served). After
  each turn, `git diff --no-index` writes `diff-<id>.patch`, the change since
  then, and `cur-<id>.txt` copies the file as it is now (same skips). Only the
  files this turn edited, or whose size or mtime moved since their last diff
  (both recorded in `auto-diffs.json`), are diffed again — at most four git at
  a time, off the event loop — and a patch whose text is unchanged is not
  rewritten, so a settle over hundreds of tracked files is a stats pass. Files
  changed shows +/− counts, and clicking a path opens it in the modal with
  Diff and File tabs; markdown files get Diff, Preview (rendered, frontmatter
  as a code block) and Source. The tab you pick holds as you step through files.
  Clicking a screenshot — or any other photo the page draws, including both
  sides of a compare, a Screenshots thumbnail and an image embedded in markdown
  — opens it large, captioned by its section (a compare's sides "before" and
  "after"). Diffs and photos use one modal: Esc closes it, ↗ (or a ⌘-click)
  opens the raw file, and for photos ←/→ (or h/l, the ‹ › at the edges, or a
  sideways swipe on a phone) step through every photo on the page, in page
  order. An icon or a control's own image is not a photo, and nothing under 48
  px is. **Clippy** (the paperclip on each section, and in the
  modal) puts the file itself on the clipboard via `clippy <file>`, to paste
  into Slack, Mail or Finder: a changed file's real path, a diff as
  `<name>.patch`, else the section's file. It is the daemon's one write
  route (`POST /s/<id>/clip`), refused without the page's header or from
  another origin. Code blocks with a named language
  are syntax-highlighted (highlight.js, loaded on first use; no guessing, up to
  16 KB a block, output cut down to `<span class>`). No diff is kept for binary files,
  files over 1 MB, or secret-looking names (`.env`, `*.pem`, `~/.ssh/…`,
  `*token*`); their row says why. Changes made through `bash` aren't tracked.
- **Layout.** Status stays on top. Sections follow, newest change first.
  **Pinned** sections sit right under Status, in the order they were pinned: the pin in a card's header,
  `p` on the current section, or Pin in Cmd-K. Pins are per browser and per
  session (localStorage, dropped after 60 days unused, shared by the page's
  tabs), a pinned Tasks or Files changed card leaves the side panel for the
  top of the page, and Contents lists pins first with a pin glyph.
  The side panel (Contents and the automatic cards) can be **reordered**: drag
  a card by its header (a line shows where it lands), or `K` / `J` (Shift-k,
  Shift-j) on the current side card, or Move up / down in Cmd-K. The order is
  one for every session, per browser (localStorage, shared across tabs); a card
  added later slots in at its default place, and Cmd-K's **Reset side panel
  order** puts Contents back on top.
  A section's header is the title and its pin (filled when pinned, shown on
  hover otherwise), then the age and three quiet icons: copy source, Clippy
  and open in a new tab. ⌥-click on any copy button (the source, a code
  block, a prompt) copies the text as a markdown blockquote, `> `
  on every line. ⇧-click copies it as plain text for a chat composer or
  anywhere markdown doesn't render (`**b**`, `*i*`, `_i_`, `~~s~~` lose their
  marks, a heading becomes its text, `-` items → `•`, `[t](u)` → `t (u)`, a
  table → an aligned code block; `` `code` `` spans keep their backticks and
  quotes stay), and a code block or command output in a ``` block; ⇧⌥-click
  does the same, quoted. Drafts (a Slack post, an email, a PR comment) are written
  as blockquotes, not code fences, so they wrap and read in full colour; the
  tool's guidance says so. Each top-level quote has its own copy icon (on
  hover): it copies the quote's markdown without the `>` markers (a nested
  quote keeps its own), so the header copies the whole section and the quote
  just the draft. The age has a tooltip, on hover or for 5 s after a
  tap (touch has no hover): the kind, "kept up to date by the canvas" for the
  extension's own sections (Tasks, Agents, Files changed, Screenshots), the
  exact time, and the last-turn note. Status's age tells which model wrote
  it.
  Click a card's header to collapse it.
  Each browser remembers that choice per session, and Collapse all / Expand all
  sit in the page header. A section nobody has opened or collapsed starts
  collapsed once its last change is over an hour old. A collapsed section isn't
  rendered until it's opened, and it shows a dot when it changes while
  collapsed. On a window 1200px or wider, a sticky sidebar holds Contents (every
  section with its age; a click opens and scrolls to it; past six, older
  collapsed sections wait behind "Show N older"), Agents, Files changed and
  Screenshots. A `tracker` section sits just above Contents: one card, a number,
  a title, a state, a note and a link. Common states get a color: blue for
  open or in progress, amber for review, red for blocked or failed, green for
  done or merged, teal for approved, violet for draft; others are dim. The
  section title names the tracker.
  Canvas does not know which tracker it is. Narrower, those widgets sit among
  the sections in time order.
- **Last turn.** Sections and side cards written since the current
  (or last) turn began get an accent bar down the left edge, and the age's
  tooltip says when that turn ran ("Changed in the last turn (7:10–7:24
  PM)"). Contents bolds those entries and adds an **All N | Last
  turn M** toggle that lists only them. canvas.ts writes `turn.json`
  (`started`, then `ended`) at agent_start and agent_settled, so the marks
  survive a refresh and agree across tabs, and clear when the next turn starts.
  Auto cards count only when their content changed. Colours come from
  `--accent` and `--tint`, so they follow the theme.
- **Follow tmux.** A per-tab mode (the **Follow tmux** button in the header,
  shown once a live session runs in tmux, or Cmd-K) that keeps the page and
  tmux on the same pi session. Move to a pi pane in tmux and the tab opens
  its page. Open a session in the tab (Cmd-K, a waiting chip) and tmux
  switches to its pane, across tmux sessions if needed, on the client you
  used last. Panes that aren't running pi leave the page alone, and a reload
  doesn't move tmux. How it works:
  - canvas.ts records `$TMUX_PANE` and the server socket in `meta.json`. The
    page only gets a `tmux: true` flag.
  - Hooks in `.tmux.conf` (`session-window-changed`, `client-session-changed`,
    `after-select-pane`) run `~/.tmux/canvas-follow.sh`. It posts the pane
    to the daemon's `/follow`, which sends a `follow` event to open pages.
  - A follow-mode page posts `/s/<id>/focus`. The daemon then runs `tmux
    switch-client`, `select-window` and `select-pane`, and does nothing if
    that pane is already current.
  - Both POSTs need an `X-Canvas: 1` header and a matching Origin (curl
    sends none), like `/clip` (see **Access** below). The hook's POST:

    ```sh
    curl -s -m 1 -o /dev/null -X POST -H 'X-Canvas: 1' ...
    ```
  - The mode is saved in `sessionStorage`, so each tab chooses for itself.
    `PI_CANVAS_TMUX=0` turns it off everywhere: the daemon refuses both
    routes and pi stops recording panes.
- **Waiting on you.** The header row has a chip for each other
  live session that is blocked, done or failed and changed since you last had
  its page in view. Most urgent comes first, and a click opens it. The chips
  share the title's line and never wrap, so they can't push the page around;
  ones that don't fit fold into "+N", which opens Cmd-K. "Seen" times
  are kept in `localStorage` (`canvas:seen`), so every canvas tab agrees. On
  the first run every session counts as seen.
- **Cmd-K** (or Ctrl-K, or the ⌘K button) opens a picker matched on titles.
  It lists waiting sessions first, then the other live ones, then recent ones,
  followed by actions: fold or open all, copy the page link, the sessions
  index, Change theme… and Keyboard shortcuts. ↵ opens in the same tab and
  ⌘↵ in a new one; Ctrl-j / Ctrl-k move as well as the arrows. A session page
  uses only the global event stream, so a tab holds one of the browser's six
  connections per host.
- **Vim keys.** `j` / `k` move a highlighted current section and focus it, so
  Tab carries on from its first control (`esc` clears it; once it scrolls
  away, the section at the top of the window stands in). `l` moves right to
  the side panel and `h` back left, and `j` / `k` stay in the column you're in. `l`
  lands on the current section's entry in Contents; there `j` / `k` step
  through the entries (then on to Agents, Files changed and Screenshots), and Enter or
  `h` opens the highlighted section and moves the ring to it.
  `gg` / `G` top and bottom, `gr` the agent's last response (Status opens and
  scrolls to it), `d` / `u` or Ctrl-d / Ctrl-u half a page, `n` /
  `N` the next or previous section with the changed-while-folded dot or the
  last-turn mark. Enter, `o`
  or `za` folds or opens the current section, `zo` / `zc` open or fold it, `zR` /
  `zM` open or fold every section. `yy` copies the section's file through
  Clippy and `yc` its source as markdown (`yp` as plain text, like ⇧-click; the page link is in Cmd-K), `p` pins or
  unpins it. `?` lists them all; the
  list and the handler share one table (`VIM_KEYS` in `canvas/nav.mjs`).
- **Themes.** All of Omarchy's first-party themes are bundled
  (`canvas/themes.json`, MIT; `node canvas/build-themes.mjs [sha]` rebuilds
  it). You pick one for when macOS is dark and one for light, or keep the
  Canvas default, and every canvas page uses the pair. The picker previews
  each theme as you move through it. `canvas/theme.mjs` maps a palette onto
  the page's variables using the mixes from Omarchy's `pi.json` template, and
  the terminal colours follow its alacritty template. Mermaid, charts and the
  terminal follow the theme, and `html` frames get it by `postMessage`.
  `theme-boot.js` applies the cached palette before the first paint.
- **Omarchy (system).** On an Omarchy machine the theme picker also offers
  Omarchy (system): the canvas then uses whatever theme Omarchy has applied,
  custom and installed themes included, and changes with it live. The daemon
  reads `~/.local/state/omarchy/current/theme/colors.toml` (same format as
  the bundle; `PI_CANVAS_OMARCHY` points elsewhere), watches `current/` (its
  theme folder is replaced on each switch), and sends open pages a
  `system-theme` event. No Omarchy hook is needed, and picking any named theme
  stops following. It reads the machine pi runs on, so a canvas on a laptop
  can't follow a separate Omarchy box. `PI_CANVAS_THEME=system` makes Omarchy
  (system) the default for any browser that hasn't picked a theme yet, so a
  new profile or a dotfiles setup follows it without the picker. A theme
  picked on the page still wins. The daemon reads it when it starts; a pi
  with a different value restarts the daemon on its next canvas write.
- **Opening it.** Safari never opens by itself. `/canvas` opens this session's
  page on display 1, left half, or focuses the tab if it is already open.
  If a Safari web app named **Canvas.app** exists (`~/Applications/Canvas.app`,
  then `/Applications/Canvas.app`), `/canvas` opens the page there with
  `open -a` instead. `PI_CANVAS_APP` sets
  the app path(s) to try (`:`-separated); set but empty skips the web app.
  `/canvas url` prints the address, `/canvas status` forces a status run, and
  `/canvas off` / `on` pauses status runs for this process.

Files live in `~/.pi/canvas/<session-id>/` (`meta.json`, `status.json`,
`sections.json`, section bodies). A session gets a folder only
on its first status or section. The daemon deletes folders idle for 30 days
whose pi process is gone (`PI_CANVAS_RETAIN_DAYS`).

**A Slack thread card.** A `slack-thread` widget takes `workspace`, `channel`
(the id or the name), an optional `channelName`, and `messages` in thread order,
parent first, each in full (`text`, a `name`, an optional `ts`, an `at`, and
`reactions`). The header, the composer's placeholder and the broadcast
checkbox show the channel's name: `channelName` when it is given, else
`channel` when that is already a name, else the id looked up in slk's
`~/.cache/slk/channels-<workspace>.json` (a `name: id` map, so it is
inverted; a workspace must be a plain `[a-z0-9_-]` name, and an unreadable,
symlinked or over-2 MB cache file is ignored), and a `D...` id with no name
reads "Direct message". `channel` itself stays the id, so the reply's
`reply.direct.channel` is the one slk understands. A card that carries a
`reply.direct` also has to name its `workspace`, and the reply's `workspace`
must be that same one: a channel name like `general` exists in every workspace,
so neither side alone is enough to say where the message goes.

`slk`'s users cache is `~/.cache/slk/users-<workspace>.json` (a `U...` id to
display name map). A message with only a `name` is looked up there once per
widget, not once per message.

`at` may be ISO 8601 (a time with no zone is local), a Slack ts
(`1796655182.924959`) or a date alone (`2026-12-07`, read as local midnight);
a message's own `ts` is used when it has one. A time it can read shows in the
viewer's own clock as `8:53 AM` today, `Mon 8:53 AM` within the last six days
and `Dec 7, 8:53 AM` otherwise, in a `<time>` whose title is the full local
stamp; anything else, `Dec 7` and `12` included, stays as written.

`text` is Slack's own mrkdwn, not markdown: `*bold*`, `_italic_`, `~strike~`,
`` `code` ``, fenced blocks (code may follow the opening backticks on the same
line, a one-line fence closes itself, a line ending in three backticks closes
the block, and an unclosed fence stays plain text), `> ` and `&gt; ` quote
lines, `<https://url|label>` and `<https://url>` links (http, https or mailto
only), `<@U...|name>` mentions (a bare `<@U...>` takes its name from the spec's
optional `users` map, ids checked by regex and names one line of at most 80),
`<#C...|name>` channel references, `<!here>`, `<!channel>`, `<!everyone>` and
`<!subteam^S...|@group>` (an unknown `<!...|label>` shows its label, an
unlabelled subteam reads `@group`), with `&amp;`, `&lt;` and `&gt;` decoded
once and markdown `**bold**` from an agent still bold. A mark opens and closes
only at a word boundary, so `snake_case_name`, `2*3*4` and a bare URL keep
their own characters. It is built as DOM nodes, never `innerHTML`, so a
`<javascript:...|x>` entity is text and an `<img onerror=...>` stays the
characters it is.

`reactions` takes either shape: `[{e, n, on}]`, or Slack's own
`[{name: "+1", count: 2}]`. The common Slack names (`+1`, `thumbsup`, `-1`,
`white_check_mark`, `heavy_check_mark`, `heart`, `eyes`, `tada`, `joy`, `pray`,
`raised_hands`, `fire`, `100`, `rocket`, `smile`, `laughing`) become their
emoji, a `::skin-tone-N` suffix merges into its base name with the counts
summed, and a name with no emoji shows as `:name:`. A count is tappable, and
the small smiley-plus beside it sends the check reaction.

One message has no reply divider or count. For a top-level channel message,
pass it alone and set both `threadTs` and `reply.direct.thread` to its `ts`.
A direct reply without a thread posts at top level. Without a direct reply,
`threadTs` names the thread; a lone channel post can start one at its own `ts`.
Multiple posts without a thread stay separate. The "Also send to" checkbox
appears only for a channel thread, never a DM or group DM. `broadcastDefault`
counts only while the box is shown.

**A Teams card.** A `teams-thread` widget is a channel post (`team`, `channel`,
`subject`, all required) or a chat: `chatType` `group`, `oneOnOne` or `meeting`,
with `channel` holding the chat's name (the other person's for a 1:1), an
optional `subject` and an optional `chat` id (`19:...`) that its reply and
follow-up prompts name, so the agent can post to that exact chat. A card with
no `team` must say its `chatType`; it is refused without one. A chat draws its kind in the top
bar, no subject line unless it has one, and a composer that says "Reply in
this chat" (or "Message <name>" for a 1:1).

**Handled items.** A widget's direct action (Archive, Trash, Mark read, a deck
icon) POSTs the section and item id along with the op to `/s/<id>/action`, and
the daemon adds `{ id, op }` to that section's own entry in `sections.json` as
`done` once the op succeeds: newest last, at most 500. The page passes it to the
widget, which leaves a done deck item out (counting only the rest) and draws a
done email card folded, so the item stays handled on every device and after a
reload. The spec is never touched, so re-posting a section id writes a new entry
and starts empty. `{ undone: true, section, itemId }` takes one back out. An item
id outside 1-40 printable ASCII is left out of the request, so nothing is
recorded for it.

**The stack's gestures.** A triage deck's stack handles its top card through
the same direct actions its own buttons send. A mail card swipes right to
`mail.read` (stamped READ) and left to `mail.archive` (stamped ARCHIVE), and a
mail card's three buttons are Mark read, Keep Unread and Archive; any other
source keeps right for Archive and left for Trash. ArrowRight and ArrowLeft are
those same two directions, and a card carrying no such role springs back. A
mail card with no read action shows only Keep Unread and Archive. Keep Unread
is a local skip: nothing is sent, the card leaves the stack, the tally counts it
as kept unread, Undo brings it back, and the message stays unread on the server.
Trash stays an action of the list row and of the opened card.

**A deck's items.** A deck shows its items in the order it was given, never
sorted. Each row is the person (or the source when the item names none), a
`badge` such as Closed, Merged or Draft, the `workspace`, else the `account`,
else the `host` as a small dim chip, the time, the title and the summary with its
source mark. `avatarData` is a small photo data URI for that person; without one
the avatar's tint comes from the person's own name (a stable hash into the
`--c1`-`--c8` palette), so one person keeps one colour in every row and every
source, and the small source icon is what names the source. `at` reads the way a
slack-thread card's does: ISO 8601, a Slack ts or a date alone, in the viewer's
clock as the time today, the weekday inside the week and the month and day after
it (a date alone shows Today, the weekday or the month and day, with no clock
time, and a 13-digit epoch is read as milliseconds), with anything it cannot read
shown as written. `outlook` is Outlook, a
chip and a header badge of its own, while `mail` and `email` are both Mail and
`pr` and `github` are both PR; a chip names a label, never a
source key, so two keys with the same label draw one chip that counts and
filters all of that label's items. A tap (or Enter) on a row or on the stack's
top card opens it in place with its full body, or its summary when it has no
body, and an **Open in Outlook** / **Open in Mail** / **Open in Slack** button
for its `url` in a new tab, named after the link's host (Outlook, GitHub, Slack,
Teams); any other host is **Open link**, since a web page doesn't open in the
item's app; a message with a Message-ID and no
url opens in Mail instead, and an item with neither has no Open button.

**The unread dot.** An email card, and a triage-deck item (whose value the card it
opens carries), takes an optional `unread`. `false` means the message itself is
already read, so no dot and no unread look even while its Mark read button is
there; `true`, or no field at all, keeps the old rule (a dot until Mark read is
tapped on this page).

**Where an action runs.** The daemon runs an allowlisted op with `execFile`,
never a shell, on the machine the daemon lives on: `himalaya` for `mail.*`,
`slk` for `slack.*`, `teems` for `outlook.*`, each found on the daemon's PATH
or named by `CANVAS_HIMALAYA_BIN`, `CANVAS_SLK_BIN`, `CANVAS_TEEMS_BIN`. The
Outlook ops (`outlook.archive`, `outlook.read`, `outlook.trash`, each `{id}`)
need a teems that takes `--no-interactive` and exits 3 for "sign in needed":
an older one refuses the flag and every Outlook op fails with the generic line.
teems' exit 3 shows as "Outlook needs you to sign in again", and its own words
never reach the page.

**Only an action the card stored runs.** A direct action is checked twice: by
the card's own spec when it is written (`normalizeWidget`), and again by the
daemon when the POST arrives. `/s/<id>/action` loads the section's stored spec
(replies require the named section; other ops can fall back to any widget) and runs
the op only when its op and arguments, the typed `text` left out, equal one that
card's `actions[].direct` or `reply.direct` says, or, for a triage deck, the
item the POST's `itemId` names. Anything else is a 403, so page JavaScript or
another local process cannot make the daemon post to a channel, account or
folder the card never showed. A uid move or read may carry the card's own
Message-ID even when the stored direct does not (`messageId` is added by the
page). `mail.body` also runs for the message the card shows (its `account` and
`id`), and `mail.undo` is exempt: its token is minted by the daemon for that
session and is in no spec. A `slack.reply` is only ever stored on a
`slack-thread` card, and only for that card's own channel and workspace; a
triage-deck item has no channel, so a `reply.direct` with `slack.reply` is
dropped and its `sendPrompt` stays. A card with no `workspace` cannot send a
Slack reply either: a channel name like `general` exists in every workspace, so
both names must be there to compare. If the card has `threadTs`, its
`reply.direct.thread` must be identical. The composer shows the direct workspace,
channel name or raw ID, and whether the reply goes to a thread or the channel.

**Direct replies.** Sending an unchanged draft takes two taps at least 600 ms
apart and less than five seconds apart. Edited replies take one. Replies reject
`<#`, `<!`, NUL and a leading `-`. Slack Broadcast still asks pi instead.
The composer sends `composer: true` and a random `sendId` with its section.
Retries of the same text reuse the id. The daemon keeps the result under
`<session>/sent/<sendId>` for ten minutes, even across restarts. A definite
pre-send failure frees the id. A failed send or a send still pending after a
minute may have been sent; check before retrying.

**A move or a read names the message it means.** `mail.archive`, `mail.trash`
and `mail.read` take an optional `messageId`: the card's own Message-ID, which
the daemon compares with the one the INBOX uid answers with today. A mismatch
is a 409 ("the message changed"), and so is a hint it cannot read ("the message
could not be read"); neither runs the move or the flag. If the message has
vanished, a move, read or reply returns 404 with kind `gone` ("This message
is no longer in this folder. It may have been moved or deleted elsewhere.").
`mail.reply` requires `messageId` and refuses a template whose In-Reply-To
is another message. Set `reply.to`
(next to `reply.direct`) to one bare email address. It defaults to `from.addr`
on email cards; deck items must supply it explicitly. Without a valid
`reply.to` or `from.addr`, the daemon refuses the reply before calling himalaya
(409, kind `blocked`): "This card has no valid reply address, so it can't
send a reply." The composer shows this
address, never a draft's To field. It must match the original message's From
or Reply-To (case-insensitive). The daemon refuses the send if it cannot
verify every To, Cc and Bcc against that address, including when the message
has a different Reply-To. The email card
or deck item supplies `account`, `id` and `messageId`; a `reply.direct` that
names different values is rejected. A card whose
`folder` is set and is not INBOX keeps its prompt button instead: those ops act
on INBOX by uid, so the direct control is dropped rather than acting on a
stranger with the same uid.

**Which folder a move goes to.** Archive is `Archive` on most accounts, but a
Gmail account has no such folder: its is `[Gmail]/All Mail` (Trash is
`[Gmail]/Trash`; `[Google Mail]/...` on older ones). So `mail.archive` and
`mail.trash` ask the account once, `himalaya folder list -a <acct> -o json`,
and take the first of `Archive` / `[Gmail]/All Mail` / `[Google Mail]/All Mail`
(`Trash` / `[Gmail]/Trash` / `[Google Mail]/Trash`) it actually has; with no
folder list they keep the plain name. The answer is cached per account for ten
minutes, and the folder a move landed in is what Undo comes back from: an
ordinary folder is moved back to INBOX, while a Gmail All Mail folder is
*copied* back to INBOX instead (a move out of All Mail can trash the message),
which adds the inbox label and leaves All Mail alone. Two environment
variables name the folder outright, as JSON maps of account to folder
(`{"acme":"[Gmail]/All Mail"}`): `PI_CANVAS_MAIL_ARCHIVE_FOLDER` and
`PI_CANVAS_MAIL_TRASH_FOLDER`.

**Reading a message.** `mail.body {account,id,folder?}` is the one read-only op:
it runs `himalaya message read --preview --no-headers -a <acct> [-f <folder>] <id>`
(`--preview` so the message stays unread; `--no-headers` because the card
already shows them) and answers `{ok, body, truncated?}` with the text capped at
64 KB. `folder` defaults to INBOX, and the only other name it accepts is the
folder `mail.archive` would resolve to on that account: a card cannot use it to
page through Sent or Drafts, and a name with a `..` in it is refused. The answer
is plain text as himalaya printed it, never parsed for parts, so a message that
happens to be JSON is drawn as a message. It records no done item, queues no
note and mints no Undo: reading a message is not handling it. An email card,
and a triage-deck item from a mail source, that names its `account` and envelope
`id` asks for it on first expand, shows "Loading the message..." until it
answers, then draws the message under the summary clipped to a few lines with a
fade and a **Show full message** button; a failure is one quiet "Couldn't load
the message", and a tap on it or an unfold asks the daemon again instead of
keeping the failure for the life of the page. An email card that is drawn unfolded asks at mount, two at a time
with the rest queued, and a deck item's peek asks for the text only (`html:
false`), with the html asked for once the card is opened; the answer is
cached per account, folder and id for the life of the page, so a redraw costs
nothing. A spec that already carries `body` or `bodyHtml` is drawn as it is,
with no fetch and no upload of the message through the daemon.

**A message's own HTML.** The read also asks for the message's html, and answers
`{ok, body, truncated?, bodyHtml?, htmlTruncated?}`. A plain+html message
(multipart/alternative: most newsletters and notifications) prints only its
plain part, with no marker for the html in it, so there is nothing in the
text to tell on: the export runs whenever the card did not ask for text alone,
and a missing or empty `index.html` leaves the text as the whole answer. The export is the one thing
that touches the seen flag, so it is done carefully: the read first asks
himalaya for the message's own row (`envelope list --page-size 200 -o json`),
which carries both its flags and its `has_attachment` whether it is read or not;
a message it cannot place on a full page, or a list that fails, is **unknown**,
and an unknown state means no export and the text alone. A message whose row says
`has_attachment` is not exported either, read or unread: `message export` writes
every attachment into the folder under the sender's own file name. Otherwise
the message goes to `message export -d <root>/tmp/mailbody-*` (mode 0700), and
`index.html` is read as a plain file only (`O_NOFOLLOW`, a symlink is refused)
and whole: over 512 KB the html is dropped and `htmlTruncated` says so, never
cut mid-tag. In a `finally` (after a failed or timed-out export too) the temp
folder is removed first, in a `try` of its own, and only then is an unread
message put back with `flag remove ... seen`: two attempts, 5 seconds each, so
a stuck restore cannot hold the page past its own timeout. A failed export is
not a failed read: the text that was
already read is the answer, and the error stays in the log. A restore that
still fails is a 502 with `kind: "seen"` and "the message may now show as
read", which the card shows beside the message; the tool's own words stay in
the log, which never carries a body, a url, a subject or an address. Every call
the read makes shares one 14-second budget, so the page's own wait is never
reached: when it runs out, the export is skipped and the text is the answer,
but a restore for an export that did run still runs. `mail.body`,
`mail.read`, `mail.archive` and `mail.trash` take turns per account and uid,
so a Read tapped mid-export cannot be undone by the restore. `mail.body` also
accepts an optional `messageId`, checked before the export the same way a move
checks it (and before `html: false` returns, so a text-only peek is checked
too), and `html: false`, which asks for the text and no export at all.

A daemon that dies between the export and the restore leaves that one message
read, with nothing to retry it on the next start; the folder it wrote is still
under `<root>/tmp` and the nightly prune removes it after ten minutes. Both
`<root>/tmp` and the `mailbody-*` folder inside it must be real directories:
the read refuses a `tmp` that is a symlink, and the prune reads each with
`lstat`, so a link is neither written through, chmodded nor removed, and
the ages it judges are the link's own, never a target's.

The daemon signs `bodyHtml` with the asking page's own session id
(`signBodyHtml`) before it answers, so a remote `<img>` becomes a proxied
`/s/<id>/img/<sig>/<b64>` url and 1x1 tracking pixels are dropped (a `width` or
`height` attribute, or an inline `style`, that says 0 or 1 px). Signing makes
the html longer, and the page takes at most 512 KB of it: an answer that grows
past that is left out whole and carries `htmlTruncated`, so the page never
has to drop it in silence. A proxied
image that is not a pixel still tells the sender the message was opened: the
proxy hides the reader's address, not the fetch. The card
keeps the html beside the text in its page cache and draws it through the same
sanitizer and shadow root as a spec's own `bodyHtml` (one html path, no second
policy): scripts, forms, frames and remote images never survive, and a
**Show text** / **Show HTML** toggle is offered only when the html draws
something and there is text to switch to, falls back to the cleaned text when
there is no html or nothing survives it, and remembers which view was chosen
across a redraw. `teems`
has no read-message command to call (its `mail` subcommands here are archive,
mark-read and delete), so there is no `outlook.body`.

**Cleanup.** [`prune.mjs`](prune.mjs) keeps a long-running session's folder from
piling up thousands of files. The daemon runs it once 10 minutes after it
starts, then daily at 04:00 local (unref'd `setTimeout`s, no launchd job). It
runs async and yields between sessions, so pages and SSE keep being served
while it reads. It can be run by hand:

```sh
node extensions/canvas/prune.mjs --dry-run         # say what would go, change nothing
node extensions/canvas/prune.mjs --days 60         # a longer folder retention
node extensions/canvas/prune.mjs --now 2026-12-01  # judge ages as of another day
```

Ages are `max(mtime, ctime)`: a copying tool can hand a file its source's old
mtime, but ctime is when it was created or renamed into place. A section's age
is the newer of its file's and its `at`, so a section posted today from a file
last edited months ago is not stale.

Per session folder, and only for a folder whose pi is gone (a live one gets
only its tracking pruned, and nothing at all while it is busy):

- **Busy means untouched.** A turn running, or a live session with anything in
  its folder written in the last 10 minutes (the settle work — diffs, copies,
  the tracking JSONs — runs for seconds after `turn.ended`), takes no pruning
  at all.
- **The folder itself** goes when its pi is not running (the daemon's own
  liveness: `meta.json`'s `ended` and pid) and nothing in it has moved in 30
  days (`--days`, else `PI_CANVAS_RETAIN_DAYS`), and its pi session transcript
  in `~/.pi/agent/sessions/**/<stamp>_<id>.jsonl` has not either. A transcript
  that no longer exists counts as stale. The daemon's own 6-hourly
  `prune(ROOT)` uses the same test (`folderDead`), so the two agree: a folder
  `/resume`d back into still says `ended` in its meta, and only the transcript
  keeps it.
- **Sections** the agent made go after 14 days without a change, with their
  `extra` media: from `sections.json` (written to a temp file and renamed, like
  every canvas write) and from disk. `auto-*` sections, `by: "auto"` sections
  and `tracker` sections are never aged out. A live session's sections are
  never touched.
- **Files changed tracking**: an entry in `auto-files.json`, `auto-diffs.json`
  or `auto-copies.json` goes after 7 days untouched (its own `at`, the source's
  `mtimeMs` from its last diff, else its `diff-*`/`cur-*` file's time), with
  its `base-*`, `cur-*` and `diff-*` files. Emptied tracking files are removed;
  when `auto-files.json` ends empty, the Files changed card goes too (only in a
  dead folder: a live one's sections are not ours to rewrite).
- **Orphans**: a file no section, tracking entry or `auto-shots.json` entry
  names, and whose name the canvas writes (a section file, `base-*`, `cur-*`,
  `diff-*`, `shot-*`, or a `*.tmp` over an hour old), is deleted. Anything
  unrecognized, and everything in a folder whose `sections.json` or tracking
  JSON doesn't parse, stays — and so does every file in a folder where a text
  section's body was too big for the scan or could not be read, since that body
  may be what names them. Only bodies that can name media (`.md`, `.html`,
  `.mmd`, `.chart`, `.table`, `.steps`, `.compare`, …) are read; images, patches
  and copies never are.

Each JSON is read again right before it is written, and only this run's removals
are applied to that fresh copy: a section, or a tracked file, that the extension
added while the prune ran survives. One line per session goes to
`~/.pi/canvas/.daemon.log` (`canvas prune: <id>: …`); `--dry-run` writes
nothing, not even the log.

The daemon is spawned detached on `session_start` when none answers
`/health`. Its version is a hash of `daemon.mjs` and `page.mjs` on disk, so
after an edit the next pi to start replaces it. Logs go to
`~/.pi/canvas/.daemon.log`. Browser libraries (marked, DOMPurify, highlight.js, mermaid) are
fetched once from jsdelivr, checked against the sha256 pins in `daemon.mjs`,
and cached in `~/.pi/canvas/.vendor`; mermaid alone is 5.5 MB, too heavy to
commit here.

Loopback only. The daemon answers only 127.0.0.1 with a loopback `Host`
header, which stops DNS rebinding. It serves reads plus a few writes, each
needing the page's own header and origin: Clippy's `POST /s/<id>/clip`,
which only copies that session's files, tmux follow's `/follow` and
`/focus`, and talk-back's `/s/<id>/send`, which only queues a message for a
running session. Anything local that can reach the port can type into your
pi, so the same trust as the terminal applies. `html` and `html-plan` sections
run in an opaque-origin frame (no `allow-same-origin`): they can't touch the
page or call the daemon. Anything served that can run script (html, svg, xml)
also carries a CSP `sandbox`, so it stays opaque-origin even when a section
opens it in a popup. Both have a CSP with `connect-src 'none'`. A small script
the daemon adds to `html` reports its height and stands in an in-memory
`localStorage`. For `html-plan` it stands in a `localStorage` that the page
keeps per section, so a plan's answers survive a reload. The page can hold
anything the session saw; it is not a redaction layer.

**Access.** There is no key: the canvas trusts whatever can reach
127.0.0.1 on this Mac. What protects it:

- The socket listens on 127.0.0.1 only, so other machines can't connect.
- The `Host` header must be `127.0.0.1:<port>` or `localhost:<port>` (else
  421), so a web page can't reach it through a hostname that resolves to
  127.0.0.1 (DNS rebinding).
- No route sends CORS headers, so a web page on another origin can't read
  any answer, and the page shells carry `frame-ancestors 'none'` (section
  files only `'self'`), so another site can't frame them.
- Every POST needs the page's own header (`X-Canvas: 1`, or
  `X-Canvas-Clip: 1` for `/clip`) and, when the request has an Origin, the
  daemon's own. A cross-site form or fetch can't add the header without a
  preflight the daemon never answers.

What that leaves open: any local account, and any local process or
sandboxed app that can open 127.0.0.1, can read every session (`/api/*`,
section files) and post to `/s/<id>/send` to type into pi. That is the same
trust as anyone logged into this Mac. `~/.pi/canvas` and every session
folder are 700 and the daemon runs with umask 077, so the files themselves
stay yours. `/canvas` opens, and `/canvas url` prints, the plain
`/s/<id>` URL. A link from when the canvas had a key (`?k=...`) just
redirects to the same URL without it. `.daemon.json` holds the daemon's
pid, port and version. The daemon also gets a minimal environment (PATH, HOME, TMPDIR,
`PI_CANVAS_*` and the meeting and usage paths it reads), not pi's, and pi only
ever SIGTERMs the daemon pid its root's `.daemon.json` recorded.

**Embedding the page.** Another host (Botsun's iPhone web view) can show the
full session page read-only from its own data, with the same `page.mjs`. The
page reads one config at startup from `<meta name>` tags in its shell (no
inline script, so a `script-src 'self'` CSP holds); the daemon's shell sets
none of them, and the defaults are its own routes:

| Tag | Default | Meaning |
| --- | --- | --- |
| `canvas-session` | the `/s/<id>` path | the session to show |
| `canvas-api` | `''` | prefix for every data route and POST |
| `canvas-assets` | `/assets/` | base for `themes.json` and `vendor/highlight.js`, `vendor/mermaid.js` |
| `canvas-readonly` | off | `1`: no send box, Clippy, follow tmux, review notes or theme picker, and never a POST |
| `canvas-live` | `sse` | `poll:<ms>` (250 at least): re-read the state route on a timer instead of `EventSource` |
| `canvas-host` | `daemon` | `embed`: no session list, waiting chips, peers, meeting card, info panel or Omarchy theme, and none of their routes |

Serve `page.mjs` with `theme.mjs`, `nav.mjs` and `render.mjs` beside it (it
imports them as `./*.mjs`), plus `theme-boot.js`, `render.css` and
`vendor/marked.js`, `vendor/purify.js` in the shell, as the daemon's shell
does. An embedded read-only page asks only for `GET <api>/api/s/<id>` (the
state: `{ meta: { id, name, cwd }, live, activity, status, reply: { text, at,
next }, acks, sections: [{ id, title, kind, file, at }], turn,
watch }`, as `sessionState` in `daemon.mjs` builds it), `GET
<api>/s/<id>/f/<file>?v=<at>` (each section's body, raw; html sections load
there in a sandboxed frame), and `<assets>themes.json` plus the vendor
scripts. In read-only mode, Next steps and card prompts post `{ text }` to
`window.webkit.messageHandlers.canvasSend` when the host provides it. Option
answers add `section` and the displayed `version` for an exact match. The
host signs and sends; the page points to chat for other replies and Got it. Links are
unchanged (the host intercepts navigation), except a section's own
`/s/<id>/f/<file>` links and images (Screenshots, Files changed), which move
under `<api>`, so the host also serves `GET <api>/s/<id>/f/shot-…`, `cur-…`
and `diff-…` files those sections name.

`PI_CANVAS=0` disables everything, `PI_CANVAS_STATUS=0` keeps the tool without
status runs, `PI_CANVAS_TMUX=0` turns off tmux follow mode,
`PI_CANVAS_THEME=system` follows Omarchy until a theme is picked,
`PI_CANVAS_SHOW_JOBS=1` draws the Background jobs card again, and
`PI_CANVAS_MODEL=provider/id` changes the status model.
Subagent children skip the canvas.

```sh
node --test test/canvas.test.mjs test/canvas-nav.test.mjs test/canvas-render.test.mjs test/canvas-security.test.mjs test/canvas-meeting.test.mjs test/canvas-embed.test.mjs test/canvas-settle.test.mjs test/canvas-prune.test.mjs
```
