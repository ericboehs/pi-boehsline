import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import prTracker from '../extensions/pr-tracker/index.ts';
import { visibleWidth } from "@earendil-works/pi-tui";

// Real log files, but controlled child exits and a fake clock: no sleeping,
// background processes, or model calls. bg.test.mjs covers real shell execution.
const dir = mkdtempSync(path.join(tmpdir(), "pi-bg-lifecycle-"));
process.env.PI_BG_DIR = path.join(dir, "logs");
process.env.PI_BG_STATE_DIR = path.join(dir, "state");
process.env.PI_CODING_AGENT_DIR = dir;
process.env.PI_BG_FG_TIMEOUT = "1";
process.env.PI_BG_TAIL_LINES = "15";
after(() => rmSync(dir, { recursive: true, force: true }));

const STATE = process.env.PI_BG_STATE_DIR;
const historyFile = path.join(STATE, "history.jsonl");
const history = () => existsSync(historyFile) ? readFileSync(historyFile, "utf8").trimEnd().split("\n").map(JSON.parse) : [];
/** A cwd the fake spawn fails for, as a missing directory does. */
const MISSING_CWD = path.join(dir, "missing-cwd");
const HOUR = 60 * 60 * 1000;
/** ps lstart of every fake job's wrapper. */
const PS_START = "Fri Nov  6 19:00:00 2026";
/** The fake process table ps and kill(pid, 0) answer from: pid -> { start, args }. */
const procs = new Map();
let nextPid = 40_000;
let sessions = 0;
/** A session id of this test's own, so registries never cross tests. */
const sid = (label) => `${label}-${process.pid}-${++sessions}`;

/** Pids ps fails for (times out, say) while kill(pid, 0) still finds them. */
const psDown = new Set();

function psOut(args) {
  const pid = Number(args[args.indexOf("-p") + 1]);
  const found = !psDown.has(pid) && procs.get(pid);
  return found && `${found.start}     ${found.args}\n`;
}

/** process.kill: signal 0 answers from `procs`; real signals are only recorded. */
function mockKill(t) {
  const killed = [];
  t.mock.method(process, "kill", (pid, signal) => {
    if (signal === 0) {
      if (procs.has(pid)) return true;
      throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
    }
    killed.push([pid, signal]);
    return true;
  });
  return killed;
}

/** What the wrapper leaves when a job ends. */
function writeExit(logPath, code) {
  writeFileSync(`${logPath}.exit`, `${code}\n`, { mode: 0o600 });
}

function writeRegistry(sessionId, jobs, mode = 0o600) {
  mkdirSync(STATE, { recursive: true, mode: 0o700 });
  const file = path.join(STATE, `${sessionId}.json`);
  writeFileSync(file, JSON.stringify({ v: 1, sessionId, savedAt: Date.now(), jobs }), { mode });
  chmodSync(file, mode);
  return file;
}

/** A registry entry for a fake live wrapper (its pid is in `procs`). */
function liveEntry(overrides = {}) {
  const id = Math.floor(Math.random() * 0xffffff).toString(16).padStart(6, "0");
  const logPath = path.join(process.env.PI_BG_DIR, `${id}.log`);
  const pid = nextPid++;
  procs.set(pid, { start: PS_START, args: `/bin/sh -c wrapper ${logPath}.exit /bin/bash -c npm test` });
  mkdirSync(process.env.PI_BG_DIR, { recursive: true });
  writeFileSync(logPath, "");
  return { id, name: "test", command: "npm test", cwd: dir, logPath, pid, pidStart: PS_START, startedAt: Date.now() - 60_000, killedByUser: false, seenAt: Date.now(), ...overrides };
}

/** A new pi process: nothing of the previous one's globalThis survives, nor are its children ours. */
function newProcess() {
  delete globalThis[Symbol.for("pi-boehsline.bg.handoff")];
  delete globalThis[Symbol.for("pi-boehsline.bg.live")];
  delete globalThis[Symbol.for("pi-boehsline.bg.children")];
}

/**
 * Let async fs and ps callbacks (the delayed registry prune) run, until `done()`
 * or 5 s of real time: a count of ticks ran out on a loaded CI runner before the
 * thread pool got to the prune. performance.now, since Date is mocked.
 */
async function until(done) {
  for (const end = performance.now() + 5_000; !done() && performance.now() < end; ) await settle();
}

/**
 * Sets a file's mtime to the mocked clock, rounded up to a whole second: a
 * fractional Date.now() / 1000 can come back a hair early from stat (60s read
 * as 59.999s, reported "59s"), and a whole second is stored exactly.
 */
function touchNow(file) {
  const at = Math.ceil(Date.now() / 1000);
  utimesSync(file, at, at);
}

async function mount(t, { mode = "tui", wake = "followUp", session } = {}) {
  if (!process.kill.mock) mockKill(t);
  // Each wake policy is read at module load; query imports isolate the constants.
  process.env.PI_BG_WAKE = wake;
  const { default: backgroundTasks } = await import(`../extensions/bg/index.ts?wake=${wake}`);
  // A real epoch, so registry ages compare with real file mtimes.
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: Date.now() });

  const children = [];
  const spawn = t.mock.method(childProcess, "spawn", (_shell, args, options) => {
    const child = new EventEmitter();
    child.pid = nextPid++;
    child.unref = t.mock.fn();
    const id = options.env.PI_BG_JOB_ID;
    const task = {
      child,
      id,
      args,
      logPath: path.join(process.env.PI_BG_DIR, `${id}.log`),
      ended: false,
      exit(code = 0, signal = null) {
        task.ended = true;
        procs.delete(child.pid);
        child.emit("exit", code, signal);
      },
    };
    procs.set(child.pid, { start: PS_START, args: `/bin/sh ${args.join(" ")}` });
    children.push(task);
    // A missing cwd fails as the real spawn does: an error event, never "spawn".
    if (options.cwd === MISSING_CWD) queueMicrotask(() => child.emit("error", Object.assign(new Error("spawn /bin/sh ENOENT"), { code: "ENOENT" })));
    else queueMicrotask(() => child.emit("spawn"));
    return child;
  });
  // hold(): async ps answers wait until release(), as a slow ps would.
  const held = [];
  const ps = {
    calls: 0,
    holding: false,
    hold: () => (ps.holding = true),
    release: () => {
      ps.holding = false;
      for (const answer of held.splice(0)) answer();
    },
  };
  t.mock.method(childProcess, "execFile", (_file, args, _options, callback) => {
    ps.calls++;
    const out = psOut(args);
    const answer = () => (out ? callback(null, out, "") : callback(Object.assign(new Error("ps: exit 1"), { code: 1 }), "", ""));
    if (ps.holding) held.push(answer);
    else queueMicrotask(answer);
    return new EventEmitter();
  });
  t.mock.method(childProcess, "execFileSync", (_file, args) => {
    ps.calls++;
    const out = psOut(args);
    if (!out) throw new Error("ps: exit 1");
    return out;
  });
  // bg.ts uses the named ESM import, so update that live binding too.
  syncBuiltinESMExports();

  const h = instance(backgroundTasks, { mode, session });
  t.after(async () => {
    try {
      for (const task of children) if (!task.ended) task.exit();
      await h.shutdown();
    } finally {
      spawn.mock.restore();
      childProcess.execFile.mock.restore();
      childProcess.execFileSync.mock.restore();
      syncBuiltinESMExports();
    }
  });
  await h.start();
  return { ...h, children, ps, backgroundTasks };
}

/** One bg instance on a fake pi, as pi builds one per runtime (start, /reload, /resume, /new). */
function instance(backgroundTasks, { mode = "tui", session } = {}) {
  const handlers = new Map();
  const tools = new Map();
  const commands = new Map();
  const sent = [];
  const notices = [];
  const widgets = [];
  const statuses = [];
  const jobEvents = [];
  const theme = { fg: (_color, text) => text };
  let component;
  let panel;
  const ctx = {
    mode,
    hasUI: mode === "tui" || mode === "rpc",
    cwd: dir,
    ...(session
      ? { sessionManager: { getSessionId: () => session, getSessionFile: () => path.join(dir, `${session}.jsonl`) } }
      : {}),
    ui: {
      theme,
      setWidget(key, content, options) {
        widgets.push({ key, content, options });
        component = content?.({ requestRender() {} }, theme);
      },
      setStatus: (...args) => statuses.push(args),
      notify: (message, level) => notices.push({ message, level }),
      custom: (factory) => new Promise((resolve) => {
        panel = factory({ requestRender() {} }, theme, {}, resolve);
      }),
    },
  };
  const bus = new Map();
  // After /reload pi invalidates the old instance: every pi call throws.
  let stale = false;
  const assertActive = () => {
    if (stale) throw new Error("This extension ctx is stale after session replacement or reload.");
  };
  backgroundTasks({
    registerTool: (definition) => tools.set(definition.name, definition),
    registerCommand: (name, definition) => commands.set(name, definition),
    registerShortcut() {},
    on: (name, handler) => handlers.set(name, handler),
    sendMessage: (message, options) => (assertActive(), sent.push({ message, options })),
    events: {
      on: (channel, handler) => (bus.set(channel, handler), () => bus.delete(channel)),
      emit: (channel, data) => {
        assertActive();
        if (channel === "bg:jobs") jobEvents.push(data);
        return bus.get(channel)?.(data);
      },
    },
  });

  let stopped = false;
  const bash = tools.get("bash");
  return {
    bash, sent, notices, widgets, statuses, theme, jobEvents, ctx,
    start: (reason) => handlers.get("session_start")(reason ? { reason } : {}, ctx),
    shutdown: async (reason) => {
      if (stopped) return;
      stopped = true;
      await handlers.get("session_shutdown")(reason ? { reason } : {}, ctx);
    },
    goStale: () => { stale = true; },
    emit: (channel, data) => bus.get(channel)?.(data),
    /** bg:list's reply, as lib/children.ts and canvas read it. */
    list: () => {
      let jobs;
      bus.get("bg:list")?.({ reply: (value) => (jobs = value) });
      return jobs;
    },
    run: (params) => bash.execute("test-job", params, undefined, undefined, ctx),
    render: (width = 160) => component?.render(width) ?? [],
    component: () => component,
    openPanel: () => commands.get("bg").handler("", ctx),
    panel: () => panel,
  };
}

/** The next instance of the same module (a /reload, /resume, /new or a restarted pi), started. */
async function boot(t, backgroundTasks, { reason, ...options } = {}) {
  const next = instance(backgroundTasks, options);
  t.after(() => next.shutdown());
  await next.start(reason);
  return next;
}

for (const stop of ['x','phone']) test(`fake watch row without a job: ${stop}`, async t => {
  const session = sid('watch');
  const h = await mount(t,{session});
  const meta = { kind:'watch', host:'code.test', repo:'garden/peas', pr:12 };
  const entries = [], handlers = {}, url = 'https://code.test/garden/peas/pull/12';
  h.ctx.sessionManager.getEntries = () => entries;
  prTracker({
    on:(k,f)=>handlers[k]=f, registerCommand:(_,cmd)=>handlers.command=cmd.handler,
    events:{emit:(k,v)=>k==='canvas:put'?v.reply():h.emit(k,v)},
    appendEntry:(customType,data)=>entries.push({type:'custom',customType,data}),
    async exec(cmd,args) {
      if(cmd==='env') return {code:0,stdout:'topic'};
      const pr = {url,title:'peas',id:'made-up',number:12,headRefOid:'abc',state:'OPEN'};
      const fields = args.at(-1).split(',');
      const data = args[0]==='api'?{data:{viewer:{login:'Me'},node:{headRefOid:'abc',repository:{isPrivate:false}}}}:Object.fromEntries(fields.map(k=>[k,pr[k]]));
      return {code:0,stdout:args[1]==='diff'?'':JSON.stringify(data)};
    },
  });
  handlers.session_start({},h.ctx); await settle();
  const {id,startedAt}=h.list()[0];
  assert.deepEqual(h.list()[0].meta,meta);
  assert.deepEqual(h.jobEvents.at(-1),h.list());
  assert.equal(h.list()[0].stop,undefined);
  assert.deepEqual(h.render(),[]);
  assert.equal(h.children.length,0);
  const done = h.openPanel(), panel = h.panel();
  assert.match(panel.render(100).join('\n'),/0 active jobs[\s\S]*Watching\n❯ Pull request #12/);
  panel.handleInput('\r');
  assert.match(panel.render(100).join('\n'),/Pull request #12\nhttps:\/\/code.test\/garden\/peas\/pull\/12/);
  assert.doesNotMatch(panel.render(100).join('\n'),/Log:|Output:/);
  if (stop === 'x') panel.handleInput('x');
  else {
    const req = {id,session,startedAt};
    h.emit('bg:kill',{...req,session:'someone'});
    h.emit('bg:kill',{...req,startedAt:0});
    assert.equal(entries.length,0);
    h.emit('bg:list',{session,reply:rows=>assert.equal(rows[0].sessionId,session)});
    let reply;
    h.emit('bg:kill',{...req,reply:r=>reply=r});
    assert.equal(reply.killed,true);
  }
  assert.deepEqual(entries.map(e=>e.data),[{session,url,on:false}]);
  await handlers.command('',h.ctx);
  assert.deepEqual(h.list(),[]);
  await handlers.session_shutdown({reason:'reload'},h.ctx);
  assert.deepEqual(h.jobEvents.at(-1),[]);
  assert.deepEqual(h.sent,[]);
  panel.handleInput('q');
  await done;
  await h.shutdown('reload');
  h.emit('bg:watch',{id,meta,stop(){}});
  assert.deepEqual(h.list(),[]);
});

test("a vanished selection selects and shows the first row without acting on another job", async (t) => {
  const session = sid("selection");
  const h = await mount(t, { session });
  let first = 0, second = 0;
  const meta = { kind: "watch", host: "code.test", repo: "garden/peas", pr: 1 };
  h.emit("bg:watch", { id: "watch-one", name: "Watch one", startedAt: 100, stop: () => first++, meta });
  h.emit("bg:watch", { id: "watch-two", name: "Watch two", startedAt: 200, stop: () => second++, meta });
  const opened = h.openPanel();
  const panel = h.panel();
  const selected = /❯ Watch (one|two)/.exec(panel.render(100).join("\n"))[1];
  const other = selected === "one" ? "two" : "one";
  h.emit("bg:unwatch", { id: `watch-${selected}` });
  assert.deepEqual(h.list().map((r) => r.id), [`watch-${other}`]);
  panel.handleInput("x");
  assert.equal(first, 0);
  assert.equal(second, 0, "a key before the redraw never acts on another job");
  assert.match(panel.render(100).join("\n"), new RegExp(`❯ Watch ${other}`));
  panel.handleInput("x");
  assert.equal(selected === "one" ? second : first, 1);
  assert.equal(selected === "one" ? first : second, 0);
  panel.handleInput("q");
  await opened;
});

test("bash no longer advertises a tickler parameter", async (t) => {
  const h = await mount(t);
  assert.equal(Object.hasOwn(h.bash.parameters.properties, "tickler"), false);
  assert.match(h.bash.parameters.properties.background.description, /notifies on completion/);
  assert.deepEqual(h.render(), []);
});

test("above-prompt elapsed times refresh without model wakes; completion still wakes once", async (t) => {
  const h = await mount(t);
  // A legacy call's extra field must not revive periodic model notifications.
  await h.run({ command: "bundle exec rspec", background: true, tickler: 5 });
  const task = h.children[0];
  assert.equal(h.widgets.at(-1).key, "bg");
  assert.deepEqual(h.widgets.at(-1).options, { placement: "aboveEditor" });
  assert.deepEqual(h.render(), ["● 1 background job · rspec 0s · /bg"]);

  t.mock.timers.tick(60_000);
  assert.deepEqual(h.render(), ["● 1 background job · rspec 1m00s · /bg"]);
  assert.deepEqual(h.sent, []);
  assert.deepEqual(h.statuses, [], "background jobs no longer occupy the footer");

  writeFileSync(task.logPath, "example passed\nall green\n");
  task.exit();
  assert.deepEqual(h.render(), []);
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].message.customType, "bg");
  assert.equal(h.sent[0].message.display, true);
  assert.deepEqual(h.sent[0].message.details, {
    id: task.id, v: 1, kind: "bash", name: "rspec", named: false, status: "succeeded", exit_code: 0, seconds: 60, cwd: dir,
  }, "a bash job's generic v1 details");
  assert.match(h.sent[0].message.content, /succeeded after 1m00s/);
  assert.match(h.sent[0].message.content, /last 2 lines:\nexample passed\nall green/);
  assert.deepEqual(h.sent[0].options, { deliverAs: "followUp", triggerTurn: true });

  const updates = h.widgets.length;
  t.mock.timers.tick(60_000);
  assert.equal(h.widgets.length, updates, "the UI timer stops when no jobs remain");
  assert.equal(h.sent.length, 1);
});

test("a background job's name: given by the tool's name, else guessed past setup and wrappers", async (t) => {
  const h = await mount(t);
  assert.match(h.bash.parameters.properties.name.description, /Short label/);
  await h.run({ command: "cd ios && xcrun simctl create Foo iPhone", background: true, name: "make the \u001b[31msimulator\u001b[0m\nnow, a very long label indeed" });
  const task = h.children[0];
  const { cleanJobName } = await import("../extensions/bg/index.ts");
  const named = cleanJobName("make the \u001b[31msimulator\u001b[0m\nnow, a very long label indeed");
  assert.ok(named.length <= 40 && named.endsWith("…") && !/[\u0000-\u001f]/.test(named), `at most 40 characters, one line, no control characters: ${named}`);
  assert.deepEqual(h.render(), [`● 1 background job · ${named} 0s · /bg`]);
  assert.equal(h.list().find((j) => j.id === task.id).name, named, "bg:list (canvas, Botsun) carries the name");
  task.exit();
  assert.match(h.sent[0].message.content, new RegExp(`^\\[bg ${task.id}\\] ${named.replace(/[[\]]/g, "\\$&")} · \`cd ios && xcrun simctl create Foo iPhone\` succeeded`));

  await h.run({ command: "cd ~/Code/github.com/ericboehs/botsun && bin/check --ios", background: true });
  assert.deepEqual(h.render(), ["● 1 background job · bin/check --ios 0s · /bg"]);
  h.children[1].exit();
  assert.match(h.sent[1].message.content, /^\[bg \w+\] `cd ~/, "a guessed name doesn't lead the wake");
});

test("cleanJobName cuts by code point: an emoji at the cut is whole or gone, never half a pair", async () => {
  const { cleanJobName, JOB_NAME_MAX } = await import("../extensions/bg/index.ts");
  // The emoji straddles the cut in UTF-16 units: 38 "a" then a surrogate pair.
  const name = cleanJobName(`${"a".repeat(38)}\u{1F680}${"b".repeat(10)}`);
  assert.equal(name, `${"a".repeat(38)}\u{1F680}\u2026`);
  assert.ok(name.isWellFormed(), "no lone surrogate");
  assert.equal(Array.from(name).length, JOB_NAME_MAX);
  // Forty emoji are forty code points: kept whole, not cut at twenty.
  const rockets = "\u{1F680}".repeat(JOB_NAME_MAX);
  assert.equal(cleanJobName(rockets), rockets);
  const cut = cleanJobName("\u{1F680}".repeat(JOB_NAME_MAX + 1));
  assert.equal(cut, `${"\u{1F680}".repeat(JOB_NAME_MAX - 1)}\u2026`);
  assert.ok(cut.isWellFormed());
});

test("labelFor: the first step that does the work, as program and first argument", async () => {
  const { labelFor } = await import("../extensions/bg/index.ts");
  const cases = {
    "cd ~/x && bin/check --ios": "bin/check --ios",
    "cd ios; xcrun simctl create Foo iPhone": "simctl create",
    "set -e; FOO=1 BAR=2 timeout 600 bundle exec rspec spec/models": "rspec spec/models",
    "npm run build": "npm run build",
    "sleep 30 && tail -f log/dev.log": "tail -f",
    "sudo -E env A=1 nice -n 5 make test": "make test",
    "/usr/local/bin/node scripts/test.mjs": "node scripts/test.mjs",
    "op run --env-file .env -- rails s": "rails s",
    "op read op://v/i/f": "op read",
    "uv run pytest -q": "pytest -q",
    "export PATH=x:$PATH\nnode server.js": "node server.js",
    "./run.sh --fast": "run.sh --fast",
    "for i in $(seq 1 400); do echo $i; sleep 1; done": "echo",
    "cd /tmp": "cd /tmp",
    "( cd x && make )": "make",
    "FOO=1": "job",
  };
  for (const [command, want] of Object.entries(cases)) assert.equal(labelFor(command), want, command);
  assert.ok(labelFor(`run ${"x".repeat(80)}`).length <= 40);
});

test("widget bounds width and uses live theme colors", async (t) => {
  const h = await mount(t);
  await h.run({ command: "npm run build", background: true });
  const component = h.component();
  h.theme.fg = (_color, text) => `\x1b[36m${text}\x1b[0m`;
  component.invalidate();
  assert.match(component.render(120)[0], /\x1b\[36m/);
  for (const width of [1, 10, 30, 80]) {
    const lines = component.render(width);
    assert.equal(lines.length, 1);
    assert.ok(visibleWidth(lines[0]) <= width);
  }
});

test("widget distinguishes duplicate labels and summarizes overflow", async (t) => {
  const h = await mount(t);
  for (let i = 0; i < 4; i++) await h.run({ command: `node task.js --shard ${i}`, background: true });
  const ids = h.children.map((task) => task.id);
  assert.deepEqual(h.render(), [
    `● 4 background jobs · ${ids[0]} 0s · ${ids[1]} 0s · ${ids[2]} 0s · +1 · /bg`,
  ]);
  h.children[1].exit();
  assert.deepEqual(h.render(), [
    `● 3 background jobs · ${ids[0]} 0s · ${ids[2]} 0s · ${ids[3]} 0s · /bg`,
  ]);
});

test("foreground jobs stay hidden until adopted, then notify on completion", async (t) => {
  const h = await mount(t);
  const pending = h.run({ command: "npm test" });
  await settle(); // Let start() install the foreground-budget timer.
  assert.deepEqual(h.render(), []);
  assert.deepEqual(h.sent, []);

  t.mock.timers.tick(1000);
  const result = await pending;
  assert.match(result.content[0].text, /moved to background/);
  assert.deepEqual(h.render(), ["● 1 background job · npm test 1s · /bg"]);
  assert.deepEqual(h.sent, []);
  h.children[0].exit();
  assert.deepEqual(h.render(), []);
  assert.equal(h.sent.length, 1);
  assert.deepEqual(h.sent[0].options, { deliverAs: "followUp", triggerTurn: true });
});

test("foreground completion remains quiet and never displays a running-job widget", async (t) => {
  const h = await mount(t);
  const before = history();
  const pending = h.run({ command: "printf done" });
  await settle();
  writeFileSync(h.children[0].logPath, "done");
  h.children[0].exit();
  assert.equal((await pending).content[0].text, "done");
  assert.deepEqual(history(), before);
  assert.deepEqual(h.sent, []);
  assert.ok(h.widgets.every(({ content }) => content === undefined));
});

test("bg:start runs another extension's job with its own label, header, and tail", async (t) => {
  const h = await mount(t);
  const req = {
    command: "PI_SUBAGENT_CHILD=1 pi --mode json -p 'Task: x' | node -e 'filter'",
    name: "sa:scout",
    summary: "subagent scout: count the files",
    tailLines: 100,
    tailMaxChars: 10_000,
  };
  const reply = new Promise((resolve) => (req.reply = resolve));
  h.emit("bg:start", req);
  assert.equal(req.accepted, true, "accepted synchronously so senders can detect bg.ts");
  const { id, logPath } = await reply;
  assert.match(id, /^[0-9a-f]{6}$/);
  assert.equal(logPath, h.children[0].logPath);
  assert.match(h.render().join("\n"), /sa:scout/);

  // 40 lines: past the default 15-line tail, inside this job's 100.
  writeFileSync(logPath, `${Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n")}\n`);
  h.children[0].exit();
  assert.equal(h.sent.length, 1);
  const wake = h.sent[0].message.content;
  assert.match(wake, /`subagent scout: count the files` succeeded/);
  assert.doesNotMatch(wake, /PI_SUBAGENT_CHILD/, "summary replaces the raw command");
  assert.match(wake, /last 40 lines:\nline 0\n/);
});

test("bg:start title: on bg:list and bg:jobs, one line and capped, kept across /reload; a plain job has none", async (t) => {
  const session = sid("title");
  const h = await mount(t, { session });
  const req = { command: "pi child | node -e filter", name: "sa:worker", summary: "subagent worker: x", title: "Work log\n  order" };
  const reply = new Promise((resolve) => (req.reply = resolve));
  h.emit("bg:start", req);
  const { id } = await reply;
  await h.run({ command: "npm run build", background: true });
  const plain = h.children.at(-1);
  const listed = h.list();
  assert.equal(listed.find((j) => j.id === id).title, "Work log order");
  assert.equal("title" in listed.find((j) => j.id !== id), false, "a bash job: no title field");
  assert.equal(h.jobEvents.at(-1).find((j) => j.id === id).title, "Work log order", "bg:jobs (canvas) carries it");
  const { cleanJobTitle } = await import("../extensions/bg/index.ts");
  assert.equal(cleanJobTitle("x".repeat(100)).length, 60);
  assert.equal(cleanJobTitle("  \n"), undefined);
  assert.equal(cleanJobTitle(5), undefined);
  assert.equal(cleanJobTitle(`Use ghp_${"A1b2C3d4E5".repeat(3)}O5p6Q7`), "Use •••", "a bare token, masked before the cut");
  assert.ok(!/AKIA/.test(cleanJobTitle("/tmp/wt-AKIAIOSFODNN7EXAMPLE")));
  assert.ok(!JSON.stringify(cleanJobTitle("😀".repeat(70))).includes("\\ud"), "no half emoji");

  await h.shutdown("reload");
  h.goStale();
  const next = await boot(t, h.backgroundTasks, { session, reason: "reload" });
  assert.equal(next.list().find((j) => j.id === id).title, "Work log order", "the registry entry keeps it");
  plain.exit(0);
  h.children[0].exit(0);
});

test("bg:start meta joins the completion details; failed and stopped jobs say so", async (t) => {
  const h = await mount(t);
  const start = async (extra) => {
    const req = { command: "pi child | node -e filter", name: "sa:scout", summary: "subagent scout: x", ...extra };
    const reply = new Promise((resolve) => (req.reply = resolve));
    h.emit("bg:start", req);
    return { ...(await reply), task: h.children.at(-1) };
  };
  const meta = { kind: "subagent", child_id: "p-0123456789", agent: "scout", task: "count the files", model: "a/b" };
  const ok = await start({ tailLines: 1000, tailMaxChars: 24 * 1024, meta: { ...meta, id: "forged", status: "succeeded", cwd: "/elsewhere" } });
  writeFileSync(ok.task.logPath, "Finished with new/model\n── result\n" + "long answer line repeated here\n".repeat(1100));
  h.emit("subagent:model", { id: ok.id, child_id: meta.child_id, model: "new/model" });
  h.emit("subagent:model", { id: ok.id, child_id: "another", model: "wrong/model" });
  t.mock.timers.tick(4_000);
  ok.task.exit(3);
  assert.deepEqual(h.sent[0].message.details, {
    id: ok.id, v: 1, kind: "subagent", name: "sa:scout", named: true, status: "failed", exit_code: 3, seconds: 4, cwd: dir,
    child_id: "p-0123456789", agent: "scout", task: "count the files", model: "new/model",
  }, "meta's own keys join; it never replaces id, status or cwd");
  assert.match(h.sent[0].message.content, /^\[bg \w+\] `subagent scout: x` exited 3 after 4s\nFinished with new\/model\nlog:/);
  assert.doesNotMatch(h.sent[0].message.content, /── result/, "the log's model label and result marker were truncated");

  t.mock.method(process, "kill", () => true);
  const stopped = await start({ meta: { kind: "cursor" }, });
  const kill = { id: stopped.id, wake: true, reply: () => {} };
  h.emit("bg:kill", kill);
  stopped.task.exit(null, "SIGTERM");
  const details = h.sent[1].message.details;
  assert.equal(details.kind, "bash", "meta can't make a plain job pass for a cursor run");
  assert.equal(details.status, "stopped", "a bg:kill stop is stopped");
  assert.equal(details.signal, "SIGTERM");
  assert.equal("exit_code" in details, false);

  // Bad meta is dropped whole, and the job still runs.
  const bad = await start({ meta: Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`k${i}`, i])) });
  bad.task.exit();
  assert.equal(h.sent[2].message.details.kind, "bash");
  assert.equal("k0" in h.sent[2].message.details, false);
});

test("bg:start meta: kind only replaces a bash job's, and strings are secret-masked and capped", async (t) => {
  const h = await mount(t);
  const { JOB_META_STRING_MAX } = await import("../extensions/bg/index.ts");
  const start = async (extra) => {
    const req = { command: "npm run build", name: "job", ...extra };
    const reply = new Promise((resolve) => (req.reply = resolve));
    h.emit("bg:start", req);
    return { ...(await reply), task: h.children.at(-1) };
  };
  // A cursor runner job (node + runner.ts): its derived kind stands over meta's.
  const runner = path.resolve(import.meta.dirname, "../extensions/opt-in/cursor-agent/runner.ts");
  const cursor = await start({ command: `'${process.execPath}' '${runner}' /nonexistent/spec.json`, meta: { kind: "subagent" } });
  cursor.task.exit(0);
  assert.equal(h.sent[0].message.details.kind, "cursor", "a cursor job can't pass for a subagent");

  const secret = "ghp_" + "a".repeat(36);
  const plain = await start({ meta: { kind: "subagent", task: `use token ${secret} now`, long: "y".repeat(JOB_META_STRING_MAX + 50) } });
  plain.task.exit(0);
  const d = h.sent[1].message.details;
  assert.equal(d.kind, "subagent", "a bash job's kind meta may replace");
  assert.ok(!d.task.includes(secret), d.task);
  assert.match(d.task, /•••/);
  assert.equal(d.long.length, JOB_META_STRING_MAX);
  assert.ok(d.long.endsWith("…"));
});

test("a bg:start job whose spawn fails: start_failed, no child_id, and the caller gets an error", async (t) => {
  const h = await mount(t);
  const req = { command: "pi child", cwd: MISSING_CWD, name: "sa:scout", meta: { kind: "subagent", child_id: "p-0123456789", agent: "scout" } };
  const reply = new Promise((resolve) => (req.reply = resolve));
  h.emit("bg:start", req);
  assert.match((await reply).error, /failed to start/);
  const d = h.sent[0].message.details;
  assert.equal(d.start_failed, true);
  assert.equal("child_id" in d, false, "the caller never tracked that child");
  assert.equal(d.status, "failed");
  assert.equal(d.exit_code, 127);
  assert.equal(d.agent, "scout");
  assert.equal(d.kind, "subagent");
});

test("cleanJobMeta: flat primitives, at most 8 keys and 2KB, reserved keys dropped", async () => {
  const { cleanJobMeta, JOB_META_BYTES, JOB_META_STRING_MAX } = await import("../extensions/bg/index.ts");
  assert.deepEqual(cleanJobMeta({ kind: "subagent", n: 1, ok: true, none: null }), { kind: "subagent", n: 1, ok: true, none: null });
  assert.deepEqual(cleanJobMeta({ kind: "x", id: "y", v: 2, status: "z", seconds: 1, diff: "d" }), { kind: "x" });
  for (const bad of [
    undefined, null, "s", 1, [], ["a"], {}, { id: "only reserved" },
    Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`k${i}`, i])),
    { nested: { a: 1 } }, { list: [1] }, { n: Number.NaN }, { "bad key": 1 }, { __proto__x: 1, ["1x"]: 1 },
    { big: "x".repeat(JOB_META_BYTES) }, new Map([["a", 1]]),
  ]) {
    assert.equal(cleanJobMeta(bad), undefined, JSON.stringify(bad) ?? String(bad));
  }
  const fits = cleanJobMeta({ big: "x".repeat(JOB_META_BYTES - 12) });
  assert.ok(fits, "2KB of JSON fits");
  assert.equal(fits.big.length, JOB_META_STRING_MAX, "then capped");
  assert.deepEqual(cleanJobMeta(cleanJobMeta({ s: `${"z".repeat(900)} ghp_${"b".repeat(36)}` })), cleanJobMeta({ s: `${"z".repeat(900)} ghp_${"b".repeat(36)}` }), "masking and capping are idempotent (registry round trips)");
});

test("meta survives the registry: saved with the job, re-adopted, and still in the report", async (t) => {
  const session = sid("meta");
  const h = await mount(t, { session });
  const meta = { kind: "subagent", child_id: "p-abcdef0123", agent: "scout", task: "count the files", model: "m" };
  const start = async (extra) => {
    const req = { command: "npm run build", name: "sa:scout", summary: "subagent scout: x", ...extra };
    const reply = new Promise((resolve) => (req.reply = resolve));
    h.emit("bg:start", req);
    return { ...(await reply), task: h.children.at(-1) };
  };
  const kept = await start({ meta });
  const tampered = await start({ meta: { kind: "subagent" } });
  const forged = await start({ meta: { kind: "subagent" } });
  await settle();
  const file = path.join(STATE, `${session}.json`);
  const saved = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(saved.jobs.find((j) => j.id === kept.id).meta, meta, "saved through toRecord");
  await h.shutdown("quit");
  h.goStale();
  for (const task of h.children) task.ended = true;
  // A registry edited behind pi's back: parseRecord drops the bad meta, never the job.
  const onDisk = JSON.parse(readFileSync(file, "utf8"));
  onDisk.jobs.find((j) => j.id === tampered.id).meta = { kind: "subagent", nested: { no: 1 } };
  // Reserved keys written into the registry never replace the job's own fields.
  onDisk.jobs.find((j) => j.id === forged.id).meta = { kind: "subagent", status: "succeeded", cwd: "/x", seconds: 999 };
  writeFileSync(file, JSON.stringify(onDisk), { mode: 0o600 });
  newProcess();
  mockKill(t);

  const next = await boot(t, h.backgroundTasks, { session, reason: "startup" });
  assert.deepEqual(next.list().map((j) => j.id).sort(), [kept.id, tampered.id, forged.id].sort(), "all adopted");
  t.mock.timers.tick(2000);
  for (const { task } of [kept, tampered, forged]) {
    writeExit(task.logPath, task === forged.task ? 4 : 0);
    touchNow(`${task.logPath}.exit`);
    procs.delete(task.child.pid);
  }
  t.mock.timers.tick(2000);
  const details = (id) => next.sent.find((s) => s.message.details?.id === id)?.message.details;
  // The end time is the exit file's whole-second mtime, the start the mocked clock: seconds may round either way.
  assert.deepEqual({ ...details(kept.id), seconds: 0 }, {
    id: kept.id, v: 1, kind: "subagent", name: "sa:scout", named: true, status: "succeeded", exit_code: 0, seconds: 0, cwd: dir, ...meta,
  });
  assert.ok(Number.isInteger(details(kept.id).seconds) && details(kept.id).seconds >= 0);
  const bad = details(tampered.id);
  assert.equal(bad.kind, "bash", "the tampered meta was dropped whole, its kind too");
  assert.equal("nested" in bad, false);
  assert.equal(bad.status, "succeeded");
  const f = details(forged.id);
  assert.equal(f.kind, "subagent", "its other keys kept");
  assert.equal(f.status, "failed", "a registry edit can't make a failure succeed");
  assert.equal(f.exit_code, 4);
  assert.equal(f.cwd, dir);
  assert.notEqual(f.seconds, 999);
});

test("bg:kill stops one job by id; wake: true still tells the model it was killed", async (t) => {
  const h = await mount(t);
  const killed = [];
  t.mock.method(process, "kill", (pid, signal) => (killed.push([pid, signal]), true));
  const start = async () => {
    const req = { command: "pi child | node -e filter", name: "sa:scout", summary: "subagent scout: x" };
    const reply = new Promise((resolve) => (req.reply = resolve));
    h.emit("bg:start", req);
    return { ...(await reply), task: h.children.at(-1) };
  };
  const quiet = await start();
  const req = { id: quiet.id, reply: (r) => (req.got = r) };
  h.emit("bg:kill", req);
  assert.equal(req.accepted, true);
  assert.deepEqual(req.got, { killed: true });
  assert.deepEqual(killed, [[-quiet.task.child.pid, "SIGTERM"]], "its own process group only");
  quiet.task.exit(null, "SIGTERM");
  assert.equal(h.sent.length, 0, "a kill without wake stays quiet, as /bg's x does");

  const woken = await start();
  const wake = { id: woken.id, wake: true, reply: () => {} };
  h.emit("bg:kill", wake);
  woken.task.exit(null, "SIGTERM");
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0].message.content, /`subagent scout: x` killed \(SIGTERM\)/);

  const unknown = { id: "nope00", reply: () => assert.fail("not this instance's job") };
  h.emit("bg:kill", unknown);
  assert.equal(unknown.accepted, undefined);
  const ended = { id: woken.id, reply: (r) => (ended.got = r) };
  h.emit("bg:kill", ended);
  assert.deepEqual(ended.got, { killed: false }, "an ended job isn't killed again");
});

test("bg:start ignores requests another listener already accepted", async (t) => {
  const h = await mount(t);
  h.emit("bg:start", { command: "true", accepted: true, reply: () => assert.fail("must not start") });
  assert.equal(h.children.length, 0);
});

test("failed jobs retain exit-code and log-tail completion notifications", async (t) => {
  const h = await mount(t);
  await h.run({ command: "npm test", background: true });
  writeFileSync(h.children[0].logPath, "assertion failed\n");
  h.children[0].exit(23);
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0].message.content, /exited 23/);
  assert.match(h.sent[0].message.content, /assertion failed/);
  assert.deepEqual(h.render(), []);
});

test("nextTurn completion delivery remains deferred", async (t) => {
  const h = await mount(t, { wake: "nextTurn" });
  await h.run({ command: "npm test", background: true });
  t.mock.timers.tick(60_000);
  assert.deepEqual(h.sent, []);
  h.children[0].exit();
  assert.equal(h.sent.length, 1);
  assert.deepEqual(h.sent[0].options, { deliverAs: "nextTurn" });
});

test("PI_BG_WAKE=off still shows the widget but only notifies the UI on completion", async (t) => {
  const h = await mount(t, { wake: "off" });
  await h.run({ command: "npm test", background: true });
  assert.equal(h.render().length, 1);
  h.children[0].exit();
  assert.deepEqual(h.sent, []);
  assert.match(h.notices[0].message, /succeeded/);
  assert.deepEqual(h.render(), []);
});

for (const mode of ["rpc", "print", "json"]) {
  test(`${mode} mode skips the TUI widget but preserves completion delivery`, async (t) => {
    const h = await mount(t, { mode });
    await h.run({ command: "npm test", background: true });
    t.mock.timers.tick(60_000);
    assert.deepEqual(h.widgets, []);
    assert.deepEqual(h.statuses, []);
    assert.deepEqual(h.sent, []);
    h.children[0].exit();
    assert.equal(h.sent.length, 1);
    assert.deepEqual(h.sent[0].options, { deliverAs: "followUp", triggerTurn: true });
  });
}

test("stopping a job through /bg still suppresses the model wake", async (t) => {
  const h = await mount(t);
  await h.run({ command: "npm test", background: true });
  const task = h.children[0];
  const kill = t.mock.method(process, "kill", (pid, signal) => {
    assert.equal(pid, -task.child.pid);
    assert.equal(signal, "SIGTERM");
    task.exit(null, signal);
    return true;
  });
  const opened = h.openPanel();
  h.panel().handleInput("x");
  h.panel().handleInput("\x1b");
  await opened;
  t.mock.timers.tick(5000);
  assert.equal(kill.mock.callCount(), 1);
  assert.deepEqual(h.sent, []);
  assert.deepEqual(h.render(), []);
  assert.match(h.notices[0].message, /killed \(SIGTERM\)/);
});

test("shutdown clears the widget and stops UI updates without killing detached jobs", async (t) => {
  const h = await mount(t);
  await h.run({ command: "npm test", background: true });
  await h.shutdown();
  assert.deepEqual(h.render(), []);
  const updates = h.widgets.length;
  t.mock.timers.tick(60_000);
  assert.equal(h.widgets.length, updates);
  assert.equal(h.children[0].ended, false);
  assert.match(h.notices[0].message, /bg job\(s\) still running/);
});

/** A second bg instance on the same module, as /reload builds one: fresh pi, same process. */
async function reloaded(backgroundTasks) {
  const handlers = new Map();
  const sent = [];
  const ctx = { mode: "print", hasUI: false, cwd: dir, ui: { notify() {}, setWidget() {} } };
  backgroundTasks({
    registerTool() {},
    registerCommand() {},
    registerShortcut() {},
    on: (name, handler) => handlers.set(name, handler),
    sendMessage: (message, options) => sent.push({ message, options }),
    events: { on: () => () => {}, emit() {} },
  });
  await handlers.get("session_start")({}, ctx);
  return { sent, shutdown: () => handlers.get("session_shutdown")({}, ctx) };
}

for (const shutdownFirst of [false, true]) {
  test(`a job started before /reload wakes the reloaded session instead of crashing pi (${shutdownFirst ? "after shutdown" : "no shutdown"})`, async (t) => {
    const h = await mount(t);
    await h.run({ command: "npm run build", background: true });
    const task = h.children[0];
    // Old instance goes stale; the reload builds a new one that owns the session.
    if (shutdownFirst) await h.shutdown();
    h.goStale();
    const next = await reloaded(h.backgroundTasks);
    t.after(() => next.shutdown());

    writeFileSync(task.logPath, "built\n");
    assert.doesNotThrow(() => task.exit(0), "a stale pi must not throw out of the child exit listener");
    assert.deepEqual(h.sent, []);
    assert.equal(next.sent.length, 1, "the reloaded session receives the completion wake");
    assert.match(next.sent[0].message.content, new RegExp(`\\[bg ${task.id}\\] .*succeeded`));
    assert.match(next.sent[0].message.content, /built/);
    assert.deepEqual(next.sent[0].options, { deliverAs: "followUp", triggerTurn: true });
  });
}

test("a stale instance with no live session logs the completion instead of throwing", async (t) => {
  const h = await mount(t);
  await h.run({ command: "sleep 100", background: true });
  const task = h.children[0];
  // Stale with no shutdown (so no hand-off) and no instance after it.
  h.goStale();
  assert.doesNotThrow(() => task.exit(0));
  assert.match(readFileSync(task.logPath, "utf8"), /completion not delivered: no live pi session/);
});

// ---- surviving /reload (hand-off) and restarts (registry) ---------------------

test("/reload hands the whole job table to the next instance: ids, widget, /bg, bg:list, bg:jobs and the later wake", async (t) => {
  const session = sid("reload");
  const h = await mount(t, { session });
  await h.run({ command: "npm run build", background: true });
  await h.run({ command: "node lint.js", background: true });
  const [build, lint] = h.children;
  writeFileSync(lint.logPath, "lint ok\n");
  lint.exit(0);
  assert.equal(h.sent.length, 1);
  t.mock.timers.tick(30_000);

  await h.shutdown("reload");
  h.goStale();
  const next = await boot(t, h.backgroundTasks, { session, reason: "reload" });
  assert.deepEqual(next.render(), ["● 1 background job · npm run build 30s · /bg"]);
  const listed = next.list();
  assert.deepEqual(listed.map((job) => job.id).sort(), [build.id, lint.id].sort());
  assert.equal(listed.find((job) => job.id === lint.id).exitCode, 0);
  assert.equal(typeof listed.find((job) => job.id === lint.id).endedAt, "number");
  assert.equal(listed.find((job) => job.id === build.id).endedAt, undefined);
  assert.deepEqual(next.jobEvents.at(-1), listed, "bg:jobs carries the same table from session_start on");

  const opened = next.openPanel();
  const rows = next.panel().render(160).join("\n");
  assert.match(rows, /npm run build \(running 30s\)/);
  assert.match(rows, /node lint\.js \(done 0s\)/);
  next.panel().handleInput("\x1b");
  await opened;

  writeFileSync(build.logPath, "built\n");
  build.exit(0);
  assert.equal(h.sent.length, 1, "the old instance sends nothing more");
  assert.equal(next.sent.length, 1);
  assert.match(next.sent[0].message.content, new RegExp(`^\\[bg ${build.id}\\] \`npm run build\` succeeded after 30s\\n`));
  assert.match(next.sent[0].message.content, /built/);
  assert.deepEqual(next.render(), []);
  t.mock.timers.tick(0);
  assert.equal(next.sent.length, 1, "nothing reported twice");
});

test("a job that ends during the reload is reported by the next instance, not logged as undelivered", async (t) => {
  const session = sid("gap");
  const h = await mount(t, { session });
  await h.run({ command: "npm test", background: true });
  const task = h.children[0];
  await h.shutdown("reload");
  h.goStale();
  writeFileSync(task.logPath, "3 failures\n");
  assert.doesNotThrow(() => task.exit(3));
  assert.doesNotMatch(readFileSync(task.logPath, "utf8"), /not delivered/, "nothing pollutes the tail");

  const next = await boot(t, h.backgroundTasks, { session, reason: "reload" });
  assert.equal(next.sent.length, 0, "not while session_start runs");
  t.mock.timers.tick(0);
  assert.equal(next.sent.length, 1);
  assert.match(next.sent[0].message.content, new RegExp(`^\\[bg ${task.id}\\] \`npm test\` exited 3 after 0s\\n`));
  assert.match(next.sent[0].message.content, /3 failures/);
  assert.deepEqual(next.render(), []);
});

test("a handed-over job is stopped through its process group, no ps lookup needed; the stop stays quiet", async (t) => {
  const session = sid("kill-handed");
  const h = await mount(t, { session });
  await h.run({ command: "npm run dev", background: true });
  const task = h.children[0];
  await h.shutdown("reload");
  h.goStale();
  const next = await boot(t, h.backgroundTasks, { session, reason: "reload" });
  const killed = mockKill(t);
  const lookups = h.ps.calls;

  const req = { id: task.id, reply: (r) => (req.got = r) };
  next.emit("bg:kill", req);
  assert.equal(req.accepted, true);
  assert.deepEqual(req.got, { killed: true });
  assert.deepEqual(killed, [[-task.child.pid, "SIGTERM"]]);
  assert.equal(h.ps.calls, lookups, "an unreaped child of this process can't have a reused pid");
  task.exit(143); // the wrapper's status after SIGTERM
  assert.deepEqual(next.sent, []);
  assert.match(next.notices.at(-1).message, new RegExp(`bg ${task.id} killed \\(SIGTERM\\)`));
  t.mock.timers.tick(5000);
  assert.equal(killed.length, 1, "no SIGKILL once it is gone");
});

test("/new or /fork (another session id) starts empty; the old job's completion still reaches the live session", async (t) => {
  const h = await mount(t, { session: sid("before-new") });
  await h.run({ command: "npm run build", background: true });
  const task = h.children[0];
  await h.shutdown("new");
  h.goStale();
  const next = await boot(t, h.backgroundTasks, { session: sid("after-new"), reason: "new" });
  assert.deepEqual(next.list(), []);
  assert.deepEqual(next.render(), []);
  t.mock.timers.tick(0);
  assert.deepEqual(next.sent, []);
  task.exit(0);
  assert.equal(next.sent.length, 1, "unchanged: a late completion wakes whichever session is live");
  assert.match(next.sent[0].message.content, new RegExp(`\\[bg ${task.id}\\] .*succeeded`));
});

test("a persisted session's jobs are registered: metadata only, 0600 in a 0700 dir, gone once reported", async (t) => {
  const session = sid("persist");
  const h = await mount(t, { session });
  // Built at runtime: a credential-shaped string in the job's output.
  const secret = ["sk", "live", "Qx7".repeat(8)].join("_");
  await h.run({ command: "npm run build", background: true });
  const task = h.children[0];
  writeFileSync(task.logPath, `token ${secret}\n`);
  await settle();

  assert.equal(task.args[2], `${task.logPath}.exit`, "runs under the exit-status wrapper");
  const file = path.join(STATE, `${session}.json`);
  assert.equal(statSync(STATE).mode & 0o777, 0o700);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const text = readFileSync(file, "utf8");
  assert.ok(!text.includes(secret), "no output in the registry");
  const data = JSON.parse(text);
  assert.equal(data.v, 1);
  assert.equal(data.sessionId, session);
  assert.equal(data.jobs.length, 1);
  const [entry] = data.jobs;
  assert.equal(entry.id, task.id);
  assert.equal(entry.command, "npm run build");
  assert.equal(entry.cwd, dir);
  assert.equal(entry.logPath, task.logPath);
  assert.equal(entry.pid, task.child.pid);
  assert.equal(entry.pidStart, PS_START);
  assert.equal(entry.endedAt, undefined);

  task.exit(0);
  assert.equal(h.sent.length, 1);
  assert.equal(existsSync(file), false, "a reported ending leaves the registry");
});

test("history records one private entry per background start", async (t) => {
  const sessionId = sid("history");
  const h = await mount(t, { session: sessionId });
  rmSync(historyFile, { force: true });
  const command = "x".repeat(8200);
  const req = { command, name: "worker", title: "Build docs" };
  const reply = new Promise((resolve) => (req.reply = resolve));
  h.emit("bg:start", req);
  const { id } = await reply;
  assert.equal(statSync(historyFile).mode & 0o777, 0o600);
  assert.deepEqual(history(), [{ id, name: req.name, title: req.title, command: command.slice(0, 8192), cwd: dir, startedAt: Date.now(), sessionId }]);
});

test("history masks a token crossing the command cutoff", async (t) => {
  const h = await mount(t);
  const prefix = `echo ${"x".repeat(8170)} `;
  await h.run({ command: prefix + "ghp_" + "a".repeat(36), background: true });
  assert.equal(history().at(-1).command, prefix + "•••");
});

test("history masks secret flags given with a space and curl -u", async (t) => { // gitleaks:allow (fake credential for the masking test)
  const h = await mount(t);
  await h.run({ command: "tool --token abc123 run --password s3cr3t && curl -u me:pa55word https://example.test", background: true });
  assert.equal(history().at(-1).command, "tool --token ••• run --password ••• && curl -u me:••• https://example.test");
});

test("history repairs a pre-existing 0644 file", async (t) => {
  const h = await mount(t);
  mkdirSync(STATE, { recursive: true, mode: 0o700 });
  writeFileSync(historyFile, "{}\n");
  chmodSync(historyFile, 0o644);
  await h.run({ command: "npm test", background: true });
  assert.equal(statSync(historyFile).mode & 0o777, 0o600);
});

test("history over 4 MiB keeps the newest 2 MiB of whole starts", async (t) => {
  const h = await mount(t);
  mkdirSync(STATE, { recursive: true, mode: 0o700 });
  const old = Array.from({ length: 2100 }, (_, id) => JSON.stringify({ id, command: "é".repeat(2000) }));
  writeFileSync(historyFile, `${old.join("\n")}\n`, { mode: 0o600 });
  t.after(() => rmSync(historyFile, { force: true }));
  await h.run({ command: "npm test", background: true });
  const entries = history();
  const size = statSync(historyFile).size;
  assert.ok(size <= 2 ** 21);
  assert.ok(size + Buffer.byteLength(old[entries[0].id - 1]) + 1 > 2 ** 21);
  assert.deepEqual(entries.slice(0, -1), old.slice(entries[0].id).map(JSON.parse));
  assert.equal(entries.at(-1).id, h.children[0].id);
  assert.ok(!("title" in entries.at(-1)));
});

test("restart: the resumed session re-adopts its running job, polls it, and reports the wrapper's exit code", async (t) => {
  const session = sid("restart");
  const count = history().length;
  const h = await mount(t, { session });
  await h.run({ command: "npm run build", background: true });
  const task = h.children[0];
  await settle();
  await h.shutdown("quit");
  h.goStale();
  task.ended = true; // the old pi is gone, and its ChildProcess with it
  newProcess();
  const killed = mockKill(t);

  const next = await boot(t, h.backgroundTasks, { session, reason: "startup" });
  assert.equal(history().length, count + 1, "re-adoption doesn't repeat the start");
  assert.deepEqual(next.render(), ["● 1 background job · npm run build 0s · /bg"]);
  assert.deepEqual(next.list().map((job) => [job.id, job.endedAt]), [[task.id, undefined]]);
  t.mock.timers.tick(2000);
  assert.deepEqual(next.sent, [], "still running");

  writeFileSync(task.logPath, "built\n");
  writeExit(task.logPath, 7);
  touchNow(`${task.logPath}.exit`);
  procs.delete(task.child.pid);
  t.mock.timers.tick(2000);
  assert.equal(next.sent.length, 1);
  // Its end is when the wrapper wrote the status (2s), not when the poll saw it.
  assert.match(next.sent[0].message.content, new RegExp(`^\\[bg ${task.id}\\] \`npm run build\` exited 7 after 2s\\n`));
  assert.match(next.sent[0].message.content, /built/);
  assert.deepEqual(next.render(), []);
  assert.equal(existsSync(`${task.logPath}.exit`), false);
  assert.equal(existsSync(path.join(STATE, `${session}.json`)), false);
  assert.deepEqual(killed, []);
});

test("a restart never adopts another session's jobs", async (t) => {
  const session = sid("mine");
  const h = await mount(t, { session });
  await h.run({ command: "npm run build", background: true });
  await settle();
  await h.shutdown("quit");
  h.goStale();
  h.children[0].ended = true;
  newProcess();
  mockKill(t);

  const other = await boot(t, h.backgroundTasks, { session: sid("theirs"), reason: "startup" });
  t.mock.timers.tick(2000);
  assert.deepEqual(other.list(), []);
  assert.deepEqual(other.sent, []);
  const kept = JSON.parse(readFileSync(path.join(STATE, `${session}.json`), "utf8"));
  assert.deepEqual(kept.jobs.map((job) => job.id), [h.children[0].id], "left for its own session");
});

test("pid reuse: a live pid with another start time, or another program, is never adopted or signalled", async (t) => {
  const session = sid("reuse");
  const reused = liveEntry();
  const stranger = liveEntry();
  procs.set(reused.pid, { ...procs.get(reused.pid), start: "Sat Nov  7 09:30:00 2026" });
  procs.set(stranger.pid, { start: PS_START, args: "/usr/bin/vim notes.txt" });
  const file = writeRegistry(session, [reused, stranger]);
  newProcess();
  const killed = mockKill(t);

  const h = await mount(t, { session });
  t.mock.timers.tick(0);
  assert.deepEqual(h.list().map((job) => typeof job.endedAt), ["number", "number"]);
  assert.equal(h.sent.length, 2);
  for (const { message } of h.sent) assert.match(message.content, /` ended \(exit unknown\) while the session was closed\n/);
  for (const { message } of h.sent) {
    assert.equal(message.details.status, "unknown", "no recorded status: unknown, as the text says");
    assert.equal("seconds" in message.details, false, "its time is not the job's runtime");
    assert.equal("exit_code" in message.details, false);
  }
  for (const job of [reused, stranger]) {
    const req = { id: job.id, reply: (r) => (req.got = r) };
    h.emit("bg:kill", req);
    assert.deepEqual(req.got, { killed: false });
  }
  t.mock.timers.tick(30_000);
  assert.deepEqual(killed, [], "nothing signalled");
  assert.equal(existsSync(file), false);
});

test("jobs that ended while pi was down are reported once on resume, waking the model only if the job asked to", async (t) => {
  const session = sid("down");
  const h = await mount(t, { session });
  mockKill(t);
  await h.run({ command: "npm run build", background: true });
  await h.run({ command: "npm run dev", background: true });
  await h.run({ command: "npm run lint", background: true });
  const [build, dev, lint] = h.children;
  await settle();
  h.emit("bg:kill", { id: dev.id, reply() {} }); // stopped just before pi quit
  t.mock.timers.tick(60_000);
  await h.shutdown("quit");
  h.goStale();
  newProcess();

  // While pi was down: build and dev ended through their wrapper; lint's was SIGKILLed.
  writeFileSync(build.logPath, "built\n");
  writeExit(build.logPath, 0);
  writeExit(dev.logPath, 143);
  for (const task of h.children) {
    touchNow(task.logPath);
    if (existsSync(`${task.logPath}.exit`)) touchNow(`${task.logPath}.exit`);
    task.ended = true;
    procs.delete(task.child.pid);
  }

  const next = await boot(t, h.backgroundTasks, { session, reason: "resume" });
  assert.deepEqual(next.sent, []);
  t.mock.timers.tick(0);
  const wakes = next.sent.map(({ message }) => message.content);
  assert.equal(wakes.length, 2);
  const built = wakes.find((wake) => wake.includes(build.id));
  assert.match(built, /`npm run build` succeeded after 1m00s while the session was closed\n/);
  assert.match(built, /built/);
  assert.match(wakes.find((wake) => wake.includes(lint.id)), /`npm run lint` ended \(exit unknown\) while the session was closed\n/);
  assert.match(
    next.notices.map(({ message }) => message).join("\n"),
    new RegExp(`bg ${dev.id} killed \\(SIGTERM\\) after 1m00s while the session was closed`),
    "a stop the user asked for only notifies",
  );
  assert.equal(next.list().length, 3, "listed as finished");
  assert.equal(existsSync(path.join(STATE, `${session}.json`)), false, "reported entries are pruned");

  await next.shutdown("quit");
  next.goStale();
  newProcess();
  const again = await boot(t, h.backgroundTasks, { session, reason: "resume" });
  t.mock.timers.tick(0);
  assert.deepEqual(again.sent, [], "reported once");
  assert.deepEqual(again.notices, []);
  assert.deepEqual(again.list(), []);
});

test("pruning: dead entries unseen for 24 h go unreported; other sessions' stale files keep only live jobs", async (t) => {
  const session = sid("aged");
  const aged = liveEntry({ startedAt: Date.now() - 50 * HOUR, seenAt: Date.now() - 25 * HOUR });
  procs.delete(aged.pid);
  writeRegistry(session, [aged]);
  const alive = liveEntry({ seenAt: Date.now() - 30 * HOUR });
  const dead = liveEntry();
  const deadToo = liveEntry();
  const deadFresh = liveEntry();
  for (const entry of [dead, deadToo, deadFresh]) procs.delete(entry.pid);
  const staleOther = writeRegistry(sid("stale-other"), [alive, dead]);
  const goneOther = writeRegistry(sid("gone-other"), [deadToo]);
  const freshOther = writeRegistry(sid("fresh-other"), [deadFresh]);
  const old = (Date.now() - 25 * HOUR) / 1000;
  for (const file of [staleOther, goneOther]) utimesSync(file, old, old);
  newProcess();
  mockKill(t);

  const h = await mount(t, { session });
  t.mock.timers.tick(0);
  assert.deepEqual(h.sent, []);
  assert.deepEqual(h.list(), []);
  assert.equal(existsSync(path.join(STATE, `${session}.json`)), false);

  t.mock.timers.tick(5000); // the delayed prune
  const ids = (file) => {
    try {
      return JSON.parse(readFileSync(file, "utf8")).jobs.map((job) => job.id);
    } catch {
      return undefined;
    }
  };
  await until(() => !existsSync(goneOther) && ids(staleOther)?.length === 1);
  assert.equal(existsSync(goneOther), false);
  assert.deepEqual(ids(staleOther), [alive.id]);
  assert.deepEqual(ids(freshOther), [deadFresh.id], "a recently used session's file is left to it");
});

test("stopping an adopted job checks ps first: its group is signalled only while its wrapper holds the pid", async (t) => {
  const session = sid("kill-adopted");
  const ours = liveEntry({ command: "npm run dev", name: "dev" });
  const stubborn = liveEntry({ command: "npm run serve", name: "serve" });
  const reusedLater = liveEntry({ command: "npm run watch", name: "watch" });
  writeRegistry(session, [ours, stubborn, reusedLater]);
  newProcess();
  const killed = mockKill(t);
  const h = await mount(t, { session });
  assert.equal(h.list().filter((job) => job.endedAt === undefined).length, 3);

  const req = { id: ours.id, reply: (r) => (req.got = r) };
  h.emit("bg:kill", req);
  assert.deepEqual(req.got, { killed: true });
  assert.deepEqual(killed, [[-ours.pid, "SIGTERM"]]);
  writeExit(ours.logPath, 143);
  procs.delete(ours.pid);
  t.mock.timers.tick(2000);
  assert.match(h.notices.at(-1).message, new RegExp(`bg ${ours.id} killed \\(SIGTERM\\)`));
  assert.deepEqual(h.sent, [], "a stop the user asked for wakes no one");

  // Ignores SIGTERM: still its wrapper 5 s later, so the group gets SIGKILL.
  h.emit("bg:kill", { id: stubborn.id, reply() {} });
  t.mock.timers.tick(5000);
  assert.deepEqual(killed.slice(1), [[-stubborn.pid, "SIGTERM"], [-stubborn.pid, "SIGKILL"]]);
  procs.delete(stubborn.pid); // gone without a status
  t.mock.timers.tick(2000);
  assert.match(h.notices.at(-1).message, new RegExp(`bg ${stubborn.id} killed \\(SIGKILL\\)`));

  // This one's pid now belongs to a process started later.
  procs.set(reusedLater.pid, { ...procs.get(reusedLater.pid), start: "Sat Nov  7 09:30:00 2026" });
  const late = { id: reusedLater.id, reply: (r) => (late.got = r) };
  h.emit("bg:kill", late);
  assert.deepEqual(late.got, { killed: false });
  t.mock.timers.tick(10_000);
  assert.equal(killed.length, 3, "the process at the reused pid is never signalled");
  assert.match(h.sent.at(-1).message.content, /`npm run watch` ended \(exit unknown\)\n/);
});

test("registry tampering: loose permissions, a symlink, or a log outside the bg dir are ignored", async (t) => {
  const { backgroundTasks } = await mount(t);
  const loose = sid("loose");
  writeRegistry(loose, [liveEntry()], 0o666);
  const linked = sid("linked");
  const target = path.join(dir, `${linked}-target.json`);
  writeFileSync(target, JSON.stringify({ v: 1, sessionId: linked, jobs: [liveEntry()] }), { mode: 0o600 });
  symlinkSync(target, path.join(STATE, `${linked}.json`));
  const elsewhere = sid("elsewhere");
  const entry = liveEntry();
  writeRegistry(elsewhere, [{ ...entry, logPath: path.join(dir, "outside", `${entry.id}.log`) }]);
  const killed = mockKill(t);

  for (const session of [loose, linked, elsewhere]) {
    newProcess();
    const h = await boot(t, backgroundTasks, { session, reason: "startup" });
    t.mock.timers.tick(2000);
    assert.deepEqual(h.list(), [], session);
    assert.deepEqual(h.sent, [], session);
  }
  assert.deepEqual(killed, []);
});

test("a stale instance's SIGKILL escalation never reaches the pid once its job was reaped", async (t) => {
  const session = sid("stale-escalation");
  const h = await mount(t, { session });
  await h.run({ command: "npm run dev", background: true });
  const task = h.children[0];
  await settle();
  await h.shutdown("reload");
  h.goStale();
  const next = await boot(t, h.backgroundTasks, { session, reason: "reload" });
  const killed = mockKill(t);
  next.emit("bg:kill", { id: task.id, reply() {} });
  assert.deepEqual(killed, [[-task.child.pid, "SIGTERM"]]);

  // Reloaded again inside the 5 s: `next` goes stale with its escalation pending.
  await next.shutdown("reload");
  next.goStale();
  const last = await boot(t, h.backgroundTasks, { session, reason: "reload" });
  task.exit(143);
  procs.set(task.child.pid, { start: "Sat Nov  7 09:30:00 2026", args: "/usr/bin/vim notes.txt" });
  t.mock.timers.tick(5000);
  assert.deepEqual(killed, [[-task.child.pid, "SIGTERM"]], "whatever holds the pid now is left alone");
  assert.match(last.notices.at(-1).message, new RegExp(`bg ${task.id} killed \\(SIGTERM\\)`));
  procs.delete(task.child.pid);
});

test("when ps can't tell, a registered job is neither adopted, reported, nor signalled; it stays for the next resume", async (t) => {
  const session = sid("ps-down");
  const entry = liveEntry();
  const file = writeRegistry(session, [entry]);
  psDown.add(entry.pid);
  t.after(() => psDown.delete(entry.pid));
  newProcess();
  const killed = mockKill(t);

  const h = await mount(t, { session });
  t.mock.timers.tick(0);
  assert.deepEqual(h.list(), []);
  assert.deepEqual(h.sent, []);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).jobs.map((job) => job.id), [entry.id]);

  // ps answers again: the next resume adopts it. Then ps fails while it runs.
  psDown.delete(entry.pid);
  await h.shutdown("quit");
  h.goStale();
  newProcess();
  const next = await boot(t, h.backgroundTasks, { session, reason: "resume" });
  assert.deepEqual(next.list().map((job) => [job.id, job.endedAt]), [[entry.id, undefined]]);
  psDown.add(entry.pid);
  const req = { id: entry.id, reply: (r) => (req.got = r) };
  next.emit("bg:kill", req);
  assert.deepEqual(req.got, { killed: false });
  t.mock.timers.tick(30_000); // past the periodic ps check
  await settle();
  assert.deepEqual(killed, []);
  assert.equal(next.list()[0].endedAt, undefined, "still running as far as bg can tell");
  assert.deepEqual(next.sent, []);
});

test("a copy handed over before ps answered keeps the start time the spawning instance records later", async (t) => {
  const session = sid("late-ps");
  const h = await mount(t, { session });
  h.ps.hold();
  await h.run({ command: "npm run dev", background: true });
  const task = h.children[0];
  await h.shutdown("reload");
  h.goStale();
  const next = await boot(t, h.backgroundTasks, { session, reason: "reload" });
  const file = path.join(STATE, `${session}.json`);
  const pidStart = () => JSON.parse(readFileSync(file, "utf8")).jobs[0].pidStart;
  assert.equal(pidStart(), undefined);
  h.ps.release();
  await settle();
  assert.equal(pidStart(), PS_START);

  mockKill(t);
  next.emit("bg:kill", { id: task.id, reply() {} }); // persists next's copy
  assert.equal(pidStart(), PS_START, "a later resume can still verify it");
  task.exit(143);
});

test("a completion forwarded while session_start still checks the registry waits until it returns", async (t) => {
  const h = await mount(t, { session: sid("before-switch") });
  await h.run({ command: "npm run build", background: true });
  const task = h.children[0];
  await settle();
  await h.shutdown("new");
  h.goStale();
  const session = sid("switched");
  writeRegistry(session, [liveEntry()]);

  h.ps.hold();
  const next = instance(h.backgroundTasks, { session });
  t.after(() => next.shutdown());
  const started = next.start("resume");
  task.exit(0);
  assert.deepEqual(next.sent, [], "no turn starts inside session_start");
  h.ps.release();
  await started;
  t.mock.timers.tick(0);
  assert.equal(next.sent.length, 1);
  assert.match(next.sent[0].message.content, new RegExp(`\\[bg ${task.id}\\] .*succeeded`));
});

/** A phone's stop, as Botsun core's adapter sends it. */
function scopedKill(h, id, session, startedAt) {
  const req = { id, session, startedAt, wake: true, accepted: false, reply: (r) => (req.got = r) };
  h.emit("bg:kill", req);
  return req.accepted ? req.got.killed : "refused";
}
const scopedList = (h, session) => {
  let rows;
  h.emit("bg:list", { session, reply: (value) => (rows = value) });
  return rows;
};

test("reused job id across new cannot wake", async (t) => {
  const [before, after] = [sid("before"), sid("after")];
  const h = await mount(t, { session: before });
  await h.run({ command: "npm run dev", background: true });
  const task = h.children[0];
  const { startedAt } = h.list()[0];
  assert.deepEqual(scopedList(h, before).map((j) => [j.id, j.sessionId, j.startedAt]), [[task.id, before, startedAt]]);
  assert.deepEqual(scopedList(h, after), []);
  assert.equal(Object.hasOwn(h.list()[0], "sessionId"), false, "the plain list is as before");
  const killed = mockKill(t);
  for (const args of [[after, startedAt], [undefined, startedAt], [before, startedAt - 1], [before, undefined]]) {
    assert.equal(scopedKill(h, task.id, ...args), "refused", JSON.stringify(args));
  }
  const bare = { id: task.id, startedAt, accepted: false, reply: () => assert.fail("no session given") };
  h.emit("bg:kill", bare);
  assert.equal(bare.accepted, false);

  await h.shutdown("new");
  assert.equal(scopedKill(h, task.id, before, startedAt), "refused", "a session that closed");
  assert.deepEqual(scopedList(h, before), []);
  h.goStale();
  // The next conversation has a job of the same id, still running.
  t.mock.timers.tick(1000);
  const twin = { ...liveEntry({ startedAt: startedAt + 1000 }), id: task.id, logPath: task.logPath, sessionId: after };
  procs.set(twin.pid, { start: PS_START, args: `/bin/sh -c wrapper ${task.logPath}.exit /bin/bash -c npm test` });
  writeRegistry(after, [twin]);
  const next = await boot(t, h.backgroundTasks, { session: after, reason: "new" });
  assert.deepEqual(scopedList(next, after).map((j) => j.id), [task.id]);
  assert.equal(scopedKill(next, task.id, before, startedAt), "refused");
  assert.equal(scopedKill(next, task.id, after, startedAt), "refused", "the finished job's start time");
  assert.deepEqual(killed, []);
  procs.delete(twin.pid);
  writeExit(task.logPath, 0);
  t.mock.timers.tick(60_000);
  assert.ok(next.list()[0].endedAt);
  assert.equal(next.list()[0].killedByUser, false);
  assert.match(next.sent.at(-1)?.message.content ?? "", /succeeded/, "no refused stop marked it");
});

test("a scoped stop that couldn't check the pid says the job still runs", async (t) => {
  const session = sid("scoped-ps-down");
  const entry = liveEntry({ sessionId: session });
  writeRegistry(session, [entry]);
  newProcess();
  const killed = mockKill(t);
  const h = await mount(t, { session });
  assert.equal(scopedList(h, session).length, 1);
  psDown.add(entry.pid);
  t.after(() => psDown.delete(entry.pid));
  const ask = () => {
    const req = { id: entry.id, session, startedAt: entry.startedAt, wake: true, accepted: false, reply: (r) => (req.got = r) };
    h.emit("bg:kill", req);
    return req.got;
  };
  assert.deepEqual(ask(), { killed: false, ended: false });
  assert.deepEqual(killed, []);
  psDown.delete(entry.pid);
  procs.delete(entry.pid);
  assert.deepEqual(ask(), { killed: false, ended: true });
  assert.deepEqual(killed, []);
});

test("a scoped stop takes one job, not its neighbor, and never one still in the foreground", async (t) => {
  const session = sid("exact");
  const h = await mount(t, { session });
  await h.run({ command: "npm run dev", background: true });
  await h.run({ command: "npm run other", background: true });
  const [mine, other] = h.children;
  void h.run({ command: "npm run slow" });
  await settle();
  const front = h.children[2];
  const { startedAt } = h.list()[0];
  const killed = mockKill(t);
  assert.equal(scopedList(h, session).length, 2);
  assert.equal(scopedKill(h, front.id, session, startedAt), "refused");
  assert.equal(scopedKill(h, mine.id, session, startedAt), true);
  assert.deepEqual(killed, [[-mine.child.pid, "SIGTERM"]]);
  mine.exit(null, "SIGTERM");
  assert.equal(scopedKill(h, mine.id, session, startedAt), false, "already ended");
  assert.equal(h.list().find((j) => j.id === other.id).endedAt, undefined);
  assert.equal(h.sent.length, 1, "the model hears it was killed");
});

test("a job of a session without a file is its own, also after a reload, and its id isn't given out again", async (t) => {
  const session = sid("nofile");
  const h = await mount(t);
  h.ctx.sessionManager = { getSessionId: () => session, getSessionFile: () => undefined };
  await h.start("startup");
  await h.run({ command: "npm run dev", background: true });
  const task = h.children[0];
  const { startedAt } = h.list()[0];
  assert.equal(scopedList(h, session).length, 1);
  await h.shutdown("reload");
  h.goStale();
  const next = instance(h.backgroundTasks);
  t.after(() => next.shutdown());
  next.ctx.sessionManager = h.ctx.sessionManager;
  await next.start("reload");
  const killed = mockKill(t);
  assert.equal(scopedKill(next, task.id, session, startedAt), true);
  assert.deepEqual(killed, [[-task.child.pid, "SIGTERM"]]);

  const crypto = (await import("node:crypto")).default;
  const real = crypto.randomBytes;
  let first = true;
  t.mock.method(crypto, "randomBytes", (n, ...rest) => {
    if (n !== 3 || !first) return real(n, ...rest);
    first = false;
    return Buffer.from(task.id, "hex");
  });
  syncBuiltinESMExports();
  await next.run({ command: "npm run next", background: true });
  assert.equal(first, false);
  assert.notEqual(h.children.at(-1).id, task.id);
});
