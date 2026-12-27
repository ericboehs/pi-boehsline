/**
 * Smoke tests for the footer extension.
 *
 * Runs the real extension against stub pi/ctx objects, so it also proves the
 * file loads under Node's type stripping — which is how pi itself loads it.
 *
 *   bin/pi-ext-check            # typecheck + these tests
 *   node --test .pi-agent/test  # tests only (needs .pi-agent/node_modules)
 */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import test, { afterEach } from "node:test";

// Each mount starts an update poll. Shut it down when the test returns, or the
// poll keeps asking mise after the file is done and a stuck child holds node.
const shutdowns = [];
afterEach(async () => {
  await Promise.all(shutdowns.splice(0).map((shutdown) => Promise.resolve(shutdown())));
});

import { VERSION as RUNNING_PI_VERSION } from "@earendil-works/pi-coding-agent";
import footer, {
  CHIP_MODES,
  PI_VERSION_EVENT,
  viewConfig,
  alarmStatuses,
  contextAboveThreshold,
  defaultChipHidden,
  dirLabel,
  displaySessionName,
  readChipDefaults,
  paceMark,
  rateChipShown,
  renderMiniUsage,
  usageChipHidden,
  usagePace,
  gitChipHidden,
  DEFAULT_CHIP_ORDER,
  FOOTER_CHIPS,
  LAYOUT_ROWS,
  formatTimersChip,
  parseTimerStatus,
  renderCursorChip,
  parseCursorStatusText,
  resolveCursorChipFigures,
  readCursorChipStash,
  CURSOR_CHIP_STASH_KEY,
  CURSOR_STATUS_KEY,
  nameTopBorder,
  readFooterConfig,
  topBorderLayout,
  writeFooterConfig,
  worktreeRepo,
} from "../extensions/footer/index.ts";

const PORCELAIN = "A  staged.ts\n M edited.ts\n?? new.ts\n";

// Mounts outside withAgentDir still read footer.json (and write the boot log);
// keep them off the real ~/.pi/agent so hidden chips there can't break tests.
process.env.PI_CODING_AGENT_DIR = mkdtempSync(path.join(tmpdir(), "pi-agent-dir-default-"));
// Most tests check the name at the footer's right end; border mode (the
// default) moves it into the editor and has its own tests.
writeFileSync(path.join(process.env.PI_CODING_AGENT_DIR, "footer.json"), JSON.stringify({ modes: { name: "footer" } }));
// The session-name chip reads ~/.claude/sessions/<pid>.json; a stale file in the
// real home whose pid this process reuses would put a name in every line.
process.env.HOME = mkdtempSync(path.join(tmpdir(), "footer-home-default-"));

/** Run one test against a throwaway agent directory (boot log, settings.json). */
function withAgentDir(fn) {
  const previous = process.env.PI_CODING_AGENT_DIR;
  const dir = mkdtempSync(path.join(tmpdir(), "pi-agent-dir-"));
  process.env.PI_CODING_AGENT_DIR = dir;
  return Promise.resolve(fn(dir)).finally(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  });
}

/** Build the extension, drive session_start, and return a rendering handle. */
// Every mount after the first in a process counts as a /reload, which checks
// the on-disk version straight away. Mark that up front so test order is moot.
globalThis.__piFooterLoaded = true;

async function mount(overrides = {}) {
  const {
    model = { id: "claude-sonnet-5.5", provider: "github-copilot", reasoning: true },
    contextUsage = { tokens: 41234, contextWindow: 1000000, percent: 4 },
    branch = "master",
    sessionName = undefined,
    statuses = new Map(),
    costs = [0.0123, 0.5],
    porcelain = PORCELAIN,
    revList = "0\t0",
    originHead = "origin/master\n",
    gitCode = 0,
  } = overrides;

  let factory;
  let renders = 0;
  const execCalls = [];
  const sent = [];
  const notices = [];
  const widgets = [];
  const guardianRequests = [];
  const eventHandlers = new Map();
  // Mutable so click tests can cycle: setThinkingLevel clamps through
  // overrides.supportedThinking exactly like pi-ai does for a real model.
  let thinkingLevel = overrides.thinkingLevel ?? "high";
  let editorText = overrides.editorText ?? "";

  let editorFactory = overrides.editorFactory;
  const ctx = {
    hasUI: true,
    mode: overrides.mode,
    cwd: overrides.cwd ?? "/Users/someone/Code/github.com/someone/dotfiles",
    model,
    getContextUsage: () => contextUsage,
    modelRegistry: {
      isUsingOAuth: () => overrides.usingOAuth ?? false,
    },
    sessionManager: {
      getSessionId: () => "session",
      getLeafId: () => "leaf",
      getEntryCount: () => costs.length,
      getBranch: () => costs.map((total) => ({ message: { role: "assistant", usage: { cost: { total } } } })),
    },
    ui: {
      setFooter: (f) => { factory = f; },
      setWidget: (key, content) => { widgets.push({ key, content }); },
      notify: (message, level) => { notices.push({ message, level }); },
      getEditorText: () => editorText,
      setEditorText: (text) => { editorText = text; },
      getEditorComponent: () => editorFactory,
      setEditorComponent: (f) => { editorFactory = f; },
      theme: { fg: (_color, text) => `<dim>${text}</dim>` },
    },
  };

  const events = {
    on: (name, handler) => {
      const handlers = eventHandlers.get(name) ?? [];
      handlers.push(handler);
      eventHandlers.set(name, handlers);
    },
    emit: (name, data) => {
      if (
        name === "approval-guardian:set-temporary-bypass" &&
        overrides.guardianEventSupport !== false
      ) {
        guardianRequests.push(data.active);
        data.handled = true;
        events.emit("approval-guardian:temporary-bypass-state", { active: data.active });
        return;
      }
      for (const handler of eventHandlers.get(name) ?? []) handler(data);
    },
  };

  const pi = {
    events,
    exec: async (command, argv, options) => {
      // Past `env` and its settings, `git` and its -c pairs (lib/safe-git.ts): the subcommand on.
      assert.equal(command, "env");
      const args = argv.slice(argv.indexOf("git") + 1);
      while (args[0] === "-c") args.splice(0, 2);
      if (args[0] === "config") return { stdout: "", stderr: "", code: 0, killed: false };
      execCalls.push({ command, args, options });
      const stdout = args[0] === "rev-list" ? revList : args[0] === "symbolic-ref" ? originHead : porcelain;
      const result = { stdout, stderr: "", code: gitCode, killed: false };
      // A test can make git time out (killed) or fail mid-session.
      return overrides.execHook ? { ...result, ...overrides.execHook(args) } : result;
    },
    getThinkingLevel: () => thinkingLevel,
    setThinkingLevel: (level) => {
      thinkingLevel = overrides.supportedThinking
        ? clampThinking(level, overrides.supportedThinking)
        : level;
    },
    getSessionName: () => sessionName,
    getCommands: () => overrides.commands ?? [{ name: "approval-guardian" }],
    sendUserMessage: (text, options) => { sent.push({ text, options }); },
    registerCommand: (name, options) => { pi.commands[name] = options; },
    on: (name, handler) => { pi.handlers[name] = handler; },
    commands: {},
    handlers: {},
  };

  const previousEntry = process.argv[1];
  const previousExecPath = process.execPath;
  const previousPath = process.env.PATH;
  if (overrides.updateInstalled) {
    const root = mkdtempSync(path.join(tmpdir(), "footer-pi-version-"));
    const { to, layout = "argv" } = overrides.updateInstalled;
    // No real pi or mise: only what each layout puts on PATH (git stays reachable).
    const isolatedPath = (...dirs) => [...dirs, "/usr/bin", "/bin"].join(":");
    const pkgJson = (version) => JSON.stringify({ name: "@earendil-works/pi-coding-agent", version });
    // mise's aube layout: node_modules/.bin/pi is a shim script beside a
    // node_modules/@earendil-works/pi-coding-agent package.
    const aubeInstall = (version) => {
      const modules = path.join(root, version, "node_modules");
      const bin = path.join(modules, ".bin", "pi");
      const pkg = path.join(modules, "@earendil-works", "pi-coding-agent", "package.json");
      mkdirSync(path.dirname(bin), { recursive: true });
      mkdirSync(path.dirname(pkg), { recursive: true });
      writeFileSync(bin, "#!/bin/sh\n", { mode: 0o755 });
      writeFileSync(pkg, pkgJson(version));
      return bin;
    };
    process.argv[1] = path.join(root, "removed", "dist", "bundle", "cli.js");
    // A fake mise whose pin points at `bin`.
    const fakeMise = (bin) => {
      const miseDir = path.join(root, "mise-bin");
      mkdirSync(miseDir, { recursive: true });
      writeFileSync(
        path.join(miseDir, "mise"),
        `#!/bin/sh\n[ "$1 $2" = "which pi" ] && echo ${JSON.stringify(bin)}\n`,
        { mode: 0o755 },
      );
      return miseDir;
    };
    // A real running entrypoint inside `pkgDir`, whose package.json says `version`.
    const runningFrom = (pkgDir, version) => {
      const entry = path.join(pkgDir, "dist", "bundle", "cli.js");
      mkdirSync(path.dirname(entry), { recursive: true });
      writeFileSync(entry, "");
      writeFileSync(path.join(pkgDir, "package.json"), pkgJson(version));
      process.argv[1] = entry;
    };
    if (layout === "fork") {
      // ~/.pi/agent/bin/pi runs a source checkout's dist/cli.js, rebuilt in
      // place, while mise still pins an older pi that this process never runs.
      runningFrom(path.join(root, "pi", "packages", "coding-agent"), to);
      process.env.PATH = isolatedPath(fakeMise(aubeInstall("0.0.1")));
    } else if (layout === "mise-argv") {
      // Running from a versioned mise install: the entrypoint still names the
      // old version, so mise has to be asked where the pin moved.
      runningFrom(path.join(root, "mise", "installs", "pi", "0.0.1"), "0.0.1");
      process.env.PATH = isolatedPath(fakeMise(aubeInstall(to)));
    } else if (layout === "path") {
      process.env.PATH = isolatedPath(path.dirname(aubeInstall(to)));
    } else if (layout === "mise") {
      // The process's own PATH still names its old versioned install first;
      // only mise knows the pin moved on.
      const oldBin = aubeInstall("0.0.1");
      const newBin = aubeInstall(to);
      const miseDir = path.join(root, "mise-bin");
      mkdirSync(miseDir, { recursive: true });
      writeFileSync(
        path.join(miseDir, "mise"),
        `#!/bin/sh\n[ "$1 $2" = "which pi" ] && echo ${JSON.stringify(newBin)}\n`,
        { mode: 0o755 },
      );
      process.env.PATH = isolatedPath(path.dirname(oldBin), miseDir);
    } else if (layout === "node-prefix") {
      process.env.PATH = isolatedPath();
      process.execPath = path.join(root, "bin", "node");
      const pkg = path.join(root, "lib", "node_modules", "@earendil-works", "pi-coding-agent", "package.json");
      mkdirSync(path.dirname(pkg), { recursive: true });
      writeFileSync(pkg, pkgJson(to));
    } else {
      // pi started by path: walk up from dist/bundle/cli.js to the package.
      process.env.PATH = isolatedPath();
      const entry = path.join(root, "dist", "bundle", "cli.js");
      mkdirSync(path.dirname(entry), { recursive: true });
      writeFileSync(entry, "");
      writeFileSync(path.join(root, "package.json"), pkgJson(to));
      process.argv[1] = entry;
    }
  }
  shutdowns.push(() => pi.handlers.session_shutdown?.({}, ctx));
  try {
    overrides.beforeLoad?.(pi);
    footer(pi);
    await pi.handlers.session_start(overrides.sessionStart ?? {}, ctx);
  } finally {
    process.argv[1] = previousEntry;
    process.execPath = previousExecPath;
    if (overrides.updateInstalled) {
      process.env.PATH = previousPath;
    }
  }

  const component = factory(
    { requestRender: () => { renders += 1; }, mode: "fullscreen" },
    {
      fg: (color, text) => (color === "dim" ? `\x1B[2m${text}\x1B[22m` : text),
      appearance: overrides.appearance ?? "dark",
    },
    {
      getGitBranch: () => branch,
      getExtensionStatuses: () => statuses,
      onBranchChange: () => () => {},
    },
  );

  return {
    component,
    editorFactory: () => editorFactory,
    events: pi.events,
    execCalls,
    sent,
    notices,
    widgets,
    guardianRequests,
    ctx,
    /** Run a registered slash command with the same ctx pi would pass. */
    run: (name, args = "") => pi.commands[name].handler(args, ctx),
    /** A command's argument completions for the typed prefix. */
    complete: (name, prefix) => pi.commands[name].getArgumentCompletions?.(prefix),
    /** Fire the input event, as pi does when something is submitted. */
    input: (event = { source: "interactive", text: "hi" }) => pi.handlers.input(event, ctx),
    startSession: (event = {}) => pi.handlers.session_start(event, ctx),
    /** Fire a session event registered with pi.on (message_start, ...). */
    fire: (name, event) => pi.handlers[name](event, ctx),
    renderCount: () => renders,
    /** Render once with ANSI stripped. */
    plain: (width = 120) => component.render(width).map(strip),
    /** Render once, keeping ANSI. */
    raw: (width = 120) => component.render(width),
    /** Render, let the async git refresh land, then render again. */
    settled: async (width = 120) => {
      component.render(width);
      await new Promise((resolve) => setTimeout(resolve, 50));
      return component.render(width).map(strip);
    },
    thinking: () => thinkingLevel,
    editor: () => editorText,
    /** Click a footer cell in fullscreen local coordinates (renders first to publish zones). */
    click: (x, y, width = 120, mods = {}) => {
      component.render(width);
      return component.handleMouse({ button: "left", type: "click", x, y, ...mods });
    },
  };
}

function strip(text) {
  return text.replace(new RegExp(String.raw`\x1B\[[0-9;]*m`, "g"), "");
}

/** pi-ai's thinking ladder, for emulating setThinkingLevel's clamp in click tests. */
const THINK_ORDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** Mirror pi-ai's clampThinkingLevel: upward from the request, then downward. */
function clampThinking(requested, supported) {
  if (supported.includes(requested)) return requested;
  const at = THINK_ORDER.indexOf(requested);
  if (at === -1) return supported[0];
  for (let i = at; i < THINK_ORDER.length; i++) {
    if (supported.includes(THINK_ORDER[i])) return THINK_ORDER[i];
  }
  for (let i = at - 1; i >= 0; i--) {
    if (supported.includes(THINK_ORDER[i])) return THINK_ORDER[i];
  }
  return supported[0];
}

test("renders the full line once git has settled", async () => {
  const ui = await mount();
  assert.equal((await ui.settled())[0], "dotfiles master* gh sonn hi 41/1m");
});

/** Drive one streamed reply: turn_start, ttft wait, deltas over `ms`, message_end. */
async function streamReply(ui, clock, { ttft = 1_000, ms = 1_000, chars = 400, output }) {
  await ui.fire("turn_start", { type: "turn_start", turnIndex: 0, timestamp: clock.now });
  await ui.fire("message_start", { message: { role: "assistant", usage: { output: 0 } } });
  clock.now += ttft;
  const delta = (text) => ui.fire("message_update", {
    message: { role: "assistant", usage: { output: 0 } },
    assistantMessageEvent: { type: "text_delta", delta: text },
  });
  await delta("");
  clock.now += ms;
  await delta("x".repeat(chars));
  await ui.fire("message_end", { message: { role: "assistant", usage: { output } } });
}

test("tk/s chip: bare live estimate while streaming, exact rate after message_end", async (t) => {
  const clock = { now: 1_000_000 };
  t.mock.method(Date, "now", () => clock.now);
  const ui = await mount();
  assert.ok(!/ \d+$/.test(ui.plain()[0]));
  await ui.fire("turn_start", {});
  await ui.fire("message_start", { message: { role: "assistant", usage: { output: 0 } } });
  clock.now += 3_100;
  const message = { role: "assistant", usage: { output: 0 } };
  // *_start events are not tokens and do not stop the TTFT clock.
  await ui.fire("message_update", { message, assistantMessageEvent: { type: "text_start" } });
  await ui.fire("message_update", { message, assistantMessageEvent: { type: "text_delta", delta: "hi" } });
  clock.now += 1_000;
  // 400 chars ≈ 100 tokens over 1s at the uncalibrated chars/4.
  await ui.fire("message_update", { message, assistantMessageEvent: { type: "text_delta", delta: "x".repeat(398) } });
  assert.match(ui.raw()[0], /\x1B\[2m\x1B\[38;2;148;226;213m100\x1B\[39m\x1B\[22m$/);
  clock.now += 1_000;
  // The rate runs from the first token: 85 tokens over 2s, TTFT excluded, rounded.
  await ui.fire("message_end", { message: { role: "assistant", usage: { output: 85 } } });
  assert.ok(ui.plain()[0].endsWith(" 43"));
  ui.click(ui.plain()[0].length - 1, 0);
  assert.ok(ui.plain()[0].endsWith(" 3.1s 43tk/s"));
  ui.click(ui.plain()[0].length - 1, 0);
  assert.ok(ui.plain()[0].endsWith(" 43"));
  // Non-assistant messages leave the figure alone.
  await ui.fire("message_start", { message: { role: "user" } });
  await ui.fire("message_end", { message: { role: "user" } });
  assert.ok(ui.plain()[0].endsWith(" 43"));
});

test("tk/s chip: a buffered burst falls back to the whole-request window", async (t) => {
  const clock = { now: 1_000_000 };
  t.mock.method(Date, "now", () => clock.now);
  const ui = await mount();
  await ui.fire("turn_start", {});
  // The endpoint buffers, then dumps the whole reply at once: 1.3s of silence.
  clock.now += 1_300;
  const message = { role: "assistant", usage: { output: 0 } };
  await ui.fire("message_start", { message });
  await ui.fire("message_update", { message, assistantMessageEvent: { type: "text_delta", delta: "x".repeat(400) } });
  // Every remaining delta lands within a few ms — the burst window.
  clock.now += 11;
  await ui.fire("message_end", { message: { role: "assistant", usage: { output: 130 } } });
  // 130 tokens over the whole request (1.311s), not the 11ms burst, which would read as ~12,000.
  assert.ok(ui.plain()[0].endsWith(" 99"), ui.plain()[0]);
  ui.click(ui.plain()[0].length - 1, 0);
  // The leading figure is still the real TTFT: turn start → first delta.
  assert.ok(ui.plain()[0].endsWith(" 1.3s 99tk/s"), ui.plain()[0]);
});

test("rateChipShown: 'after Ns' needs the running turn, or the last one, to reach N", () => {
  assert.equal(rateChipShown(undefined, { active: false }), true);
  assert.equal(rateChipShown("always", { active: true, elapsedMs: 0 }), true);
  assert.equal(rateChipShown("after 5s", { active: true, elapsedMs: 4_999 }), false);
  assert.equal(rateChipShown("after 5s", { active: true, elapsedMs: 5_000 }), true);
  assert.equal(rateChipShown("after 5s", { active: false, lastTurnMs: 6_000 }), true);
  assert.equal(rateChipShown("after 5s", { active: false, lastTurnMs: 2_000 }), false);
  assert.equal(rateChipShown("after 30s", { active: false }), false, "no turn yet");
  assert.equal(rateChipShown("after 2s", { active: true, elapsedMs: 2_500, lastTurnMs: 100 }), true, "the running turn decides");
});

test("with 'after 5s', a slow turn shows the counter past 5s and keeps its rate; a fast turn hides it", async (t) => {
  await withAgentDir(async (dir) => {
    writeFileSync(path.join(dir, "footer.json"), JSON.stringify({ rateWhen: "after 5s" }));
    const clock = { now: 1_000_000 };
    t.mock.method(Date, "now", () => clock.now);
    const ui = await mount();
    const end = () => ui.plain()[0].split(" ").at(-1);

    await ui.fire("turn_start", {});
    await ui.fire("message_start", { message: { role: "assistant", usage: { output: 0 } } });
    clock.now += 1_000;
    assert.equal(end(), "41/1m", "1s in: no counter yet");
    clock.now += 5_000;
    assert.equal(end(), "6.0s", "past 5s: the counter appears");
    const message = { role: "assistant", usage: { output: 0 } };
    await ui.fire("message_update", { message, assistantMessageEvent: { type: "text_delta", delta: "x" } });
    clock.now += 1_000;
    await ui.fire("message_end", { message: { role: "assistant", usage: { output: 50 } } });
    assert.equal(end(), "50", "a 7s turn keeps its rate");

    await streamReply(ui, clock, { ttft: 1_000, ms: 1_000, output: 100 });
    assert.equal(end(), "41/1m", "a 2s turn hides it, rather than leaving the slow turn's rate up");
  });
});

test("tk/s live estimate calibrates to the provider's tokens-per-char", async (t) => {
  const clock = { now: 1_000_000 };
  t.mock.method(Date, "now", () => clock.now);
  const ui = await mount();
  // Summarized thinking: 400 streamed chars, but 200 tokens billed.
  await streamReply(ui, clock, { output: 200 });
  assert.ok(ui.plain()[0].endsWith(" 200"));
  // Next reply streams the same way: live reads 0.375 tokens/char (half-way
  // from chars/4 toward the observed 0.5), not the old chars/4 guess.
  await ui.fire("turn_start", {});
  await ui.fire("message_start", { message: { role: "assistant", usage: { output: 0 } } });
  const message = { role: "assistant", usage: { output: 0 } };
  await ui.fire("message_update", { message, assistantMessageEvent: { type: "text_delta", delta: "" } });
  // Until the first live figure, the previous rate dims rather than reading as current.
  assert.match(ui.raw()[0], /\x1B\[2m\x1B\[38;2;249;226;175m200\x1B\[39m\x1B\[22m$/);
  clock.now += 1_000;
  await ui.fire("message_update", { message, assistantMessageEvent: { type: "text_delta", delta: "x".repeat(400) } });
  assert.match(ui.raw()[0], /\x1B\[2m\x1B\[38;2;148;226;213m150\x1B\[39m\x1B\[22m$/);
});

test("tk/s colors reward speed only, in Catppuccin Mocha or Latte by theme", async (t) => {
  const clock = { now: 1_000_000 };
  t.mock.method(Date, "now", () => clock.now);
  const sgr = (hex) => {
    const v = Number.parseInt(hex.slice(1), 16);
    return `38;2;${(v >> 16) & 255};${(v >> 8) & 255};${v & 255}`;
  };
  // [tk/s, Mocha, Latte]: overlay0, green, teal, yellow, peach, pink, mauve.
  const cases = [
    [49, "#6c7086", "#9ca0b0"], [50, "#a6e3a1", "#40a02b"], [100, "#94e2d5", "#179299"],
    [200, "#f9e2af", "#df8e1d"], [400, "#fab387", "#fe640b"], [700, "#f5c2e7", "#ea76cb"],
    [1_000, "#cba6f7", "#8839ef"],
  ];
  for (const [appearance, column] of [["dark", 1], ["light", 2]]) {
    const ui = await mount({ appearance });
    for (const row of cases) {
      const output = row[0];
      await streamReply(ui, clock, { output });
      assert.ok(ui.raw()[0].endsWith(`\x1B[${sgr(row[column])}m${output}\x1B[39m`), `${appearance} ${output} tk/s`);
    }
  }
});

test("tk/s chip counts the TTFT up, dim, until the first token", async (t) => {
  const clock = { now: 1_000_000 };
  t.mock.method(Date, "now", () => clock.now);
  const ui = await mount();
  await ui.fire("turn_start", {});
  clock.now += 1_234;
  assert.match(ui.raw()[0], /\x1B\[2m1\.2s\x1B\[22m$/);
  clock.now += 900;
  assert.ok(ui.plain()[0].endsWith(" 2.1s"));
  // The provider's stream opening is not a token: still waiting.
  await ui.fire("message_start", { message: { role: "assistant", usage: { output: 0 } } });
  assert.ok(ui.plain()[0].endsWith(" 2.1s"));
  const message = { role: "assistant", usage: { output: 0 } };
  await ui.fire("message_update", { message, assistantMessageEvent: { type: "text_delta", delta: "x" } });
  assert.ok(!ui.plain()[0].endsWith("s"));
  clock.now += 1_000;
  await ui.fire("message_end", { message: { role: "assistant", usage: { output: 99 } } });
  ui.click(ui.plain()[0].length - 1, 0);
  assert.ok(ui.plain()[0].endsWith(" 2.1s 99tk/s"));
  // Detailed mode keeps the previous rate, faint, beside the ticking TTFT.
  await ui.fire("turn_start", {});
  clock.now += 500;
  assert.ok(ui.plain()[0].endsWith(" 0.5s 99tk/s"));
  assert.match(ui.raw()[0], /\x1B\[2m0\.5s\x1B\[22m \x1B\[2m\x1B\[38;2;[\d;]+m99tk\/s/);
  // An agent that ends without a reply (abort before the first token) stops the counter.
  await ui.fire("agent_end", {});
  assert.ok(ui.plain()[0].endsWith(" 2.1s 99tk/s"));
});

test("tk/s state resets on session change and model switch", async (t) => {
  const clock = { now: 1_000_000 };
  t.mock.method(Date, "now", () => clock.now);
  const ui = await mount();
  await streamReply(ui, clock, { output: 99 });
  ui.click(ui.plain()[0].length - 1, 0);
  assert.ok(ui.plain()[0].endsWith(" 1.0s 99tk/s"));
  await ui.startSession();
  assert.ok(!ui.plain()[0].includes("tk/s"));
  await streamReply(ui, clock, { output: 99 });
  assert.ok(ui.plain()[0].endsWith(" 99"));
  await ui.fire("model_select", {});
  assert.ok(!ui.plain()[0].endsWith(" 99"));
});

test("first render omits git and repaints when the refresh lands", async () => {
  const ui = await mount();
  assert.equal(ui.plain()[0], "dotfiles master gh sonn hi 41/1m");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(ui.renderCount(), 1, "should repaint exactly once when git arrives");
});

test("git runs one porcelain + one rev-list + one origin/HEAD lookup per refresh, cached for 5s", async () => {
  const ui = await mount();
  await ui.settled();
  ui.plain();
  ui.plain();
  assert.equal(ui.execCalls.length, 3);
  assert.deepEqual(ui.execCalls.map((call) => call.args[0]).sort(), ["rev-list", "status", "symbolic-ref"]);
  assert.deepEqual(
    ui.execCalls.find((call) => call.args[0] === "status").args,
    ["status", "--ignore-submodules=dirty", "--porcelain=v1", "--ignore-submodules=dirty"],
  );
});

test("a git status that times out keeps the last state instead of dropping the dirty marker", async () => {
  let timeOut = false;
  const ui = await mount({ execHook: () => (timeOut ? { stdout: "", code: null, killed: true } : {}) });
  assert.match((await ui.settled())[0], /^dotfiles master\* /);
  timeOut = true;
  const realNow = Date.now;
  Date.now = () => realNow() + 6_000; // past the 5s cache
  try {
    await ui.settled();
    assert.ok(ui.execCalls.length > 3, "refreshed");
    assert.match(ui.plain()[0], /^dotfiles master\* /, "still dirty, not a bare branch");
  } finally {
    Date.now = realNow;
  }
});

test("a ! command expedites git: the chip catches up within ~0.5s instead of 5s", async (t) => {
  let porcelain = "";
  const ui = await mount({ execHook: (args) => (args[0] === "status" ? { stdout: porcelain } : {}) });
  assert.match((await ui.settled())[0], /^dotfiles master gh /, "clean");
  porcelain = " M README.md\n"; // `!echo >> README.md` changed the tree
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.match((await ui.settled())[0], /^dotfiles master gh /, "without a ! command, the 5s cache holds");

  const renders = ui.renderCount();
  assert.equal(await ui.fire("user_bash", { type: "user_bash", command: "echo >> README.md", excludeFromContext: false, cwd: "/x" }), undefined, "never handles the command");
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.ok(ui.renderCount() > renders, "the ticker repaints while expedited");
  assert.match((await ui.settled())[0], /^dotfiles master\* gh /, "dirty right after the command");
  await ui.fire("session_shutdown", {}); // stops the ticker
});

test("non-repo directories drop the git segments", async () => {
  const ui = await mount({ branch: null, gitCode: 128, porcelain: "" });
  assert.equal((await ui.settled())[0], "dotfiles gh sonn hi 41/1m");
});

test("dirty marker: any change earns a single '*' glued to the branch", async () => {
  const cases = [
    ["A  staged.ts\n M edited.ts\n?? new.ts\n", "master*"],
    [" M edited.ts\n M other.ts\n", "master*"],
    ["?? new.ts\n", "master*"],
    ["A  staged.ts\n", "master*"],
    ["UU conflict.ts\n", "master*"],
    ["", "master"],
  ];
  for (const [porcelain, expected] of cases) {
    const ui = await mount({ porcelain });
    const branchSegment = (await ui.settled())[0].split(" ")[1];
    assert.equal(branchSegment, expected, JSON.stringify(porcelain));
  }
});

test("p10k-style arrows, unnumbered, cyan, dropped when in sync", async () => {
  const cases = [
    ["0\t0", "master*"],
    ["0\t2", "master* ⇡"],
    ["3\t0", "master* ⇣"],
    ["3\t2", "master* ⇣⇡"],
    // No upstream / detached HEAD: rev-list prints nothing usable.
    ["", "master*"],
  ];
  for (const [revList, expected] of cases) {
    const ui = await mount({ revList });
    const line = (await ui.settled())[0];
    assert.ok(line.includes(expected), `${revList} -> ${expected} in ${line}`);
  }
  // Arrows are cyan (36) while the branch stays magenta (35), as in ~/.p10k.zsh.
  const diverged = await mount({ revList: "3\t2" });
  diverged.raw();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.match(diverged.raw()[0], /\x1B\[35mmaster\*\x1B\[39m \x1B\[36m⇣⇡\x1B\[39m/);
});

test("provider aliases", async () => {
  const cases = [
    ["openrouter", "or"],
    ["github-copilot", "gh"],
    ["openai-codex", "o"],
    ["openai", "o"],
    ["opencode-go", "oc"],
    ["xai", "x"],
    ["baseten", "b10"],
    ["cerebras", "cb"],
    ["anthropic", "a"],
    ["omlx", "omlx"],
  ];
  for (const [provider, expected] of cases) {
    const ui = await mount({ model: { id: "x", provider, reasoning: false } });
    assert.equal(ui.plain()[0].split(" ")[2], expected, provider);
  }
});

test("model aliases are lowercased, unknown ids pass through", async () => {
  const cases = [
    ["gpt-6.1-sol", "sol"],
    ["gpt-6-sol", "sol"],
    ["gpt-5.6-sol", "gpt-5.6-sol"],
    ["gpt-6-astra", "astra"],
    ["gpt-7-astra", "gpt-7-astra"],
    ["gpt-5.6-luna", "luna"],
    ["gpt-5.6-terra", "terra"],
    ["claude-opus-5", "opus-5"],
    ["moonshotai/Kimi-K3", "k3"],
    ["deepseek-ai/DeepSeek-V4-Pro-0813", "ds v4-pro"],
    ["deepseek-ai/DeepSeek-V4-Flash-0731", "ds v4-flash"],
    ["deepseek-ai/DeepSeek-V4.1-Flash", "ds4.1f"],
    ["deepseek/deepseek-v4.1-flash", "ds4.1f"],
    ["deepseek-v4.1-flash", "ds4.1f"],
    ["zai-org/GLM-5.3-Flash", "glm-5.3f"],
    ["z-ai/glm-5.3-flash", "glm-5.3f"],
    ["z-ai/glm-5.3-flash@preset/ox-alpha", "glm-5.3f"],
    ["glm-5.3-flash", "glm-5.3f"],
    ["Qwen3.8-27B-4bit", "3.8-27b"],
    ["Qwen3.6-35B-A3B-UD-MLX-4bit", "3.6-35b-a3b"],
    ["Ornith-1.5-35B-A3B-MLX-4bit", "orn-1.5"],
    ["gpt-5.2-codex", "gpt-5.2-codex"],
    ["GLM-4.6", "GLM-4.6"],
    ["space-bunny-free", "🪐🐰"],
    ["space-bunny", "🪐🐰"],
    ["cat-jam-free", "🐱🎵"],
    ["cat-jam", "🐱🎵"],
  ];
  for (const [id, expected] of cases) {
    const ui = await mount({ model: { id, provider: "omlx", reasoning: false } });
    // "dir branch provider model ..." — the alias may contain a space ("ds v4-pro").
    const rest = ui.plain()[0].split(" ").slice(3).join(" ");
    assert.ok(rest.startsWith(`${expected} `), `${id} -> ${rest}`);
  }
});

test("provider-specific model aliases are pinned to exact releases", async () => {
  for (const [model, expected] of [
    [{ id: "claude-opus-5", provider: "github-copilot", reasoning: true }, "opus-5"],
    [{ id: "claude-opus-6", provider: "github-copilot", reasoning: true }, "opus-6"],
    [{ id: "claude-opus-5", provider: "anthropic", reasoning: true }, "opus-5"],
    [{ id: "claude-opus-6", provider: "anthropic", reasoning: true }, "opus-6"],
    [{ id: "claude-sonnet-5.5", provider: "github-copilot", reasoning: true }, "sonn"],
    [{ id: "claude-sonnet-5", provider: "github-copilot", reasoning: true }, "sonnet-5"],
    [{ id: "anthropic/claude-sonnet-5.5", provider: "openrouter", reasoning: true }, "anthropic/claude-sonnet-5.5"],
    [{ id: "gpt-6.1-sol", provider: "openai-codex", reasoning: true }, "sol"],
    [{ id: "gpt-6-sol", provider: "openai-codex", reasoning: true }, "sol"],
    [{ id: "gpt-5.6-sol", provider: "openai-codex", reasoning: true }, "gpt-5.6-sol"],
    [{ id: "gpt-7-sol", provider: "openai-codex", reasoning: true }, "gpt-7-sol"],
    [{ id: "gpt-6-astra", provider: "openai-codex", reasoning: true }, "astra"],
    [{ id: "gpt-7-astra", provider: "openai-codex", reasoning: true }, "gpt-7-astra"],
    [{ id: "grok-4.6", provider: "xai", reasoning: true }, "grok-4.6"],
    [{ id: "grok-5", provider: "xai", reasoning: true }, "grok-5"],
    [{ id: "glm-5.3-flash", provider: "ollama", reasoning: true }, "glm-5.3f"],
  ]) {
    const ui = await mount({ model });
    const rest = ui.plain()[0].split(" ").slice(3).join(" ");
    assert.ok(rest.startsWith(`${expected} `), `${model.provider}/${model.id} -> ${rest}`);
  }
});

test("each provider's flagship shows as the provider letter alone, still click-to-cycle", async () => {
  for (const [model, expected] of [
    [{ id: "claude-opus-5-6", provider: "anthropic", reasoning: true }, "a hi"],
    [{ id: "grok-4.7", provider: "xai", reasoning: true }, "x hi"],
    // Other releases, and the same id on another provider, keep the model chip.
    [{ id: "claude-opus-5.5", provider: "github-copilot", reasoning: true }, "gh opus-5.5 hi"],
    [{ id: "claude-opus-5-5", provider: "anthropic", reasoning: true }, "a opus-5-5 hi"],
    [{ id: "claude-opus-5", provider: "anthropic", reasoning: true }, "a opus-5 hi"],
    [{ id: "grok-4.6", provider: "xai", reasoning: true }, "x grok-4.6 hi"],
  ]) {
    const ui = await mount({ model });
    const line = ui.plain()[0];
    assert.ok(line.includes(` ${expected} `), `${model.provider}/${model.id} -> ${line}`);
  }
  const ui = await mount({ model: { id: "grok-4.7", provider: "xai", reasoning: true } });
  assert.deepEqual(ui.click(ui.plain()[0].indexOf(" x ") + 1, 0), { handled: true }, "provider chip cycles models");
});

test("thinking levels are abbreviated, and hidden for non-reasoning models", async () => {
  const cases = [
    ["off", "off"],
    ["minimal", "min"],
    ["low", "lo"],
    ["medium", "med"],
    ["high", "hi"],
    ["xhigh", "xhi"],
    ["max", "max"],
  ];
  for (const [level, expected] of cases) {
    const ui = await mount({ thinkingLevel: level });
    assert.equal(ui.plain()[0].split(" ")[4], expected, level);
  }
  const plain = await mount({
    model: { id: "claude-opus-5", provider: "github-copilot", reasoning: false },
  });
  assert.equal(plain.plain()[0].split(" ")[1], "master");
});

/** Start column of the thinking chip (5th space-separated part) on a one-row footer. */
function thinkingX(ui, width = 120) {
  const line = ui.plain(width)[0];
  return line.split(" ").slice(0, 4).join(" ").length + 1;
}

const FULL_THINKING = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
// Muse-style: the provider maps no xhigh/max levels, so pi clamps those away.
const MUSE_THINKING = ["off", "minimal", "low", "medium", "high"];

test("clicking the thinking chip steps forward one supported level", async () => {
  const ui = await mount({ supportedThinking: FULL_THINKING });
  assert.deepEqual(ui.click(thinkingX(ui), 0), { handled: true });
  assert.equal(ui.thinking(), "xhigh");
  assert.match(ui.notices.at(-1).message, /high → xhigh/);
});

test("clicking empty footer space handles nothing", async () => {
  const ui = await mount({ supportedThinking: FULL_THINKING });
  assert.equal(ui.click(100, 0), undefined);
  assert.equal(ui.thinking(), "high", "no level change");
});

test("clicking thinking skips levels the model lacks instead of sticking", async () => {
  // high → xhigh used to clamp straight back to high, sticking forever.
  // Now the walk continues past xhigh, max and off to minimal.
  const ui = await mount({ supportedThinking: MUSE_THINKING });
  ui.click(thinkingX(ui), 0);
  assert.equal(ui.thinking(), "minimal");
  assert.match(ui.notices.at(-1).message, /high → minimal/);
});

test("clicking thinking wraps max to the lowest on-level, never off", async () => {
  const ui = await mount({ supportedThinking: FULL_THINKING, thinkingLevel: "max" });
  ui.click(thinkingX(ui), 0);
  assert.equal(ui.thinking(), "minimal");
  assert.match(ui.notices.at(-1).message, /max → minimal/);
});

test("clicking the dir chip toggles basename and full path", async () => {
  const ui = await mount();
  assert.equal(ui.plain()[0].split(" ")[0], "dotfiles");
  assert.deepEqual(ui.click(2, 0), { handled: true });
  assert.ok(
    ui.plain()[0].startsWith("/Users/someone/Code/github.com/someone/dotfiles"),
    ui.plain()[0],
  );
  assert.deepEqual(ui.click(2, 0), { handled: true });
  assert.equal(ui.plain()[0].split(" ")[0], "dotfiles");
});

/** Start column of the context chip (6th space-separated part) on a one-row footer. */
function contextX(ui, width = 120) {
  const line = ui.plain(width)[0];
  return line.split(" ").slice(0, 5).join(" ").length + 1;
}

test("clicking the context chip toggles tokens and percent", async () => {
  const ui = await mount();
  assert.match(ui.plain()[0], /41\/1m/);
  assert.deepEqual(ui.click(contextX(ui), 0), { handled: true });
  assert.match(ui.plain()[0], / 4%$/);
  assert.deepEqual(ui.click(contextX(ui), 0), { handled: true });
  assert.match(ui.plain()[0], /41\/1m/);
});

test("cost formatting and subscription providers", async () => {
  const billableModel = { id: "gpt-5.4", provider: "openai", reasoning: true };
  const cheap = await mount({ costs: [0.0123], model: billableModel });
  assert.match(cheap.plain()[0], /\$0\.0123$/);

  const pricey = await mount({ costs: [1.5, 2.25], model: billableModel });
  assert.match(pricey.plain()[0], /\$3\.75$/);

  for (const provider of ["openai-codex", "github-copilot", "cerebras"]) {
    const ui = await mount({ model: { id: "claude-opus-5", provider, reasoning: true } });
    assert.doesNotMatch(ui.plain()[0], /\$/, provider);
  }

  const xaiKey = await mount({ model: { id: "grok-4.6", provider: "xai", reasoning: true } });
  assert.match(xaiKey.plain()[0], /\$/, "xAI API keys still have a dollar cost");

  const xaiOAuth = await mount({
    model: { id: "grok-4.6", provider: "xai", reasoning: true },
    usingOAuth: true,
  });
  assert.doesNotMatch(xaiOAuth.plain()[0], /\$/, "SuperGrok OAuth hides cost");

  const anthropicKey = await mount({ model: { id: "claude-opus-5-5", provider: "anthropic", reasoning: true } });
  assert.match(anthropicKey.plain()[0], /\$/, "Anthropic API keys still have a dollar cost");

  const anthropicOAuth = await mount({
    model: { id: "claude-opus-5-5", provider: "anthropic", reasoning: true },
    usingOAuth: true,
  });
  assert.doesNotMatch(anthropicOAuth.plain()[0], /\$/, "Claude Pro/Max OAuth hides cost");

  // Free preview on a paid provider: the model, not the provider, hides cost.
  const freePreview = await mount({
    model: { id: "space-bunny-free", provider: "opencode", reasoning: true },
  });
  assert.doesNotMatch(freePreview.plain()[0], /\$/, "free OpenCode model hides cost");

  const catJam = await mount({
    model: { id: "cat-jam-free", provider: "opencode", reasoning: true },
  });
  assert.doesNotMatch(catJam.plain()[0], /\$/, "Cat Jam Free hides cost");

  const opencodePaid = await mount({
    model: { id: "glm-5.3", provider: "opencode", reasoning: true },
  });
  assert.match(opencodePaid.plain()[0], /\$0\.5123$/, "paid OpenCode models still show cost");
});

test("context colors escalate at 70% and 90%", async () => {
  const shade = async (tokens) => {
    const ui = await mount({ contextUsage: { tokens, contextWindow: 100, percent: 0 } });
    // The context-length segment is the colored run immediately before the "/".
    return /\x1B\[(\d+)m[^\x1B]+\x1B\[39m\//.exec(ui.raw()[0])?.[1];
  };
  assert.equal(await shade(10), "36", "cyan under 70%");
  assert.equal(await shade(75), "33", "yellow at 70%");
  assert.equal(await shade(95), "31", "red at 90%");
});

test("usage chips color by pace in compact and long forms", async () => {
  const shade = async (key, status, form) => {
    const ui = await mount({ statuses: new Map([[key, status]]) });
    let target = status.slice(status.indexOf(": ") + 2);
    if (form === "long") {
      const line = ui.plain()[0];
      ui.click(line.lastIndexOf(target), 0);
      target = status;
    }
    const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`\x1B\\[([0-9;]+)m${escaped}\x1B\\[39m`).exec(ui.raw()[0])?.[1];
  };
  for (const key of ["codex-window", "copilot-window", "grok-window", "cerebras-window", "claude-window"]) {
    for (const form of ["compact", "long"]) {
      // 2.1/7D is 30% elapsed: color follows points ahead of pace.
      assert.equal(await shade(key, "2.1/7D: 18%", form), "90", `${key} ${form} gray when behind pace`);
      assert.equal(await shade(key, "2.1/7D: 38%", form), "33", `${key} ${form} yellow when >5 ahead`);
      assert.equal(await shade(key, "2.1/7D: 45%", form), "38;5;208", `${key} ${form} orange when >10 ahead`);
      assert.equal(await shade(key, "2.1/7D: 55%", form), "31", `${key} ${form} red when >20 ahead`);
      assert.equal(await shade(key, "4.8/5H: \u21bb3:45p", form), "31", `${key} ${form} red at limit reset`);
    }
  }
});

test("Copilot workday windows (W) pace-color and keep the allowance in compact form", async () => {
  // 11/20W is 55% elapsed: 59% is 4 ahead (gray), 70% is 15 ahead (orange).
  let ui = await mount({ statuses: new Map([["copilot-window", "11/20W: 59% ↓3.9%/d"]]) });
  assert.match(ui.plain()[0], /59% 3\.9%\/d$/, "compact drops the window, keeps the allowance (an older ↓ stripped)");
  assert.match(ui.raw()[0], /\x1B\[90m59% 3\.9%\/d\x1B\[39m/);
  ui = await mount({ statuses: new Map([["copilot-window", "11/20W: 70% ↓3.3%/d"]]) });
  assert.match(ui.raw()[0], /\x1B\[38;5;208m70% 3\.3%\/d\x1B\[39m/);
});

test("Copilot OOO days read from footer.json and expire with the month", async () => {
  await withAgentDir(async (dir) => {
    const now = new Date().toISOString();
    writeFileSync(path.join(dir, "footer.json"), JSON.stringify({ copilotOoo: "2", copilotOooSetAt: now }));
    assert.equal(readFooterConfig().copilotOoo, "2");
    assert.equal(readFooterConfig().copilotOooSetAt, now);
    writeFileSync(path.join(dir, "footer.json"), JSON.stringify({ copilotOoo: "2", copilotOooSetAt: "2020-01-15T00:00:00Z" }));
    assert.equal(readFooterConfig().copilotOoo, undefined, "set in an earlier cycle");
    writeFileSync(path.join(dir, "footer.json"), JSON.stringify({ copilotOoo: "99" }));
    assert.equal(readFooterConfig().copilotOoo, undefined, "out of range");
  });
});

test("the worktree chip names the main repo in a linked worktree, and nothing elsewhere", async () => {
  const { execFileSync } = await import("node:child_process");
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "footer-wt-")));
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: "ignore", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });

  // A real worktree, and a folder inside it.
  const main = path.join(root, "webapp");
  mkdirSync(main);
  git(main, "init", "-q");
  git(main, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init");
  git(main, "worktree", "add", "-q", path.join(root, "webapp-feature"), "-b", "feature");
  assert.equal(worktreeRepo(path.join(root, "webapp-feature")), "webapp");
  mkdirSync(path.join(root, "webapp-feature", "docs"));
  assert.equal(worktreeRepo(path.join(root, "webapp-feature", "docs")), "webapp", "from a subfolder too");
  assert.equal(worktreeRepo(main), undefined, "the main checkout");
  assert.equal(worktreeRepo(root), undefined, "not a repo");

  // A bare repo's worktree, with a relative gitdir.
  mkdirSync(path.join(root, "app.git", "worktrees", "wt"), { recursive: true });
  writeFileSync(path.join(root, "app.git", "worktrees", "wt", "commondir"), "../..\n");
  mkdirSync(path.join(root, "wt"));
  writeFileSync(path.join(root, "wt", ".git"), "gitdir: ../app.git/worktrees/wt\n");
  assert.equal(worktreeRepo(path.join(root, "wt")), "app");

  // A submodule's .git file points into modules/, with no commondir.
  mkdirSync(path.join(main, ".git", "modules", "lib"), { recursive: true });
  mkdirSync(path.join(main, "lib"));
  writeFileSync(path.join(main, "lib", ".git"), "gitdir: ../.git/modules/lib\n");
  assert.equal(worktreeRepo(path.join(main, "lib")), undefined, "a submodule is not a worktree");
});

test("a worktree named for its branch says the name once", async () => {
  const { execFileSync } = await import("node:child_process");
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "footer-wtname-")));
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: "ignore", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
  const main = path.join(root, "webapp");
  mkdirSync(main);
  git(main, "init", "-q");
  git(main, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init");
  git(main, "worktree", "add", "-q", path.join(root, "feature"), "-b", "feature");
  git(main, "worktree", "add", "-q", path.join(root, "webapp-other"), "-b", "other");

  const same = await mount({ cwd: path.join(root, "feature"), branch: "feature", porcelain: "" });
  assert.match((await same.settled())[0], /^⎇ webapp feature /, "directory dropped: the branch names it");
  const differs = await mount({ cwd: path.join(root, "webapp-other"), branch: "other", porcelain: "" });
  assert.match((await differs.settled())[0], /^webapp-other ⎇ webapp other /, "a different directory stays");
  const mainCheckout = await mount({ cwd: main, branch: "webapp", porcelain: "" });
  assert.match((await mainCheckout.settled())[0], /^webapp webapp /, "only in a linked worktree");
});

test("a session named for its directory says the name once", async () => {
  const cwd = "/Users/someone/Code/aosmith-water-heater";
  const same = await mount({ cwd, sessionName: "aosmith-water-heater" });
  const line = (await same.settled())[0];
  assert.doesNotMatch(line, /^aosmith-water-heater /, "directory dropped: the name says it");
  assert.match(line, / aosmith-water-heater$/, "the name still shows");
  const differs = await mount({ cwd, sessionName: "heater-fix" });
  assert.match((await differs.settled())[0], /^aosmith-water-heater .* heater-fix$/, "a different name keeps the directory");
  await withAgentDir(async (dir) => {
    writeFileSync(path.join(dir, "footer.json"), JSON.stringify({ hidden: ["name"] }));
    const hidden = await mount({ cwd, sessionName: "aosmith-water-heater" });
    assert.match((await hidden.settled())[0], /^aosmith-water-heater /, "a hidden name keeps the directory");
  });
});

test("a chip added since footer.json was saved lands after its default predecessor", () => {
  withAgentDir((dir) => {
    // An order saved before the worktree chip existed, with dir moved last.
    const saved = DEFAULT_CHIP_ORDER.filter((id) => id !== "worktree" && id !== "dir").concat("dir");
    writeFileSync(path.join(dir, "footer.json"), JSON.stringify({ order: saved }));
    const order = readFooterConfig().order;
    assert.deepEqual(order.slice(-2), ["dir", "worktree"]);
    assert.equal(order.length, DEFAULT_CHIP_ORDER.length);
  });
});

test("the dir chip: ~ at home, names from dirNames ('' hides), basename elsewhere", () => {
  const home = homedir();
  const names = { "~/Code/dotfiles": ".", "~/Documents/Wiki/": "", "/opt/work": "work" };
  assert.equal(dirLabel(home, false), "~");
  assert.equal(dirLabel(`${home}/`, false), "~");
  assert.equal(dirLabel(`${home}/Code/app`, false), "app");
  assert.equal(dirLabel(`${home}/Code/dotfiles`, false, names), ".");
  assert.equal(dirLabel(`${home}/Documents/Wiki`, false, names), "", "a trailing slash in the key still matches");
  assert.equal(dirLabel(`${home}/Documents/Wiki/daily`, false, names), "daily", "exact directory only");
  assert.equal(dirLabel("/opt/work", false, names), "work");
  assert.equal(dirLabel(`${home}/Code/dotfiles`, true, names), "~/Code/dotfiles", "full path ignores names");
  assert.equal(dirLabel(home, true), "~");
});

test("chip defaults come from settings.json, a project's .pi/settings.json first, thinking falling back to medium", async () => {
  await withAgentDir(async (dir) => {
    const project = mkdtempSync(path.join(tmpdir(), "footer-project-"));
    assert.deepEqual(readChipDefaults(project, true), { provider: undefined, model: undefined, thinking: "medium" }, "no settings at all");
    writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ defaultProvider: "github-copilot", defaultModel: "claude-opus-5.5", defaultThinkingLevel: "high" }));
    assert.deepEqual(readChipDefaults(project, true), { provider: "github-copilot", model: "claude-opus-5.5", thinking: "high" });
    mkdirSync(path.join(project, ".pi"));
    writeFileSync(path.join(project, ".pi", "settings.json"), JSON.stringify({ defaultModel: "gpt-6" }));
    assert.deepEqual(readChipDefaults(project, true), { provider: "github-copilot", model: "gpt-6", thinking: "high" }, "project overrides per key");
    assert.equal(readChipDefaults(project, false).model, "claude-opus-5.5", "an untrusted folder's settings aren't pi's either");
    writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ defaultThinkingLevel: "xhigh", modelThinkingLevels: { "a/x": "medium", "b/y": "low", "c/z": 3 } }));
    writeFileSync(path.join(project, ".pi", "settings.json"), JSON.stringify({ modelThinkingLevels: { "b/y": "high" } }));
    assert.deepEqual(readChipDefaults(project, true).modelThinking, { "a/x": "medium", "b/y": "high" }, "per-model levels merge, project first");
    writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ defaultProvider: "github-copilot", defaultModel: "claude-opus-5.5", defaultThinkingLevel: "high" }));
    writeFileSync(path.join(project, ".pi", "settings.json"), "{ half-written");
    assert.equal(readChipDefaults(project, true).model, "claude-opus-5.5", "a broken project file contributes nothing");
  });
});

test("'unless default' hides provider, model and thinking only while they match", () => {
  const defaults = { provider: "github-copilot", model: "claude-opus-5.5", thinking: "medium" };
  const on = { provider: "github-copilot", model: "claude-opus-5.5", thinking: "medium" };
  for (const chip of ["provider", "model", "thinking"]) {
    assert.equal(defaultChipHidden(chip, "unless default", on, defaults), true, chip);
    assert.equal(defaultChipHidden(chip, "always", on, defaults), false, `${chip}: always`);
    assert.equal(defaultChipHidden(chip, undefined, on, defaults), false, `${chip}: unset`);
  }
  assert.equal(defaultChipHidden("provider", "unless default", { ...on, provider: "openrouter" }, defaults), false);
  assert.equal(defaultChipHidden("model", "unless default", { ...on, model: "gpt-6" }, defaults), false);
  assert.equal(defaultChipHidden("model", "unless default", { ...on, provider: "openrouter" }, defaults), false, "same id on another provider is another route");
  assert.equal(defaultChipHidden("thinking", "unless default", { ...on, thinking: "high" }, defaults), false);
  const perModel = { ...defaults, thinking: "xhigh", modelThinking: { "github-copilot/claude-opus-5.5": "medium" } };
  assert.equal(defaultChipHidden("thinking", "unless default", on, perModel), true, "the model's own level beats defaultThinkingLevel");
  assert.equal(defaultChipHidden("thinking", "unless default", { ...on, thinking: "xhigh" }, perModel), false);
  assert.equal(defaultChipHidden("thinking", "unless default", { ...on, model: "gpt-6", thinking: "xhigh" }, perModel), true, "other models use the global default");
  assert.equal(defaultChipHidden("provider", "unless default", on, { thinking: "medium" }), false, "no default provider: always shown");
  assert.equal(defaultChipHidden("model", "unless default", on, { thinking: "medium" }), false, "no default model: always shown");
  const perProvider = { ...defaults, defaultModels: { "opencode-go": "deepseek-v4.1-flash" } };
  const ds = { provider: "opencode-go", model: "deepseek-v4.1-flash", thinking: "max" };
  assert.equal(defaultChipHidden("model", "unless default", ds, perProvider), true, "footer.json's provider default");
  assert.equal(defaultChipHidden("model", "always", ds, perProvider), false, "the condition still governs it");
  assert.equal(defaultChipHidden("model", "unless default", { ...ds, provider: "inco" }, perProvider), false, "the same id on another provider is another route");
  assert.equal(defaultChipHidden("model", "unless default", { ...ds, model: "glm-5.3" }, perProvider), false, "another model on that provider");
  assert.equal(defaultChipHidden("model", "unless default", { provider: "opencode-go" }, perProvider), false, "no model: nothing to hide");
});

test("defaultModels hides the model chip for a provider's everyday model, under 'unless default'", async () => {
  await withAgentDir(async (dir) => {
    writeFileSync(path.join(dir, "footer.json"), JSON.stringify({
      modelWhen: "unless default",
      defaultModels: { "opencode-go": "deepseek-v4.1-flash" },
    }));
    const onDefault = await mount({ model: { id: "deepseek-v4.1-flash", provider: "opencode-go", reasoning: true }, thinkingLevel: "max" });
    assert.equal((await onDefault.settled())[0], "dotfiles master* oc max 41/1m");
    // The same id elsewhere and another model on the provider keep the chip.
    const elsewhere = await mount({ model: { id: "deepseek-v4.1-flash", provider: "inco", reasoning: true }, thinkingLevel: "max" });
    assert.ok((await elsewhere.settled())[0].includes(" inco ds4.1f max "));
    const sibling = await mount({ model: { id: "glm-5.3", provider: "opencode-go", reasoning: true }, thinkingLevel: "max" });
    assert.ok((await sibling.settled())[0].includes(" oc glm-5.3 max "));
  });
});

test("defaultModels survives a /footer save; non-string entries are dropped", async () => {
  await withAgentDir(async (dir) => {
    writeFileSync(path.join(dir, "footer.json"), JSON.stringify({ defaultModels: { "opencode-go": "deepseek-v4.1-flash", "xai": 3 } }));
    const config = readFooterConfig();
    assert.deepEqual(config.defaultModels, { "opencode-go": "deepseek-v4.1-flash" });
    config.hidden.add("rate");
    writeFooterConfig(config);
    const saved = JSON.parse(readFileSync(path.join(dir, "footer.json"), "utf8"));
    assert.deepEqual(saved.defaultModels, { "opencode-go": "deepseek-v4.1-flash" });
    assert.deepEqual(saved.hidden, ["rate"]);
  });
});

test("with 'unless default' saved, the footer drops provider/model/thinking at their defaults and shows them once they differ", async () => {
  await withAgentDir(async (dir) => {
    writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ defaultProvider: "github-copilot", defaultModel: "claude-sonnet-5.5", defaultThinkingLevel: "high" }));
    writeFileSync(path.join(dir, "footer.json"), JSON.stringify({ providerWhen: "unless default", modelWhen: "unless default", thinkingWhen: "unless default" }));
    const atDefault = await mount();
    await atDefault.settled();
    assert.equal(atDefault.plain()[0], "dotfiles master* 41/1m");
    const elsewhere = await mount({ model: { id: "gpt-6", provider: "openai-codex", reasoning: true }, thinkingLevel: "low" });
    await elsewhere.settled();
    assert.match(elsewhere.plain()[0], /^dotfiles master\* \S+ \S+ lo 41\/1m$/, "every one differs, so all three show");
  });
});

test("/footer lists the 'unless default' rows indented under provider, model and thinking", async () => {
  await withAgentDir(async () => {
    const ui = await mount();
    const shown = (await openChecklist(ui)).render(140).map(strip);
    for (const [chip, label] of [["Provider", "Provider condition"], ["Model", "Model condition"], ["Thinking", "Thinking condition"]]) {
      const at = shown.findIndex((line) => new RegExp(`^(→ |  )${chip} {2,}`).test(line));
      assert.match(shown[at + 1], new RegExp(`^ {4}${label}\\s+always`), chip);
    }
  });
});

test("dirNames survives a /footer save; non-string names are dropped", async () => {
  await withAgentDir(async (dir) => {
    writeFileSync(path.join(dir, "footer.json"), JSON.stringify({ dirNames: { "~/a": ".", "~/b": "", "~/c": 3 } }));
    const config = readFooterConfig();
    assert.deepEqual(config.dirNames, { "~/a": ".", "~/b": "" });
    config.hidden.add("rate");
    writeFooterConfig(config);
    const saved = JSON.parse(readFileSync(path.join(dir, "footer.json"), "utf8"));
    assert.deepEqual(saved.dirNames, { "~/a": ".", "~/b": "" });
    assert.deepEqual(saved.hidden, ["rate"]);
  });
});

test("/footer's Copilot OOO row sits under Rate limits, emits the change and saves its stamp", async () => {
  await withAgentDir(async (dir) => {
    const ui = await mount();
    const seen = [];
    ui.events.on("footer:copilot-ooo", (data) => seen.push(data));
    const list = await openChecklist(ui);
    const shown = list.render(140).map(strip);
    const at = shown.findIndex((line) => /^\s*(→ )?Rate limits/.test(line));
    assert.match(shown[at + 1], /^ {4}Usage condition\s+always/);
    assert.match(shown[at + 2], /^ {4}Usage pace\s+off/);
    assert.match(shown[at + 3], /^ {4}Copilot OOO days\s+0/);
    const selected = () => list.render(140).map(strip).find((line) => line.startsWith("→"));
    for (let i = 0; i < 30 && !/Copilot OOO/.test(selected()); i += 1) list.handleInput("j");
    list.handleInput("\r"); // 0 → 1
    assert.equal(seen.length, 1);
    assert.equal(seen[0].days, 1);
    assert.ok(Number.isFinite(Date.parse(seen[0].setAt)));
    list.handleInput("\x1bs");
    const saved = JSON.parse(readFileSync(path.join(dir, "footer.json"), "utf8"));
    assert.equal(saved.copilotOoo, "1");
    assert.equal(saved.copilotOooSetAt, seen[0].setAt);
    list.handleInput("\x1b");
  });
});

test("usagePace: a limit wins, then the most-ahead window; anything unreadable is unknown", () => {
  assert.deepEqual(usagePace("1.0/5H: 4% 3.5/7D: 70%"), { worst: 70 - 50, letter: "w" });
  // The letter names the worst window's span: h under a day, d under a week,
  // w under a month, m beyond (opencode's 5h/7d/1m → h/w/m).
  assert.deepEqual(usagePace("1.0/5H: 30% 3.5/7D: 20%"), { worst: 10, letter: "h" });
  assert.deepEqual(usagePace("0.5/1D: 90% 1/7D: 20%"), { worst: 40, letter: "d" });
  // One window (Copilot, Grok, Cerebras): nothing to tell apart, no letter.
  assert.deepEqual(usagePace("3.5/7D: 55%"), { worst: 55 - 50 });
  assert.ok(Math.abs(usagePace("12.1/20.2W: 61.4% ↓4.3%/d").worst - (61.4 - (12.1 / 20.2) * 100)) < 1e-9);
  assert.deepEqual(usagePace("1.0/5H: 4% 3.5/7D: 100% ↻2h"), { limit: true });
  assert.deepEqual(usagePace("$1.20 (11%)"), { unknown: true });
  assert.deepEqual(usagePace(""), { unknown: true });
});

test("usageChipHidden: on pace is within ±5; 'when > N ahead' shows only past N; limits and unknowns always show", () => {
  const at = (worst) => ({ worst });
  assert.equal(usageChipHidden(undefined, at(0)), false);
  assert.equal(usageChipHidden("always", at(0)), false);
  assert.equal(usageChipHidden("unless on pace", at(5)), true);
  assert.equal(usageChipHidden("unless on pace", at(-5)), true);
  assert.equal(usageChipHidden("unless on pace", at(5.1)), false, "ahead: slow down");
  assert.equal(usageChipHidden("unless on pace", at(-5.1)), false, "behind: speed up");
  assert.equal(usageChipHidden("when > 10 ahead", at(10)), true);
  assert.equal(usageChipHidden("when > 10 ahead", at(10.1)), false);
  assert.equal(usageChipHidden("when > 10 ahead", at(-30)), true, "far behind is not ahead");
  assert.equal(usageChipHidden("when > 20 ahead", at(15)), true);
  for (const when of ["unless on pace", "when > 20 ahead"]) {
    assert.equal(usageChipHidden(when, { limit: true }), false, `${when}: limit`);
    assert.equal(usageChipHidden(when, { unknown: true }), false, `${when}: unknown`);
  }
});

test("mini: ↓ on the slow-down ladder, ↑ on a green one, nothing on pace", () => {
  // 3.5/7D is 50% elapsed: percent - 50 is the pace.
  const chip = (percent) => `3.5/7D: ${percent}%`;
  assert.equal(renderMiniUsage(chip(53)), "", "on pace");
  assert.equal(renderMiniUsage(chip(47)), "", "on pace, a little behind");
  assert.equal(renderMiniUsage(chip(58)), "\x1b[33m↓\x1b[39m", ">5 ahead: yellow");
  assert.equal(renderMiniUsage(chip(65)), "\x1b[38;5;208m↓\x1b[39m", ">10 ahead: orange");
  assert.equal(renderMiniUsage(chip(75)), "\x1b[31m↓\x1b[39m", ">20 ahead: red");
  assert.equal(renderMiniUsage(`${chip(40)} ↻3h`), "\x1b[31m↓\x1b[39m", "at a limit: red");
  assert.equal(renderMiniUsage(chip(42)), "\x1b[32m↑\x1b[39m", ">5 behind: green");
  assert.equal(renderMiniUsage(chip(35)), "\x1b[92m↑\x1b[39m", ">10 behind: bright green");
  assert.equal(renderMiniUsage(chip(20)), "\x1b[1;92m↑\x1b[22;39m", ">20 behind: bold green");
  assert.equal(renderMiniUsage("1.0/5H: 30% 3.5/7D: 20%"), "\x1b[33m↓h\x1b[39m", "worst window: 5h is 10 ahead, so slow down despite the week being 30 behind — and the letter names it");
  assert.equal(renderMiniUsage("$1.20 (11%)"), undefined, "unreadable: the caller falls back to compact");
});

test("mini renders just the arrow; the Usage condition hides compact on pace; a click cycles compact → detailed → mini", async () => {
  await withAgentDir(async (dir) => {
    // 12.1/20.2W is ~59.9% elapsed: 75% is ~15 ahead (orange), 60% is on pace.
    const ahead = new Map([["copilot-window", "12.1/20.2W: 75% 1.2%/d"]]);
    const onPace = new Map([["copilot-window", "12.1/20.2W: 60% 4.3%/d"]]);

    writeFileSync(path.join(dir, "footer.json"), JSON.stringify({ modes: { usage: "mini" } }));
    const mini = await mount({ statuses: ahead });
    assert.match(mini.plain()[0], / ↓$/);
    assert.match(mini.raw()[0], /\x1b\[38;5;208m↓\x1b\[39m/);
    assert.doesNotMatch((await mount({ statuses: onPace })).plain()[0], /↓|↑|%/, "on pace: mini shows nothing");

    writeFileSync(path.join(dir, "footer.json"), JSON.stringify({ usageWhen: "unless on pace" }));
    assert.doesNotMatch((await mount({ statuses: onPace })).plain()[0], /60%/, "compact hidden on pace");
    const shown = await mount({ statuses: ahead });
    assert.match(shown.plain()[0], / 75% 1\.2%\/d$/, "compact shown when ahead");

    writeFileSync(path.join(dir, "footer.json"), JSON.stringify({}));
    const ui = await mount({ statuses: ahead });
    const x = () => ui.plain()[0].lastIndexOf(" ") + 1;
    assert.match(ui.plain()[0], / 75% 1\.2%\/d$/, "compact by default");
    ui.click(ui.plain()[0].indexOf("75%"), 0);
    assert.match(ui.plain()[0], / 12\.1\/20\.2W: 75% 1\.2%\/d$/, "detailed");
    ui.click(ui.plain()[0].indexOf("12.1"), 0);
    assert.match(ui.plain()[0], / ↓$/, "mini");
    ui.click(x(), 0);
    assert.match(ui.plain()[0], / 75% 1\.2%\/d$/, "back to compact");
  });
});

test("paceMark: ↓N ahead, ↑N behind, rounded, colored on the two ladders, nothing within ±5", () => {
  assert.equal(paceMark(5), "");
  assert.equal(paceMark(-5), "");
  assert.equal(paceMark(7.6), "\x1b[33m↓8\x1b[39m");
  assert.equal(paceMark(15), "\x1b[38;5;208m↓15\x1b[39m");
  assert.equal(paceMark(25), "\x1b[31m↓25\x1b[39m");
  assert.equal(paceMark(-8), "\x1b[32m↑8\x1b[39m");
  assert.equal(paceMark(-12.4), "\x1b[92m↑12\x1b[39m");
  assert.equal(paceMark(-30), "\x1b[1;92m↑30\x1b[22;39m");
  assert.equal(paceMark(8, false), "\x1b[33m↓\x1b[39m", "without points: the bare arrow");
  assert.equal(paceMark(7.6, true, "w"), "\x1b[33m↓8w\x1b[39m", "the letter names the window's span");
  assert.equal(paceMark(-12.4, true, "m"), "\x1b[92m↑12m\x1b[39m");
  assert.equal(paceMark(8, false, "h"), "\x1b[33m↓h\x1b[39m", "the bare arrow still carries the letter");
});

test("Usage pace on: each window's mark follows its %, in compact, detailed and mini", async () => {
  await withAgentDir(async (dir) => {
    // 5H: 70% elapsed, 4% used → 66 behind. 7D: ~14.3% elapsed, 22% used → ~8 ahead.
    const codex = new Map([["codex-window", "3.5/5H: 4% 1/7D: 22%"]]);
    // 12.1/20.2W ≈ 59.9% elapsed: 75% is ~15 ahead; 60% is on pace.
    const copilot = new Map([["copilot-window", "12.1/20.2W: 75% 1.2%/d"]]);
    const onPace = new Map([["copilot-window", "12.1/20.2W: 60% 4.3%/d"]]);

    writeFileSync(path.join(dir, "footer.json"), JSON.stringify({ usagePace: "on" }));
    let ui = await mount({ statuses: codex });
    assert.match(ui.plain()[0], / 4%↑66h\/22%↓8w$/, "compact, per window, each naming its span");
    assert.match(ui.raw()[0], /\x1b\[1;92m↑66h\x1b\[22;39m/, "66 behind: bold green");
    assert.match(ui.raw()[0], /\x1b\[33m22%\x1b\[39m\x1b\[33m↓8w\x1b\[39m/, "the % keeps its pace color, the mark its own");
    ui = await mount({ statuses: copilot });
    assert.match(ui.plain()[0], / 75%↓15 1\.2%\/d$/, "Copilot: the mark sits after the %, before the allowance");
    ui = await mount({ statuses: onPace });
    assert.match(ui.plain()[0], / 60% 4\.3%\/d$/, "on pace: no mark");

    writeFileSync(path.join(dir, "footer.json"), JSON.stringify({ usagePace: "on", modes: { usage: "detailed" } }));
    ui = await mount({ statuses: codex });
    assert.match(ui.plain()[0], / 3\.5\/5H: 4%↑66h 1\/7D: 22%↓8w$/, "detailed, per window");

    writeFileSync(path.join(dir, "footer.json"), JSON.stringify({ usagePace: "on", modes: { usage: "mini" } }));
    ui = await mount({ statuses: copilot });
    assert.match(ui.plain()[0], / ↓15$/, "mini gets points with pace on");

    writeFileSync(path.join(dir, "footer.json"), JSON.stringify({}));
    ui = await mount({ statuses: codex });
    assert.match(ui.plain()[0], / 4%\/22%$/, "pace off (the default): no marks");
  });
});

test("an announced extra Codex reset: the week's color, mark and time follow it until it passes", async () => {
  const hour = 3_600_000;
  const startAt = Date.now() - 3.2 * hour;
  const publish = (at) => {
    globalThis.__piCodexScheduledReset = {
      windows: [{ label: "week", percent: 14, resets_at: new Date(startAt + 7 * 24 * hour).toISOString() }],
      scheduledReset: { at, until: Date.now() + hour },
    };
  };
  const chip = { statuses: new Map([["codex-window", "0.1/7D: 14%"]]) };
  try {
    let ui = await mount(chip);
    assert.match(ui.raw()[0], /\x1B\[38;5;208m14%\x1B/, "12 ahead of the week: orange");
    publish(startAt + 25.6 * hour);
    ui = await mount(chip);
    assert.match(ui.plain()[0], / 14% (\w+ )?\d+:\d\d[ap]\*$/);
    assert.match(ui.raw()[0], /\x1B\[90m14% /, "on pace for the announced one: gray");
    ui = await mount({ statuses: new Map([["grok-window", "0.1/7D: 14%"]]) });
    assert.match(ui.plain()[0], / 14%$/, "only Codex");
    publish(Date.now() - 1);
    ui = await mount(chip);
    assert.match(ui.plain()[0], / 14%$/, "passed: the weekly numbers again");
    assert.match(ui.raw()[0], /\x1B\[38;5;208m14%\x1B/);
  } finally {
    delete globalThis.__piCodexScheduledReset;
  }
});

test("legacy trailing !s are stripped and still color by pace", async () => {
  const ui = await mount({ statuses: new Map([["codex-window", "2.1/7D: 55%!!!"]]) });
  // Compact by default: just the percent, no bangs, still red (>20 ahead).
  assert.match(ui.plain()[0], /55%(?!\!)/);
  assert.doesNotMatch(ui.plain()[0], /!/);
  assert.match(ui.raw()[0], /\x1B\[31m55%\x1B\[39m/);
});

test("provider usage defaults compact and cycles to long, mini and back", async () => {
  const long = "3.5/5H: 4% 1/7D: 22%";
  const ui = await mount({ statuses: new Map([["codex-window", long]]) });
  let line = ui.plain()[0];
  assert.match(line, /4%\/22%$/);

  assert.deepEqual(ui.click(line.indexOf("4%/22%") + 1, 0), { handled: true });
  line = ui.plain()[0];
  assert.match(line, /3\.5\/5H: 4% 1\/7D: 22%$/);

  assert.deepEqual(ui.click(line.indexOf("3.5/5H") + 1, 0), { handled: true });
  line = ui.plain()[0];
  assert.match(line, / ↓w$/, "mini: the week is ~8 ahead, and the letter says so");

  assert.deepEqual(ui.click(line.lastIndexOf("↓"), 0), { handled: true });
  assert.match(ui.plain()[0], /4%\/22%$/);
});

test("short provider usage preserves each window's pace color", async () => {
  const ui = await mount({
    statuses: new Map([["codex-window", "3.5/5H: 4% 1/7D: 22%"]]),
  });
  assert.match(
    ui.raw()[0],
    /\x1B\[90m4%\x1B\[39m\x1B\[90m\/\x1B\[39m\x1B\[33m22%\x1B\[39m/,
  );
});

test("provider usage form resets to compact on session change", async () => {
  const long = "3.5/5H: 4% 1/7D: 22%";
  const ui = await mount({ statuses: new Map([["codex-window", long]]) });
  let line = ui.plain()[0];
  ui.click(line.indexOf("4%/22%") + 1, 0);
  assert.match(ui.plain()[0], /3\.5\/5H: 4% 1\/7D: 22%$/);
  await ui.startSession();
  assert.match(ui.plain()[0], /4%\/22%$/);
});

/* -------------------------------------------------- budget usage cost chip */

/** Set a usage-chip stash (provider-usage.ts's globalThis contract), cleared after. */
function withUsageChip(key, value, resetMs) {
  globalThis[key] = {
    value,
    fetchedAt: Date.now(),
    ...(resetMs !== undefined ? { resetMs } : {}),
  };
  return () => { delete globalThis[key]; };
}

const OLLAMA_MODEL = { id: "glm-5.3-flash", provider: "ollama", reasoning: true };

const OLLAMA_TOTAL = "$6.75 / $60.00 (11%)";

test("the ollama usage chip defaults to its percent-only form", async () => {
  // Reset in an hour → ~all of the billing month elapsed, so 11% used is behind pace.
  const restore = withUsageChip("__piOllamaUsage", OLLAMA_TOTAL, Date.now() + 60 * 60 * 1000);
  try {
    const ui = await mount({ model: OLLAMA_MODEL });
    assert.match(ui.plain()[0], / 11%$/);
    assert.match(ui.raw()[0], /\x1B\[90m11%\x1B\[39m$/, "pace-colored like the window chips");
  } finally {
    restore();
  }
});

test("the ollama usage chip colors by budget pace", async () => {
  // Reset 40 days out → cycle start is after now, elapsed clamps to 0, so pace = used%.
  const justStarted = Date.now() + 40 * 86_400_000;
  const shade = async (value, form) => {
    const restore = withUsageChip("__piOllamaUsage", value, justStarted);
    try {
      const ui = await mount({ model: OLLAMA_MODEL });
      const tail = /\((\d+(?:\.\d+)?%)\)$/.exec(value)?.[1];
      let target = tail;
      if (form === "long") {
        const line = ui.plain()[0];
        ui.click(line.indexOf(tail) + 1, 0);
        target = value;
      }
      const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return new RegExp(`\x1B\\[([0-9;]+)m${escaped}\x1B\\[39m`).exec(ui.raw()[0])?.[1];
    } finally {
      restore();
    }
  };
  for (const form of ["compact", "long"]) {
    assert.equal(await shade("$2.40 / $60.00 (4%)", form), "90", `${form} gray when behind pace`);
    assert.equal(await shade("$4.80 / $60.00 (8%)", form), "33", `${form} yellow when >5 ahead`);
    assert.equal(await shade("$9.00 / $60.00 (15%)", form), "38;5;208", `${form} orange when >10 ahead`);
    assert.equal(await shade("$15.00 / $60.00 (25%)", form), "31", `${form} red when >20 ahead`);
  }
});

test("clicking the ollama usage chip toggles to the dollar total and back", async () => {
  const restore = withUsageChip("__piOllamaUsage", OLLAMA_TOTAL);
  try {
    const ui = await mount({ model: OLLAMA_MODEL });
    assert.match(ui.plain()[0], /11%$/);

    let line = ui.plain()[0];
    assert.deepEqual(ui.click(line.indexOf("11%") + 1, 0), { handled: true });
    line = ui.plain()[0];
    assert.match(line, /\$6\.75 \/ \$60\.00 \(11%\)$/);

    assert.deepEqual(ui.click(line.indexOf("$6.75") + 1, 0), { handled: true });
    assert.match(ui.plain()[0], /11%$/);
  } finally {
    restore();
  }
});

test("the cost-chip form resets to percent-only on session change", async () => {
  const restore = withUsageChip("__piOllamaUsage", OLLAMA_TOTAL);
  try {
    const ui = await mount({ model: OLLAMA_MODEL });
    const line = ui.plain()[0];
    ui.click(line.indexOf("11%") + 1, 0);
    assert.match(ui.plain()[0], /\$6\.75 \/ \$60\.00 \(11%\)$/);
    await ui.startSession();
    assert.match(ui.plain()[0], /11%$/);
  } finally {
    restore();
  }
});

test("a usage chip without a percent tail keeps its full form when toggled", async () => {
  const restore = withUsageChip("__piBasetenUsage", "$12.34");
  try {
    const ui = await mount({ model: { id: "x", provider: "baseten", reasoning: false } });
    assert.match(ui.plain()[0], /\$12\.34$/);
    const line = ui.plain()[0];
    ui.click(line.indexOf("$12.34") + 1, 0);
    assert.match(ui.plain()[0], /\$12\.34$/, "no percent to compact to");
  } finally {
    restore();
  }
});

test("API spend replaces session cost but never the Claude subscription chip", async () => {
  for (const [provider, stash] of [["openai", "__piOpenAiApiUsage"], ["anthropic", "__piAnthropicApiUsage"], ["fireworks", "__piFireworksUsage"]]) {
    const restore = withUsageChip(stash, "$12.34");
    try {
      const model = { id: "test", provider, reasoning: false };
      assert.match((await mount({ model })).plain()[0], /\$12\.34$/);
      if (provider === "anthropic") {
        assert.doesNotMatch((await mount({ model, usingOAuth: true })).plain()[0], /\$/);
      }
    } finally {
      restore();
    }
  }
});

test("the session-cost chip stays glance-only", async () => {
  const ui = await mount({
    model: { id: "gpt-5.4", provider: "openai", reasoning: true },
    costs: [3.75],
  });
  const line = ui.plain()[0];
  assert.match(line, /\$3\.75$/);
  assert.equal(ui.click(line.indexOf("$3.75") + 1, 0), undefined);
});

test("unknown context tokens render as ?", async () => {
  const ui = await mount({ contextUsage: { tokens: null, contextWindow: 200000, percent: null } });
  assert.match(ui.plain()[0], /\?\/200k$/);
});

test("session name is right-aligned and statuses split inline vs status row", async () => {
  const ui = await mount({
    sessionName: "footer-work",
    statuses: new Map([
      ["codex-window", "codex 12%"],
      ["copilot-window", "copilot 40%"],
      ["grok-window", "2.1/7D: 18%"],
      ["turn-timer", "3s"],
    ]),
  });
  const [main, statusRow] = await ui.settled(120);
  assert.match(main, /codex 12% copilot 40% 18% +footer-work$/);
  assert.equal(statusRow, "3s");
  assert.equal(main.length, 120);
});

test("a footer.json from before the idle chip was removed still loads", async () => {
  await withAgentDir(async (dir) => {
    writeFileSync(path.join(dir, "footer.json"), JSON.stringify({ hidden: ["idle"], modes: { idle: "countdown" }, order: ["idle", "git"] }));
    const config = readFooterConfig();
    assert.equal(config.hidden.size, 0);
    assert.deepEqual(config.modes, {});
    assert.ok(!config.order.includes("idle"));
    assert.ok(!FOOTER_CHIPS.some((chip) => chip.id === "idle"), "not listed in /footer");
  });
});

test("a mise that ignores SIGTERM does not hold the update check", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "footer-hang-mise-"));
  const mise = path.join(root, "mise");
  writeFileSync(mise, "#!/bin/sh\ntrap '' TERM\nsleep 30\n", { mode: 0o755 });
  const previous = process.env.PATH;
  process.env.PATH = [root, "/usr/bin", "/bin"].join(path.delimiter);
  const started = Date.now();
  try {
    await mount();
    assert.ok(Date.now() - started < 8_000, `update check waited ${Date.now() - started}ms on a stuck mise`);
  } finally {
    process.env.PATH = previous;
  }
});

for (const [layout, why] of [
  ["mise", "mise knows the pin moved even though this process's PATH names its old install"],
  ["path", "without mise, the first pi on PATH is the active install"],
  ["node-prefix", "an npm-global install beside node, with no pi on PATH"],
  ["argv", "a pi started by path, found by walking up from dist/bundle/cli.js"],
  ["fork", "a source checkout rebuilt in place wins over an older pi pinned in mise"],
  ["mise-argv", "an entrypoint under mise installs still defers to mise's pin"],
]) {
  test(`update notice resolves the installed version: ${layout} (${why})`, async () => {
    const ui = await mount({ updateInstalled: { to: "99.0.0", layout } });
    await ui.settled(80);
    const widget = ui.widgets.find(({ key }) => key === "footer-update")?.content({ requestRender: () => {} });
    assert.match(strip(widget.render(80)[0]), new RegExp(`→ v99\\.0\\.0 · Restart to update$`));
  });
}

test("each version check is announced on pi.events for the auto-bundle opt-in", async () => {
  const checks = [];
  const ui = await mount({
    updateInstalled: { to: "99.0.0", layout: "path" },
    beforeLoad: (pi) => pi.events.on(PI_VERSION_EVENT, (event) => checks.push(event)),
  });
  // mount() restores argv/PATH; point the check at a fresh install (found
  // from argv, no mise spawn) while it runs.
  const root = mkdtempSync(path.join(tmpdir(), "footer-event-"));
  const entry = path.join(root, "dist", "bundle", "cli.js");
  mkdirSync(path.dirname(entry), { recursive: true });
  writeFileSync(entry, "");
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "98.0.0" }));
  const previousEntry = process.argv[1];
  process.argv[1] = entry;
  try {
    ui.widgets.find(({ key }) => key === "footer-update").content({ requestRender: () => {} }).render(80);
    for (let i = 0; i < 100 && !checks.some((c) => c.version === "98.0.0"); i++) await new Promise((r) => setTimeout(r, 20));
  } finally {
    process.argv[1] = previousEntry;
  }
  assert.equal(PI_VERSION_EVENT, "boehsline:pi-version");
  const check = checks.find((c) => c.version === "98.0.0");
  assert.ok(check, JSON.stringify(checks));
  assert.equal(check.bootVersion, RUNNING_PI_VERSION);
  assert.equal(check.changed, true, "99.0.0 → 98.0.0");
  assert.equal(check.pkgJson, path.join(realpathSync(root), "package.json"));
});

test("the footer no longer spawns pi-bundle itself", () => {
  const source = readFileSync(new URL("../extensions/footer/index.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /pi-bundle|rebuildBundle|AUTO_BUNDLE/);
});

test("a repeated session_start starts one update poll, and shutdown stops it", async () => {
  const realSet = globalThis.setInterval;
  const realClear = globalThis.clearInterval;
  const live = new Set();
  globalThis.setInterval = (fn, ms, ...rest) => {
    const handle = realSet(fn, ms, ...rest);
    if (ms === 30_000) live.add(handle);
    return handle;
  };
  globalThis.clearInterval = (handle) => {
    live.delete(handle);
    return realClear(handle);
  };
  try {
    const ui = await mount();
    assert.equal(live.size, 1);
    await ui.startSession({ reason: "startup" });
    assert.equal(live.size, 1, "no second interval");
    await ui.fire("session_shutdown", {});
    assert.equal(live.size, 0);
  } finally {
    globalThis.setInterval = realSet;
    globalThis.clearInterval = realClear;
  }
});

test("update notice shows both versions in a right-aligned widget above the prompt", async () => {
  // The running process's entrypoint may be gone; the active pi on PATH still answers.
  const ui = await mount({ updateInstalled: { to: "99.0.0", layout: "path" } });
  const [main] = await ui.settled(80);
  const widgetFactory = ui.widgets.find(({ key }) => key === "footer-update")?.content;
  const widget = widgetFactory({ requestRender: () => {} });
  const message = `Update installed v${RUNNING_PI_VERSION} → v99.0.0 · Restart to update`;

  assert.equal(main, "dotfiles master* gh sonn hi 41/1m");
  assert.equal(strip(widget.render(80)[0]), `${" ".repeat(80 - message.length)}${message}`);
  assert.match(
    widget.render(80)[0],
    new RegExp(`\\x1B\\[32m${message.replaceAll(".", "\\.")}\\x1B\\[39m$`),
  );
});

test("clicking an explicit session name prefills /auto-name", async () => {
  const ui = await mount({ sessionName: "footer-work" });
  assert.deepEqual(ui.click(79, 0, 80), { handled: true });
  assert.equal(ui.editor(), "/auto-name");
});

test("clicking the red ⚠ name turns bypass off instead of prefilling /auto-name", async () => {
  const ui = await mount({ sessionName: "footer-work" });
  await ui.run("bypass");
  assert.match(ui.plain(80)[0], /⚠ footer-work$/);
  assert.deepEqual(ui.click(79, 0, 80), { handled: true });
  assert.deepEqual(ui.guardianRequests, [true, false]);
  assert.equal(ui.editor(), "", "no /auto-name");
  assert.match(ui.plain(80)[0], / footer-work$/);
  assert.doesNotMatch(ui.plain(80)[0], /⚠/);
  // Not bypassed any more: back to prefilling.
  ui.click(79, 0, 80);
  assert.equal(ui.editor(), "/auto-name");
});

test("clicking a name never replaces editor text", async () => {
  const ui = await mount({ sessionName: "footer-work", editorText: "draft prompt" });
  assert.deepEqual(ui.click(79, 0, 80), { handled: true });
  assert.equal(ui.editor(), "draft prompt");
  assert.match(ui.notices.at(-1).message, /Editor is not empty/);
});

test("clicking the git branch prefills a status command", async () => {
  const ui = await mount({ revList: "3\t2" });
  const line = (await ui.settled())[0];
  assert.deepEqual(ui.click(line.indexOf("master"), 0), { handled: true });
  assert.equal(ui.editor(), "! git status -s");
});

test("clicking ⇣ prefills a safe pull, ⇧-click adds autostash rebase", async () => {
  const ui = await mount({ revList: "3\t0" });
  const line = (await ui.settled())[0];
  assert.deepEqual(ui.click(line.indexOf("⇣"), 0), { handled: true });
  assert.equal(ui.editor(), "! git pull --ff-only");

  const shift = await mount({ revList: "3\t0" });
  const shiftLine = (await shift.settled())[0];
  assert.deepEqual(shift.click(shiftLine.indexOf("⇣"), 0, 120, { shift: true }), { handled: true });
  assert.equal(shift.editor(), "! git pull --rebase --autostash");
});

test("clicking ⇡ prefills a push, ⇧-click adds --force-with-lease", async () => {
  const ui = await mount({ revList: "0\t2" });
  const line = (await ui.settled())[0];
  assert.deepEqual(ui.click(line.indexOf("⇡"), 0), { handled: true });
  assert.equal(ui.editor(), "! git push");

  const shift = await mount({ revList: "0\t2" });
  const shiftLine = (await shift.settled())[0];
  assert.deepEqual(shift.click(shiftLine.indexOf("⇡"), 0, 120, { shift: true }), { handled: true });
  assert.equal(shift.editor(), "! git push --force-with-lease");
});

test("diverged: ⇣ and ⇡ are separate click targets", async () => {
  const pull = await mount({ revList: "3\t2" });
  const line = (await pull.settled())[0];
  assert.deepEqual(pull.click(line.indexOf("⇣"), 0), { handled: true });
  assert.equal(pull.editor(), "! git pull --ff-only");

  const push = await mount({ revList: "3\t2" });
  const pushLine = (await push.settled())[0];
  assert.deepEqual(push.click(pushLine.indexOf("⇡"), 0), { handled: true });
  assert.equal(push.editor(), "! git push");
});

test("in sync there are no arrow zones — the gap after the branch handles nothing", async () => {
  const ui = await mount({ revList: "0\t0" });
  const line = (await ui.settled())[0];
  assert.equal(line.indexOf("⇣"), -1);
  assert.equal(line.indexOf("⇡"), -1);
  // The column where an arrow would render is the inter-chip space; no zone covers it.
  const gapCol = line.indexOf("master*") + "master*".length;
  assert.equal(ui.click(gapCol, 0), undefined);
});

test("a git chip click never replaces editor text", async () => {
  const ui = await mount({ revList: "3\t2", editorText: "draft prompt" });
  const line = (await ui.settled())[0];
  assert.deepEqual(ui.click(line.indexOf("master"), 0), { handled: true });
  assert.equal(ui.editor(), "draft prompt");
  assert.match(ui.notices.at(-1).message, /Editor is not empty/);
});

/**
 * Point HOME at a throwaway dir and register a pi-claude-link peer for this
 * process. Never writes to the real ~/.claude/sessions, which Claude Code reads.
 */
function withPeerRegistry(name) {
  const home = mkdtempSync(path.join(tmpdir(), "footer-home-"));
  if (name !== undefined) {
    mkdirSync(path.join(home, ".claude", "sessions"), { recursive: true });
    writeFileSync(
      path.join(home, ".claude", "sessions", `${process.pid}.json`),
      JSON.stringify({ pid: process.pid, name, nameSource: "derived" }),
    );
  }
  const previous = process.env.HOME;
  process.env.HOME = home;
  return () => { process.env.HOME = previous; };
}

test("clicking a derived peer name prefills /auto-name", async () => {
  const restore = withPeerRegistry("pi-dotfiles-5");
  try {
    const ui = await mount({ sessionName: undefined });
    await ui.settled(80);
    assert.match(ui.plain(80)[0], / pi-dotfiles-5$/);
    assert.deepEqual(ui.click(79, 0, 80), { handled: true });
    assert.equal(ui.editor(), "/auto-name");
  } finally {
    restore();
  }
});

test("falls back to the pi-claude-link peer name, dimmed", async () => {
  const restore = withPeerRegistry("pi-dotfiles");
  try {
    const ui = await mount({ sessionName: undefined });
    const [main] = await ui.settled(80);
    assert.match(main, / pi-dotfiles$/);
    assert.equal(main.length, 80);
    // Dim (SGR 2), where a real session name would be cyan.
    assert.match(ui.raw(80)[0], /\x1B\[2mpi-dotfiles\x1B\[22m$/);

    const named = await mount({ sessionName: "footer-work" });
    const [namedLine] = await named.settled(80);
    assert.match(namedLine, / footer-work$/, "an explicit session name wins");
    assert.match(named.raw(80)[0], /\x1B\[36mfooter-work\x1B\[39m$/, "cyan, not dim");
  } finally {
    restore();
  }
});

/**
 * Set the session color /color would have stored, and clear it afterwards.
 * The footer reads it through color.ts, which keeps it on globalThis so it
 * survives /reload.
 */
function withSessionColor(ansi) {
  globalThis.__piSessionColor = { spec: "blue", ansi };
  return () => {
    delete globalThis.__piSessionColor;
  };
}

test("a /color'd session paints its own name to match the editor border", async () => {
  const restore = withSessionColor("\x1B[38;2;95;135;255m");
  try {
    const ui = await mount({ sessionName: "footer-work" });
    await ui.settled(80);
    assert.match(ui.raw(80)[0], /\x1B\[38;2;95;135;255mfooter-work\x1B\[39m$/);
  } finally {
    restore();
  }
});

test("a derived peer name stays dim, session color or not", async () => {
  const restorePeer = withPeerRegistry("pi-dotfiles");
  const restoreColor = withSessionColor("\x1B[38;2;95;135;255m");
  try {
    const ui = await mount({ sessionName: undefined });
    await ui.settled(80);
    // Nobody named this session; coloring it would claim otherwise.
    assert.match(ui.raw(80)[0], /\x1B\[2mpi-dotfiles\x1B\[22m$/);
  } finally {
    restoreColor();
    restorePeer();
  }
});

test("no peer registry means no right-hand segment at all", async () => {
  const restore = withPeerRegistry(undefined);
  try {
    const ui = await mount({ sessionName: undefined });
    const [main] = await ui.settled(80);
    assert.equal(main, "dotfiles master* gh sonn hi 41/1m", "no padding, no trailing gap");
  } finally {
    restore();
  }
});

test("a peer name that lands after startup appears without a keystroke", async () => {
  // Registry empty at mount: the first render caches a miss for the whole TTL.
  const restore = withPeerRegistry(undefined);
  try {
    const ui = await mount({ sessionName: undefined });
    await ui.settled(80);
    assert.doesNotMatch(ui.plain(80)[0], /pi-late/);
    const paintsBefore = ui.renderCount();

    // pi-claude-link registers a moment later, as it does in a real session.
    mkdirSync(path.join(process.env.HOME, ".claude", "sessions"), { recursive: true });
    writeFileSync(
      path.join(process.env.HOME, ".claude", "sessions", `${process.pid}.json`),
      JSON.stringify({ pid: process.pid, name: "pi-late" }),
    );

    await ui.startSession();
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.ok(ui.renderCount() > paintsBefore, "repainted on its own");
    assert.match(ui.plain(80)[0], / pi-late$/, "and inside the 5s TTL");
  } finally {
    restore();
  }
});

test("chips wrap whole onto more rows instead of truncating", async () => {
  const ui = await mount({ sessionName: "footer-work" });
  const lines = await ui.settled(30);
  // The session name owns the right end of the first row, so its chips fill
  // only the space left of it; chips that no longer fit move down whole onto
  // a full-width row rather than being cut mid-chip.
  assert.equal(lines[0], "dotfiles master*   footer-work");
  assert.equal(lines[1], "gh sonn hi 41/1m");
  assert.ok(lines.every((line) => line.length <= 30), "every row fits the width");
  assert.ok(!lines.join("\n").includes("…"), "nothing is cut");
});

test("a chip wider than the terminal still truncates", async () => {
  const ui = await mount();
  const lines = await ui.settled(6);
  // A chip that can never fit any row is placed alone and truncated — the
  // one case where the ellipsis survives the wrap.
  assert.equal(lines[0], "dotfi…");
  assert.ok(lines.every((line) => line.length <= 6));
});

test("/bypass drives the guardian and shows a bright red marker", async () => {
  const ui = await mount({ statuses: new Map([["codex-window", "codex 12%"]]) });
  assert.doesNotMatch(ui.plain()[0], /bypass/);

  await ui.run("bypass");
  assert.deepEqual(ui.guardianRequests, [true]);
  // Inline right after the thinking chip on the main line, bright red.
  assert.match(ui.plain()[0], /hi bypass /);
  assert.match(ui.raw()[0], /\x1B\[91mbypass\x1B\[39m/, "bright red");
  assert.equal(ui.plain().length, 1, "no extra marker line");

  await ui.run("bypass");
  assert.deepEqual(ui.guardianRequests, [true, false]);
  assert.doesNotMatch(ui.plain().join("\n"), /bypass/);
});

test("bypass name mode (the default): the session name turns red with ⚠ instead of a chip", async () => {
  assert.equal(CHIP_MODES.bypass?.[0], "name");
  const ui = await mount({ sessionName: "my-session" });
  await ui.run("bypass");
  assert.match(ui.plain()[0], /⚠ my-session$/);
  assert.doesNotMatch(ui.plain()[0], /bypass/, "no chip while the name shows it");
  assert.match(ui.raw()[0], /\x1B\[91m⚠ my-session\x1B\[39m/, "bright red, over cyan");
  await ui.run("bypass");
  assert.match(ui.plain()[0], / my-session$/, "back to the plain name");
  assert.doesNotMatch(ui.plain()[0], /⚠/);
});

test("bypass name mode falls back to the chip when no name is on screen", async () => {
  // No session name and no peer name.
  const unnamed = await mount();
  await unnamed.run("bypass");
  assert.match(unnamed.plain()[0], /hi bypass /);
  // A hidden name chip.
  await withAgentDir(async (dir) => {
    writeFileSync(path.join(dir, "footer.json"), JSON.stringify({ hidden: ["name"], modes: { name: "footer" } }));
    const ui = await mount({ sessionName: "my-session" });
    await ui.run("bypass");
    assert.match(ui.plain()[0], /hi bypass /);
    assert.doesNotMatch(ui.plain()[0], /my-session/);
  });
});

test("bypass both, chip and hidden modes", async () => {
  const cases = [
    [{ bypass: "both" }, [], /hi bypass .*⚠ my-session$/],
    [{ bypass: "chip" }, [], /hi bypass .* my-session$/],
    [{}, ["bypass"], /^(?!.*bypass)(?!.*⚠).* my-session$/],
  ];
  for (const [modes, hidden, expected] of cases) {
    await withAgentDir(async (dir) => {
      writeFileSync(path.join(dir, "footer.json"), JSON.stringify({ hidden, modes: { name: "footer", ...modes } }));
      const ui = await mount({ sessionName: "my-session" });
      await ui.run("bypass");
      assert.match(ui.plain()[0], expected, JSON.stringify({ modes, hidden }));
      if (modes.bypass === "chip") assert.doesNotMatch(ui.plain()[0], /⚠/);
    });
  }
});

test("bypass name mode marks the name in the editor's top border too", async () => {
  await withAgentDir(async () => {
    const ui = await mount({ mode: "tui", sessionName: "my-session", editorFactory: () => fakeEditor() });
    await ui.run("bypass");
    const editor = ui.editorFactory()({ mode: "fullscreen", requestRender() {} });
    const top = editor.renderTopBorder(40, 0);
    assert.match(top, /^\{──\} \x1B\[91m⚠ my-session\x1B\[39m \{─+\}$/);
    assert.doesNotMatch(ui.plain()[0] ?? "", /bypass/, "the border's name shows it, so no chip");
    // Fullscreen: a click on the red name turns bypass off; its last column counts, the fill after it doesn't.
    assert.equal(editor.handleMouse({ type: "click", button: "left", x: 3 + "⚠ my-session".length, y: 0 }), undefined, "the space after the name");
    assert.deepEqual(editor.handleMouse({ type: "click", button: "left", x: 3 + "⚠ my-session".length - 1, y: 0 }), { handled: true });
    assert.deepEqual(ui.guardianRequests, [true, false]);
    assert.doesNotMatch(editor.renderTopBorder(40, 0), /⚠/);
  });
});

test("clicking the bypass marker turns bypass off", async () => {
  const ui = await mount();
  await ui.run("bypass");
  assert.deepEqual(ui.guardianRequests, [true]);
  // The marker sits inline on the main line with a zone of its own.
  const column = ui.plain()[0].indexOf("bypass");
  assert.ok(column > 0, "bypass chip is on the main line");
  assert.deepEqual(ui.click(column, 0), { handled: true });
  assert.deepEqual(ui.guardianRequests, [true, false]);
  assert.doesNotMatch(ui.plain().join("\n"), /bypass/);
});

test("bypass wraps with the chips on a narrow terminal", async () => {
  const ui = await mount();
  await ui.run("bypass");
  const lines = await ui.settled(30);
  // No dedicated second line: the chip either stays on the main line or wraps
  // whole by the same width rules as every other chip.
  assert.ok(lines.some((line) => line.includes("bypass")), "marker survives narrow width");
  assert.ok(lines.every((line) => line.length <= 30), "every row fits the width");
  assert.ok(!lines.includes("bypass"), "not left-aligned on a row of its own");
});

test("/bypass takes explicit on/off and rejects anything else", async () => {
  const ui = await mount();

  await ui.run("bypass", "off");
  assert.deepEqual(ui.guardianRequests, [], "already enabled, nothing to do");
  assert.match(ui.notices.at(-1).message, /already enabled/);

  await ui.run("bypass", "on");
  assert.deepEqual(ui.guardianRequests, [true]);
  await ui.run("bypass", "on");
  assert.equal(ui.guardianRequests.length, 1, "already bypassed, nothing to do");

  await ui.run("bypass", "maybe");
  assert.match(ui.notices.at(-1).message, /Usage: \/bypass/);
  assert.equal(ui.guardianRequests.length, 1);
});

test("/bypass refuses to run without the guardian loaded", async () => {
  const ui = await mount({ commands: [{ name: "footer" }] });
  await ui.run("bypass");
  assert.deepEqual(ui.guardianRequests, [], "must not reach Guardian control");
  assert.equal(ui.notices.at(-1).level, "error");
  assert.doesNotMatch(ui.plain()[0], /bypass/);
});

test("/bypass refuses a guardian without immediate control support", async () => {
  const ui = await mount({ guardianEventSupport: false });
  await ui.run("bypass");
  assert.deepEqual(ui.guardianRequests, []);
  assert.match(ui.notices.at(-1).message, /does not support immediate bypass/);
  assert.equal(ui.notices.at(-1).level, "error");
  assert.doesNotMatch(ui.plain()[0], /bypass/);
});

test("that refusal names the pinned guardian package and its settings file", async () => {
  await withAgentDir(async (dir) => {
    writeFileSync(
      path.join(dir, "settings.json"),
      JSON.stringify({ packages: ["npm:@nicknisi/pi-stash", "npm:pi-approval-guardian@0.8.0"] }),
    );
    const ui = await mount({ guardianEventSupport: false });
    await ui.run("bypass");
    const { message } = ui.notices.at(-1);
    assert.match(message, /^npm:pi-approval-guardian@0\.8\.0 does not support/);
    assert.match(message, /Boehsline's bundled guardian does: remove "npm:pi-approval-guardian@0\.8\.0" from /);
    assert.ok(message.includes(path.join(dir, "settings.json")), message);
    assert.match(message, /\/approval-guardian bypass/, "offers the slow path meanwhile");
  });
});

test("that refusal stays generic when settings name no guardian", async () => {
  await withAgentDir(async () => {
    const ui = await mount({ guardianEventSupport: false });
    await ui.run("bypass");
    assert.match(ui.notices.at(-1).message, /^The loaded Approval Guardian does not support.*remove the other approval-guardian package/);
  });
});

test("bypass clears the guardian's below-editor warning and resets per session", async () => {
  const ui = await mount();
  await ui.run("bypass");
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.deepEqual(ui.widgets.at(-1), { key: "approval-guardian-bypass", content: undefined });

  await ui.startSession();
  assert.doesNotMatch(ui.plain()[0], /bypass/);
});

/* ------------------------------------------------------------- boot timing */

const COLD_START = { sessionStart: { reason: "startup" } };

/** Point the extension's boot log at a throwaway directory for one test. */
function withBootLog(fn) {
  return withAgentDir((dir) => fn(path.join(dir, "boot-times.jsonl")));
}

test("a cold start shows the boot time until the first message is sent", async () => {
  await withBootLog(async () => {
    const ui = await mount(COLD_START);
    assert.match(ui.plain()[0], /⚡\d/, "boot time should be on the line at launch");

    const before = ui.renderCount();
    await ui.input();
    assert.equal(ui.renderCount(), before + 1, "clearing it should repaint");
    assert.doesNotMatch(ui.plain()[0], /⚡/);
  });
});

test("clicking the boot timer shows /boot stats", async () => {
  await withBootLog(async () => {
    const ui = await mount(COLD_START);
    ui.plain();
    await new Promise((resolve) => setTimeout(resolve, 80));
    const line = ui.plain()[0];
    assert.match(line, /⚡/, "boot chip is on the line");
    assert.deepEqual(ui.click(line.indexOf("⚡"), 0), { handled: true });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.match(ui.notices.at(-1).message, /1 launches · p50/);
  });
});

test("only interactive input clears it — commands and /bypass do not", async () => {
  await withBootLog(async () => {
    const ui = await mount(COLD_START);
    ui.plain();

    await ui.run("boot");
    assert.match(ui.plain()[0], /⚡/, "a slash command is not a message");

    await ui.input({ source: "extension", text: "/approval-guardian bypass" });
    assert.match(ui.plain()[0], /⚡/, "messages the footer sends itself do not count");

    await ui.input({ source: "interactive", text: "hi" });
    assert.doesNotMatch(ui.plain()[0], /⚡/);
  });
});

test("a reload reports no boot time, because uptime is not boot time", async () => {
  await withBootLog(async (log) => {
    const ui = await mount({ sessionStart: { reason: "reload" } });
    assert.doesNotMatch(ui.plain()[0], /⚡/);

    await ui.run("boot");
    assert.match(ui.notices.at(-1).message, /boot not measured/);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.throws(() => readFileSync(log, "utf8"), "nothing to log on a reload");
  });
});

test("each cold start appends one record", async () => {
  await withBootLog(async (log) => {
    const ui = await mount(COLD_START);
    ui.plain();
    ui.plain();
    await new Promise((resolve) => setTimeout(resolve, 80));

    const lines = readFileSync(log, "utf8").trim().split("\n");
    assert.equal(lines.length, 1, "one line per launch, not per render");
    const record = JSON.parse(lines[0]);
    assert.ok(Number.isFinite(record.ms) && record.ms > 0);
    assert.equal(record.cwd, ui.ctx.cwd);
    // Under `node --test`, argv[1] is the test runner rather than pi's bin, so
    // the version lookup degrades to "" instead of throwing. In a real launch
    // it resolves through the symlink to the installed package.
    assert.equal(typeof record.v, "string");
    assert.ok(Number.isFinite(record.load), "load average belongs on every record");
    assert.equal(record.since, undefined, "nothing to measure against on the first record");
  });
});

test("a record measures the gap back to the previous launch", async () => {
  await withBootLog(async (log) => {
    const earlier = new Date(Date.now() - 90_000).toISOString();
    writeFileSync(log, `${JSON.stringify({ t: earlier, ms: 700, v: "", cwd: "" })}\n`);

    const ui = await mount(COLD_START);
    ui.plain();
    await new Promise((resolve) => setTimeout(resolve, 80));

    const record = JSON.parse(readFileSync(log, "utf8").trim().split("\n").at(-1));
    assert.ok(record.since >= 89 && record.since <= 92, `since was ${record.since}`);
  });
});

test("a half-written previous line does not cost the new record its gap", async () => {
  await withBootLog(async (log) => {
    const earlier = new Date(Date.now() - 30_000).toISOString();
    writeFileSync(log, `${JSON.stringify({ t: earlier, ms: 700, v: "", cwd: "" })}\n{"t":"2026-0\n`);

    const ui = await mount(COLD_START);
    ui.plain();
    await new Promise((resolve) => setTimeout(resolve, 80));

    const record = JSON.parse(readFileSync(log, "utf8").trim().split("\n").at(-1));
    assert.ok(record.since >= 29 && record.since <= 32, "should walk back past the torn line");
  });
});

test("/boot stats reports nearest-rank percentiles over the log", async () => {
  await withBootLog(async (log) => {
    const ms = [700, 100, 900, 300, 1000, 500, 200, 800, 400, 600];
    writeFileSync(log, ms.map((value) => JSON.stringify({ t: "", ms: value, v: "", cwd: "" })).join("\n") + "\n");

    // Not a cold start, so the log stays exactly as written.
    const ui = await mount();
    await ui.run("boot", "stats");
    assert.equal(
      ui.notices.at(-1).message,
      "10 launches · p50 500ms · p95 1.00s · min 100ms · max 1.00s",
    );

    await ui.run("boot", "stats 3");
    assert.match(ui.notices.at(-1).message, /^3 launches · p50 600ms/, "should take the last 3 written");
  });
});

test("/boot stats splits relaunch bursts from one-off launches", async () => {
  await withBootLog(async (log) => {
    // A benchmark burst (fast, warm cache) next to real launches (slow). Left
    // undivided these average into a number that describes neither.
    const records = [
      ...[500, 510, 520, 530].map((ms) => ({ ms, since: 5, load: 2 })),
      ...[900, 950, 850].map((ms) => ({ ms, since: 600, load: 8 })),
    ];
    writeFileSync(log, records.map((r) => JSON.stringify({ t: "", v: "", cwd: "", ...r })).join("\n") + "\n");

    const ui = await mount();
    await ui.run("boot", "stats");
    const [summary, cohorts] = ui.notices.at(-1).message.split("\n");
    assert.match(summary, /^7 launches · p50 530ms/);
    assert.equal(
      cohorts,
      "burst <70s (n=4) p50 510ms · min 500ms · max 530ms" +
        " · isolated (n=3) p50 900ms · min 850ms · max 950ms" +
        " · load p50 2.00",
    );
  });
});

test("/boot stats stays one line for records logged before gaps were recorded", async () => {
  await withBootLog(async (log) => {
    writeFileSync(log, [600, 700].map((ms) => JSON.stringify({ t: "", ms, v: "", cwd: "" })).join("\n") + "\n");

    const ui = await mount();
    await ui.run("boot", "stats");
    assert.doesNotMatch(ui.notices.at(-1).message, /\n/, "no cohorts to report, so no second line");
  });
});

test("/boot stats says so when there is nothing recorded", async () => {
  await withBootLog(async () => {
    const ui = await mount();
    await ui.run("boot", "stats");
    assert.equal(ui.notices.at(-1).level, "warning");
    assert.match(ui.notices.at(-1).message, /No boot times recorded/);
  });
});

// ---- /footer: the chip checklist -----------------------------------------

test("every footer chip has a unique id, a label and a description", () => {
  const ids = FOOTER_CHIPS.map((chip) => chip.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const chip of FOOTER_CHIPS) assert.ok(chip.label && chip.description && chip.example, chip.id);
});

test("footer.json: unknown ids, modes and broken files fall back to defaults; writes leave defaults out", async () => {
  await withAgentDir(async (dir) => {
    const file = path.join(dir, "footer.json");
    const defaults = readFooterConfig();
    assert.deepEqual([...defaults.hidden], []);
    assert.deepEqual(defaults.modes, {});
    assert.deepEqual(defaults.order, [...DEFAULT_CHIP_ORDER]);
    writeFileSync(file, "{not json");
    assert.deepEqual(readFooterConfig().order, [...DEFAULT_CHIP_ORDER]);

    writeFileSync(
      file,
      JSON.stringify({
        hidden: ["rate", "nonsense", 7],
        modes: { context: "percent", dir: "sideways", nonsense: "x" },
        order: ["git", "dir", "name", "git", "nonsense"],
      }),
    );
    const config = readFooterConfig();
    assert.deepEqual([...config.hidden], ["rate"]);
    assert.deepEqual(config.modes, { context: "percent" }, "unknown modes dropped");
    // Saved order (deduped, line chips only); the rest each go after their
    // default predecessor: worktree after dir, provider after git.
    assert.deepEqual(config.order.slice(0, 2), ["git", "provider"]);
    assert.deepEqual(config.order.slice(-2), ["dir", "worktree"]);
    assert.equal(config.order.length, DEFAULT_CHIP_ORDER.length);

    writeFooterConfig({ hidden: new Set(["rate", "dir"]), modes: { context: "tokens", cost: "detailed" }, order: [...DEFAULT_CHIP_ORDER] });
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { hidden: ["dir", "rate"], modes: { cost: "detailed" } });
  });
});

test("every chip mode list starts with the behaviour the footer had before modes", () => {
  assert.deepEqual(CHIP_MODES.dir, ["name", "full path"]);
  assert.deepEqual(CHIP_MODES.context, ["tokens", "percent"]);
  assert.deepEqual(CHIP_MODES.cost?.[0], "compact");
  assert.deepEqual(CHIP_MODES.usage?.[0], "compact");
  assert.deepEqual(CHIP_MODES.rate?.[0], "number");
});

test("hidden chips leave the footer, and click zones follow the chips that remain", async () => {
  await withAgentDir(async (dir) => {
    writeFileSync(path.join(dir, "footer.json"), JSON.stringify({ hidden: ["dir", "model"] }));
    const ui = await mount();
    const line = ui.plain()[0];
    assert.match(line, /^master/, "directory hidden");
    assert.doesNotMatch(line, / sonn /, "model hidden");
    // The context chip moved left; clicking where it is now still toggles it.
    assert.deepEqual(ui.click(line.indexOf("41/1m"), 0), { handled: true });
    assert.match(ui.plain()[0], / 4%/);
    // And the git branch, now first, still prefills git status.
    ui.click(0, 0);
    assert.equal(ui.editor(), "! git status -s");
  });
});

test("hiding the session name and the status row", async () => {
  await withAgentDir(async (dir) => {
    writeFileSync(path.join(dir, "footer.json"), JSON.stringify({ hidden: ["name", "statuses"] }));
    const ui = await mount({ sessionName: "my-session", statuses: new Map([["other-ext", "busy"]]) });
    const lines = ui.plain();
    assert.equal(lines.length, 1, "no status row");
    assert.doesNotMatch(lines[0], /my-session/);
  });
});

test("nameTopBorder: the name on the left, pi's scroll indicator on the right, truncated to fit", () => {
  const b = (text) => `[${text}]`;
  assert.equal(nameTopBorder("repo", 0, 16, b), "[──] repo [────────]");
  assert.equal(nameTopBorder("repo", 3, 30, (t) => t), "── repo ────────── ↑ 3 more ──");
  assert.equal(nameTopBorder("repo", 3, 30, (t) => t).length, 30);
  // truncateToWidth closes the cut name with SGR resets; the border repaints after it.
  assert.equal(strip(nameTopBorder("pi-extensions-repo", 0, 12, (t) => t)), "── pi-ext… ─");
  assert.equal(nameTopBorder("repo", 0, 7, (t) => t), undefined, "too narrow: pi's border");
  assert.equal(nameTopBorder("", 0, 40, (t) => t), undefined);
});

/** A stand-in for pi-tui's Editor: just the two members the name border uses. */
function fakeEditor() {
  return { borderColor: (text) => `{${text}}`, renderTopBorder: (width, hidden) => `pi:${width}:${hidden}` };
}

test("border mode (the default): the name moves from the footer into the editor's top border", async () => {
  await withAgentDir(async () => {
    assert.equal(CHIP_MODES.name?.[0], "border");
    const ui = await mount({ mode: "tui", sessionName: "my-session", editorFactory: () => fakeEditor() });
    const editor = ui.editorFactory()();
    // Untinted, the name takes the border's own color rather than cyan. (The
    // fake color's braces are visible, so they cost two columns of fill.)
    // pi renders the editor, then the footer, in one pass.
    assert.equal(editor.renderTopBorder(30, 0), "{──} {my-session} {──────────────}");
    assert.doesNotMatch(ui.plain()[0], /my-session/, "not in the footer");
    // A pass where the border didn't draw it (no editor, or too narrow): the footer does.
    await Promise.resolve();
    assert.match(ui.plain()[0], / my-session$/, "no editor this pass: the footer shows it");
    editor.renderTopBorder(6, 0);
    assert.match(ui.plain()[0], / my-session$/, "too narrow for the border: the footer shows it");
    await Promise.resolve();
    assert.match(strip(editor.renderTopBorder(40, 2)), /^\{──\} \{my-session\} \{─+ ↑ 2 more ──\}$/);
    // Read per render: pi swaps borderColor for `!` bash mode.
    editor.borderColor = (text) => `!${text}`;
    assert.match(editor.renderTopBorder(30, 0), /^!──/);
    assert.equal(editor.renderTopBorder(6, 1), "pi:6:1", "too narrow: pi's own border");
  });
});

test("border mode: a /color tint paints the name, matching the tinted border", async () => {
  await withAgentDir(async () => {
    const previous = globalThis.__piSessionColor;
    globalThis.__piSessionColor = { ansi: "\x1b[38;5;205m" };
    try {
      const ui = await mount({ mode: "tui", sessionName: "my-session", editorFactory: () => fakeEditor() });
      assert.equal(ui.editorFactory()().renderTopBorder(30, 0), "{──} \x1b[38;5;205mmy-session\x1b[39m {────────────────}");
    } finally {
      globalThis.__piSessionColor = previous;
    }
  });
});

test("the default editor (no other extension's) gets the name, and pi's embedded working status wins while it shows", async () => {
  await withAgentDir(async () => {
    const ui = await mount({ mode: "tui", sessionName: "my-session" });
    const theme = { borderColor: (text) => text, selectList: {} };
    const editor = ui.editorFactory()({ requestRender() {}, mode: "fullscreen" }, theme, {});
    assert.equal(editor.constructor.name, "CustomEditor", "pi's own editor, built by the footer");
    assert.match(strip(editor.renderTopBorder(40, 0)), /^── my-session ─+$/);
    assert.doesNotMatch(ui.plain()[0], /my-session/);
    await Promise.resolve();
    editor.embedWorkingStatus = true;
    editor.setWorkingStatusIndicator({ renderInBorder: () => "⠋ Working", renderSpinnerInBorder: () => "⠋" });
    assert.match(strip(editor.renderTopBorder(40, 0)), /^── ⠋ Working ─+$/, "pi's status, not the name");
    assert.match(ui.plain()[0], / my-session$/, "the name moves to the footer meanwhile");
  });
});

test("bypass stays visible when the border can't draw the name", async () => {
  // An editor that isn't pi-tui's: the wrapper leaves it alone.
  await withAgentDir(async () => {
    const ui = await mount({ mode: "tui", sessionName: "my-session", editorFactory: () => ({ render: () => [] }) });
    await ui.run("bypass");
    ui.editorFactory()();
    assert.match(ui.plain()[0], /⚠ my-session$/, "the red name, in the footer");
  });
  // Too narrow for the name in the border.
  await withAgentDir(async () => {
    const ui = await mount({ mode: "tui", sessionName: "my-session", editorFactory: () => fakeEditor() });
    await ui.run("bypass");
    const editor = ui.editorFactory()();
    // At 8 columns it still fits, cut to "⚠ …"; at 7 it doesn't.
    assert.match(strip(editor.renderTopBorder(8, 0)), /^\{──\} ⚠ … \{─\}$/);
    await Promise.resolve();
    assert.equal(editor.renderTopBorder(7, 0), "pi:7:0");
    assert.match(ui.plain()[0], /⚠ my-session$/);
    // Drawn in the border: no chip and no second copy below.
    await Promise.resolve();
    assert.match(editor.renderTopBorder(40, 0), /⚠ my-session/);
    assert.doesNotMatch(ui.plain()[0], /bypass|⚠/);
  });
});

for (const placement of ["footer", "top border"]) {
  test(`session stats are shared across renders: ${placement}`, async () => {
    await withAgentDir(async (dir) => {
      writeFileSync(path.join(dir, "footer.json"), JSON.stringify({ placement }));
      const ui = await mount({ mode: "tui", editorFactory: fakeEditor, model: { provider: "custom", id: "test" } });
      const editor = ui.editorFactory()();
      const { ctx, component } = ui;
      const manager = ctx.sessionManager;
      const calls = { usage: 0, branch: 0 };
      const { getContextUsage } = ctx;
      const { getBranch } = manager;
      ctx.getContextUsage = () => {
        calls.usage++;
        return getContextUsage();
      };
      manager.getBranch = () => {
        calls.branch++;
        return getBranch();
      };
      const render = (expected, frames = 2) => {
        for (let i = 0; i < frames; i++) {
          if (placement === "top border") editor.renderTopBorder(200, 0);
          component.render(200);
        }
        assert.deepEqual(calls, { usage: expected, branch: expected });
      };
      render(1, 100);
      manager.getLeafId = () => "next";
      render(2);
      manager.getEntryCount = () => 3;
      render(3);
      ctx.model = { ...ctx.model, id: "other" };
      render(4);
      ctx.model.contextWindow = 1024;
      render(5);
      manager.getSessionId = () => "other";
      render(6);
      component.dispose();
    });
  });
}

test("a throw while collecting border chips leaves the editor working and warns once", async () => {
  await withAgentDir(async (dir) => {
    writeFileSync(path.join(dir, "footer.json"), JSON.stringify({ placement: "top border" }));
    let explode = false;
    const statuses = new Map();
    const realGet = statuses.get.bind(statuses);
    statuses.get = (key) => {
      if (explode) throw new Error("boom");
      return realGet(key);
    };
    const ui = await mount({ mode: "tui", sessionName: "s", statuses, editorFactory: () => fakeEditor() });
    const editor = ui.editorFactory()();
    explode = true;
    assert.equal(editor.renderTopBorder(30, 0), "{──} {s} {───────────────────────}", "the name alone, no chips");
    editor.renderTopBorder(30, 0);
    assert.equal(ui.notices.filter((n) => /chips left out of the editor border: boom/.test(n.message)).length, 1);
  });
});

test("border mode without a session or peer name keeps pi's border", async () => {
  await withAgentDir(async () => {
    const ui = await mount({ mode: "tui", editorFactory: () => fakeEditor() });
    assert.equal(ui.editorFactory()().renderTopBorder(30, 0), "pi:30:0");
  });
});

test("footer mode and a hidden name leave pi's border alone; a reload doesn't stack wrappers", async () => {
  for (const config of [{ modes: { name: "footer" } }, { hidden: ["name"] }]) {
    await withAgentDir(async (dir) => {
      writeFileSync(path.join(dir, "footer.json"), JSON.stringify(config));
      const ui = await mount({ mode: "tui", sessionName: "my-session", editorFactory: () => fakeEditor() });
      assert.equal(ui.editorFactory()().renderTopBorder(30, 0), "pi:30:0", JSON.stringify(config));
      if (config.modes) assert.match(ui.plain()[0], /my-session$/, "footer mode keeps it in the footer");
    });
  }
  await withAgentDir(async () => {
    const base = () => fakeEditor();
    const first = await mount({ mode: "tui", sessionName: "s", editorFactory: base });
    const second = await mount({ mode: "tui", sessionName: "s", editorFactory: first.editorFactory() });
    assert.equal(second.editorFactory().__footerNameBorderBase, base, "unwrapped back to the original editor");
  });
});

test("an editor that isn't pi-tui's is left as it is", async () => {
  await withAgentDir(async () => {
    const plain = { render: () => [] };
    const ui = await mount({ mode: "tui", sessionName: "s", editorFactory: () => plain });
    assert.equal(ui.editorFactory()(), plain);
    assert.equal(plain.renderTopBorder, undefined);
  });
});

test("topBorderLayout: chips right of the name, a prefix that fits whole, then pi's indicator", () => {
  const chips = [
    { text: "dotfiles", width: 8 },
    { text: "main*", width: 5 },
    { text: "opus", width: 4 },
  ];
  const id = (t) => t;
  const full = topBorderLayout("repo", chips, 0, 40, id);
  assert.equal(full.line, "── repo ───────── dotfiles main* opus ──");
  assert.equal(full.line.length, 40);
  assert.equal(full.taken, 3);
  // Each start points at its chip, for click zones.
  full.starts.forEach((start, i) => assert.equal(full.line.slice(start, start + chips[i].width), chips[i].text));
  // A prefix only: opus would fit where main* doesn't, but order holds.
  const tight = topBorderLayout("repo", chips, 0, 24, id);
  assert.equal(tight.line, "── repo ──── dotfiles ──");
  assert.equal(tight.line.length, 24);
  assert.equal(tight.taken, 1);
  // The indicator goes last, after the chips.
  assert.equal(topBorderLayout("repo", chips, 3, 40, id).line, "── repo ─── dotfiles main* ─ ↑ 3 more ──");
  // No name: the line still starts as a border.
  assert.equal(topBorderLayout("", chips.slice(0, 1), 0, 16, id).line, "──── dotfiles ──");
  assert.equal(topBorderLayout("repo", chips, 0, 20, id), undefined, "no chip fits: the caller draws the name alone");
});

test("top-border placement: the editor takes the chips that fit and the footer below skips them, for that render pass only", async () => {
  await withAgentDir(async (dir) => {
    writeFileSync(path.join(dir, "footer.json"), JSON.stringify({ placement: "top border" }));
    const ui = await mount({ mode: "tui", sessionName: "my-session", editorFactory: () => fakeEditor() });
    await ui.settled();
    const editor = ui.editorFactory()({ mode: "fullscreen", requestRender() {} });
    // pi renders the editor, then the footer, in one synchronous pass.
    const top = strip(editor.renderTopBorder(120, 0));
    const below = ui.plain();
    assert.match(top, /^\{──\} \{my-session\} \{─+\} dotfiles master\* gh sonn hi 41\/1m \{──\}$/);
    assert.deepEqual(below, [], "every chip went up, so no footer row");
    // A pass without the editor (a selector in its place) shows them below again.
    await Promise.resolve();
    assert.match(ui.plain()[0], /^dotfiles master\* gh sonn hi 41\/1m +my-session$/, "and the name, which the border didn't draw");
    // Too narrow for all: the rest stay below, whole and in order.
    const narrow = strip(editor.renderTopBorder(44, 0));
    const rest = ui.plain(44);
    assert.match(narrow, /\} dotfiles master\* gh \{──\}$/);
    assert.equal(rest[0], "sonn hi 41/1m");
  });
});

test("bottom-border placement: the chips go in the bottom border before pi's ↓, the name stays on top", async () => {
  assert.equal(topBorderLayout("", [{ text: "dotfiles", width: 8 }], 2, 30, (t) => t, "↓").line, "─────── dotfiles ─ ↓ 2 more ──");
  await withAgentDir(async (dir) => {
    writeFileSync(path.join(dir, "footer.json"), JSON.stringify({ placement: "bottom border" }));
    // A pi-tui-like editor: top border, text, bottom border, then an autocomplete row below it.
    const editorLike = () => {
      const editor = {
        ...fakeEditor(),
        renderBottomBorder: (width, hidden) => `pibottom:${width}:${hidden}`,
        handleMouse: (event) => ({ editorGot: event.y }),
        render: (width) => [editor.renderTopBorder(width, 0), " text", editor.renderBottomBorder(width, 0), " /autocomplete"],
      };
      return editor;
    };
    const ui = await mount({ mode: "tui", sessionName: "my-session", editorFactory: editorLike });
    await ui.settled();
    const editor = ui.editorFactory()({ mode: "fullscreen", requestRender() {} });
    const lines = editor.render(120).map(strip);
    const below = ui.plain();
    assert.match(lines[0], /^\{──\} \{my-session\} \{─+\}$/, "the name alone on top");
    assert.match(lines[2], /^\{─+\} dotfiles master\* gh sonn hi 41\/1m \{──\}$/);
    assert.deepEqual(below, [], "every chip went down into the border");
    // Clicks find the bottom border's row even with the autocomplete row under it.
    const x = lines[2].indexOf("dotfiles");
    assert.deepEqual(editor.handleMouse({ type: "click", button: "left", x, y: 2 }), { handled: true });
    await Promise.resolve();
    assert.match(ui.plain()[0], /^\/Users\/someone\/Code\/github\.com\/someone\/dotfiles /, "dir flipped");
    assert.deepEqual(editor.handleMouse({ type: "click", button: "left", x, y: 3 }), { editorGot: 3 }, "autocomplete row is the editor's");
    // Top-border placement leaves pi's bottom border alone.
    writeFileSync(path.join(dir, "footer.json"), JSON.stringify({ placement: "top border" }));
    const top = await mount({ mode: "tui", sessionName: "s", editorFactory: editorLike });
    assert.equal(top.editorFactory()().render(120)[2], "pibottom:120:0");
  });
});

test("bottom border left: the chips start the line, pi's ↓ stays at the right; an old 'bottom border' means right", async () => {
  const chips = [{ text: "dotfiles", width: 8 }, { text: "main*", width: 5 }];
  const id = (t) => t;
  const left = topBorderLayout("", chips, 0, 30, id, "↓", "left");
  assert.equal(left.line, "── dotfiles main* ────────────");
  assert.equal(left.line.length, 30);
  left.starts.forEach((start, i) => assert.equal(left.line.slice(start, start + chips[i].width), chips[i].text));
  // The indicator takes room: only the first chip fits beside it at 30.
  assert.equal(topBorderLayout("", chips, 4, 30, id, "↓", "left").line, "── dotfiles ────── ↓ 4 more ──");
  assert.equal(topBorderLayout("", chips, 0, 15, id, "↓", "left").line, "── dotfiles ───", "the narrowest that fits one");
  assert.equal(topBorderLayout("", chips, 0, 14, id, "↓", "left"), undefined);
  await withAgentDir(async (dir) => {
    writeFileSync(path.join(dir, "footer.json"), JSON.stringify({ placement: "bottom border left" }));
    const editorLike = () => {
      const editor = {
        ...fakeEditor(),
        renderBottomBorder: (width, hidden) => `pibottom:${width}:${hidden}`,
        render: (width) => [editor.renderTopBorder(width, 0), " text", editor.renderBottomBorder(width, 0)],
      };
      return editor;
    };
    const ui = await mount({ mode: "tui", sessionName: "my-session", editorFactory: editorLike });
    await ui.settled();
    const lines = ui.editorFactory()().render(120).map(strip);
    assert.match(lines[2], /^\{──\} dotfiles master\* gh sonn hi 41\/1m \{─+\}$/);
    assert.deepEqual(ui.plain(), [], "every chip went into the border");
    writeFileSync(path.join(dir, "footer.json"), JSON.stringify({ placement: "bottom border" }));
    assert.equal(readFooterConfig().placement, "bottom border right", "saved before the split: the right");
  });
});

test("top border left: the chips follow the name; an old 'top border' means right", async () => {
  const chips = [{ text: "dotfiles", width: 8 }, { text: "main*", width: 5 }];
  const id = (t) => t;
  const left = topBorderLayout("my-session", chips, 0, 40, id, "↑", "left");
  assert.equal(left.line, "── my-session ─ dotfiles main* ─────────");
  assert.equal(left.line.length, 40);
  left.starts.forEach((start, i) => assert.equal(left.line.slice(start, start + chips[i].width), chips[i].text));
  assert.equal(topBorderLayout("my-session", chips, 2, 40, id, "↑", "left").line, "── my-session ─ dotfiles ─── ↑ 2 more ──");
  await withAgentDir(async (dir) => {
    writeFileSync(path.join(dir, "footer.json"), JSON.stringify({ placement: "top border left" }));
    const ui = await mount({ mode: "tui", sessionName: "my-session", editorFactory: () => fakeEditor() });
    await ui.settled();
    const editor = ui.editorFactory()();
    assert.match(strip(editor.renderTopBorder(120, 0)), /^\{──\} \{my-session\} \{─\} dotfiles master\* gh sonn hi 41\/1m \{─+\}$/);
    writeFileSync(path.join(dir, "footer.json"), JSON.stringify({ placement: "top border" }));
    assert.equal(readFooterConfig().placement, "top border right", "saved before the split: the right");
  });
});

test("a throw while the top border lays out can't leave the name marked as drawn", async () => {
  await withAgentDir(async (dir) => {
    writeFileSync(path.join(dir, "footer.json"), JSON.stringify({ placement: "top border" }));
    const ui = await mount({ mode: "tui", sessionName: "my-session", editorFactory: () => ({ ...fakeEditor(), borderColor: () => { throw new Error("paint"); } }) });
    await ui.settled();
    const editor = ui.editorFactory()();
    assert.throws(() => editor.renderTopBorder(120, 0), /paint/);
    await Promise.resolve();
    assert.match(ui.plain()[0], / my-session$/, "the footer shows the name again");
  });
});

test("top-border chips are clickable in fullscreen, and other clicks reach the editor", async () => {
  await withAgentDir(async (dir) => {
    writeFileSync(path.join(dir, "footer.json"), JSON.stringify({ placement: "top border" }));
    const ui = await mount({ mode: "tui", sessionName: "s", editorFactory: () => ({ ...fakeEditor(), handleMouse: (event) => ({ editorGot: event.y }) }) });
    await ui.settled();
    const editor = ui.editorFactory()({ mode: "fullscreen", requestRender() {} });
    const top = strip(editor.renderTopBorder(120, 0));
    const x = top.indexOf("dotfiles");
    const press = editor.handleMouse({ type: "press", button: "left", x, y: 0 });
    assert.deepEqual(press, { handled: true });
    editor.handleMouse({ type: "click", button: "left", x, y: 0 });
    await Promise.resolve();
    assert.match(ui.plain()[0], /^\/Users\/someone\/Code\/github\.com\/someone\/dotfiles /, "dir flipped to the full path");
    assert.deepEqual(editor.handleMouse({ type: "click", button: "left", x: 1, y: 0 }), { editorGot: 0 }, "the ── before the name isn't");
    assert.deepEqual(editor.handleMouse({ type: "click", button: "left", x, y: 2 }), { editorGot: 2 });
    // The name prefills /auto-name, as in the footer.
    assert.deepEqual(editor.handleMouse({ type: "click", button: "left", x: 3, y: 0 }), { handled: true });
    assert.equal(ui.editor(), "/auto-name");
  });
});

test("/footer: Placement is the first row, cycles below → top border left → …, and saves", async () => {
  await withAgentDir(async (dir) => {
    const ui = await mount();
    const list = await openChecklist(ui);
    list.handleInput("k");
    const selected = () => list.render(140).map(strip).find((line) => line.startsWith("→")) ?? "";
    assert.match(selected(), /→ Placement\s+below/);
    assert.ok(list.render(140).map(strip).some((line) => line.includes("in the editor's top border")), "its description");
    list.handleInput(" ");
    assert.match(selected(), /→ Placement\s+top border left/);
    list.handleInput(" ");
    assert.match(selected(), /→ Placement\s+top border right/);
    list.handleInput(" ");
    assert.match(selected(), /→ Placement\s+bottom border left/);
    list.handleInput(" ");
    assert.match(selected(), /→ Placement\s+bottom border right/);
    list.handleInput(" ");
    assert.match(selected(), /→ Placement\s+below/);
    list.handleInput(" ");
    list.handleInput("\x1bs"); // Alt+S
    assert.equal(JSON.parse(readFileSync(path.join(dir, "footer.json"), "utf8")).placement, "top border left");
    assert.equal(readFooterConfig().placement, "top border left");
    writeFileSync(path.join(dir, "footer.json"), JSON.stringify({ placement: "sideways" }));
    assert.equal(readFooterConfig().placement, undefined, "an unknown placement falls back to below");
    assert.equal(LAYOUT_ROWS[0].values[0], "below");
  });
});

test("/footer minimal|full|saved switch this session's view without touching footer.json", async () => {
  await withAgentDir(async (dir) => {
    const statuses = new Map([["turn-timer", "3s"], ["claude-billing", "\x1b[31m⚠ Claude extra usage\x1b[39m"]]);
    const ui = await mount({ statuses, model: { id: "claude-opus-5-6", provider: "anthropic", reasoning: true }, usingOAuth: true });
    let [main] = await ui.settled(160);
    assert.match(main, /^dotfiles master\* a hi 41\/1m/, "saved: flagship model hidden, no $ on OAuth");

    await ui.run("footer", "minimal");
    const minimal = ui.plain();
    assert.match(minimal[0], /^dotfiles master a hi 41\/1m/, "minimal: branch only, no cost/boot/rate");
    assert.equal(minimal[1], "⚠ Claude extra usage", "statuses hidden, but the alarm still shows");
    assert.equal(existsSync(path.join(dir, "footer.json")), false, "a view is never saved");

    await ui.run("footer", "full");
    const full = ui.plain();
    assert.match(full[0], / a opus hi /, "full shows the flagship model");
    assert.match(full[0], /\$/, "and the cost estimate");
    assert.match(full[1], /3s .*⚠ Claude extra usage/, "and every status");

    await ui.run("footer", "saved");
    assert.equal(ui.plain()[0], main);

    assert.deepEqual(ui.complete("footer", "m").map((item) => item.value), ["minimal"]);
    assert.deepEqual(ui.complete("footer", "o").map((item) => item.value), ["on", "off"]);
    assert.equal(ui.complete("footer", "minimal"), null, "an exact match opens no menu, so one Enter runs it");
  });
});

test("/footer's View row switches the view and warns that chip edits change the saved layout", async () => {
  await withAgentDir(async () => {
    const ui = await mount();
    const list = await openChecklist(ui);
    selectRow(list, /^→ View\s+saved/, "k");
    list.handleInput(" ");
    assert.match(list.render(140).map(strip).find((line) => line.startsWith("→")), /→ View\s+minimal/);
    assert.ok(list.render(140).map(strip).some((line) => line.includes("Showing the minimal view")));
    list.handleInput(" ");
    list.handleInput(" "); // full → saved
    assert.ok(!list.render(140).map(strip).some((line) => line.includes("Showing the")));
  });
});

test("viewConfig: minimal narrows the saved layout; full clears hiding and conditions", () => {
  const saved = { hidden: new Set(["rate"]), modes: { git: "full", usage: "compact" }, order: [], providerWhen: "unless default", contextMin: ">50k" };
  assert.equal(viewConfig(saved, "saved"), saved);
  const minimal = viewConfig(saved, "minimal");
  assert.ok(minimal.hidden.has("rate") && minimal.hidden.has("cost") && minimal.hidden.has("statuses"));
  assert.ok(!minimal.hidden.has("context") && !minimal.hidden.has("bypass"));
  assert.equal(minimal.modes.usage, "mini");
  assert.equal(minimal.providerWhen, "unless default", "minimal keeps the saved conditions");
  const full = viewConfig(saved, "full");
  assert.equal(full.hidden.size, 0);
  assert.equal(full.providerWhen, undefined);
  assert.equal(full.contextMin, undefined);
  assert.equal(full.modes.cost, "detailed");
  assert.equal(saved.hidden.size, 1, "the saved config is not mutated");
  assert.deepEqual(alarmStatuses(["3s", "\x1b[31m⚠ x\x1b[39m"]), ["\x1b[31m⚠ x\x1b[39m"]);
});

/** Open /footer against a stub ui.custom; returns the checklist component. */
/** Move down (or with `key`) until the selected row matches, rather than counting rows. */
function selectRow(list, pattern, key = "j") {
  const selected = () => list.render(140).map(strip).find((line) => line.startsWith("→")) ?? "";
  for (let i = 0; i < 40 && !pattern.test(selected()); i += 1) list.handleInput(key);
  assert.match(selected(), pattern, `selected ${pattern}`);
}

async function openChecklist(ui) {
  ui.plain(); // a render records each chip's live value
  let list;
  ui.ctx.ui.custom = async (factory) => {
    list = factory({ requestRender() {} }, { fg: (_color, text) => text }, {}, () => {});
  };
  await ui.run("footer");
  // Past the View row and the layout rows (Placement) to the first chip,
  // where these tests start; `k` goes back up to them.
  for (let i = 0; i < LAYOUT_ROWS.length + 1; i += 1) list.handleInput("j");
  return list;
}

test("/footer saves on Alt+Shift+S too (ESC S: Caps Lock, scripted terminals)", async () => {
  await withAgentDir(async (dir) => {
    const ui = await mount();
    const list = await openChecklist(ui);
    list.handleInput("\r"); // Directory: name → full path
    list.handleInput("\x1bS");
    assert.equal(JSON.parse(readFileSync(path.join(dir, "footer.json"), "utf8")).modes.dir, "full path");
  });
});

test("/footer highlights the whole name of a selected indented setting row", async () => {
  await withAgentDir(async () => {
    const ui = await mount();
    ui.plain();
    let list;
    ui.ctx.ui.custom = async (factory) => {
      // Mark accent text so the test can see exactly what the highlight covers.
      list = factory({ requestRender() {} }, { fg: (color, text) => (color === "accent" ? `\x1b[7m${text}\x1b[27m` : text) }, {}, () => {});
    };
    await ui.run("footer");
    selectRow(list, /Thinking condition/);
    const row = list.render(140).find((line) => line.includes("Thinking condition"));
    assert.match(row, /\x1b\[7m\s*Thinking condition\s*\x1b\[27m/, JSON.stringify(row));
  });
});

test("/footer lists every chip with its live value and saves toggles to footer.json", async () => {
  await withAgentDir(async (dir) => {
    const ui = await mount();
    const list = await openChecklist(ui);
    const shown = list.render(140).map(strip);
    assert.equal(shown[0], "Footer chips");
    assert.match(shown[1], /j\/k select · J\/K or ⇧↑\/⇧↓ move/);
    assert.ok(shown.some((line) => /Directory\s+dotfiles\s+name/.test(line)), shown.join("\n"));
    assert.ok(shown.some((line) => /Context\s+41\/1m\s+tokens/.test(line)));
    assert.ok(shown.some((line) => /Bypass\s+—\s+name/.test(line)), "a chip with nothing to show gets a dash");
    assert.ok(shown.some((line) => line.includes("Working directory: its name, or the full path.")), "selected row's description");
    const raw = list.render(140);
    assert.match(raw.find((line) => strip(line).includes("Directory")), /\x1B\[[0-9;]*mdotfiles/, "samples keep the footer's colours");

    const file = path.join(dir, "footer.json");
    const saved = () => JSON.parse(readFileSync(file, "utf8"));
    const tail = () => list.render(140).map(strip).at(-1);
    assert.doesNotMatch(tail(), /Unsaved|Saved/, "nothing to save yet");

    list.handleInput("\r"); // Enter cycles Directory: name → full path
    assert.equal(existsSync(file), false, "session only: nothing written");
    assert.match(ui.plain()[0], /^\/Users\/someone\/Code\/github\.com\/someone\/dotfiles /, "applies to this session at once");
    assert.match(tail(), /● Unsaved: these changes last this session only · Alt\+S to save for every session/);

    list.handleInput("\x1bs"); // Alt+S
    assert.deepEqual(saved(), { hidden: [], modes: { dir: "full path" } });
    assert.match(tail(), /✓ Saved to .*footer\.json/);

    list.handleInput("\r"); // → hidden
    assert.deepEqual(saved().hidden, [], "not saved until Alt+S");
    assert.match(tail(), /Unsaved/);
    // Still previewed while the checklist is open: struck through, and blinking as the selection.
    assert.match(ui.raw()[0], /^\x1b\[9m\x1b\[5m.*dotfiles/);
    assert.ok(list.render(140).map(strip).some((line) => /Directory.*hidden/.test(line)));

    list.handleInput("\r"); // → back to name: still differs from the saved full path
    assert.match(tail(), /Unsaved/);
    list.handleInput("\x1bs");
    assert.deepEqual(saved(), { hidden: [] }, "defaults are left out");
    assert.match(ui.plain()[0], /^dotfiles/);
  });
});

test("unsaved /footer changes survive reopening, and a new session starts from the saved file", async () => {
  await withAgentDir(async (dir) => {
    const ui = await mount();
    let list = await openChecklist(ui);
    selectRow(list, /^→ Git\b/, "\x1b[B");
    list.handleInput("\r"); // full → branch
    list.handleInput("\x1b");
    assert.match(ui.plain()[0], /^dotfiles master gh /);

    list = await openChecklist(ui);
    const shown = list.render(140).map(strip);
    assert.ok(shown.some((line) => /Git\s+master\s+branch/.test(line)), "reopened with the session's change");
    assert.match(shown.at(-1), /Unsaved/);
    list.handleInput("\x1b");

    await ui.startSession();
    assert.match(ui.plain()[0], /^dotfiles master\* gh /, "new session: back to the saved footer");
    assert.equal(existsSync(path.join(dir, "footer.json")), false);
  });
});

test("/footer previews in the real footer: the selected chip blinks, the rest go gray", async () => {
  await withAgentDir(async () => {
    const ui = await mount();
    const list = await openChecklist(ui);
    const footerLine = () => ui.raw()[0];
    // Directory is selected first: it blinks underlined; other chips are faint, dim and uncoloured.
    assert.match(footerLine(), /\x1b\[5m\x1b\[4m\x1b\[[0-9;]*mdotfiles/);
    assert.match(footerLine(), /\x1b\[2m\x1B\[2msonn\x1B\[22m\x1b\[22m/);

    selectRow(list, /^→ Git\b/, "\x1b[B"); // down to Git (past Worktree)
    assert.match(footerLine(), /\x1b\[5m.*master/);
    assert.match(footerLine(), /^\x1b\[2m\x1B\[2mdotfiles\x1B\[22m/);

    list.handleInput("\r"); // Git: full → branch, so no dirty marker or arrows
    assert.match(strip(footerLine()), /^dotfiles master gh /);
    list.handleInput("\r"); // → hidden: still previewed, struck through
    assert.match(footerLine(), /\x1b\[9m\x1b\[5m.*master/);

    list.handleInput("\x1b"); // Esc closes: normal footer, Git gone
    assert.doesNotMatch(footerLine(), /\x1b\[5m/);
    assert.match(strip(footerLine()), /^dotfiles gh /);
  });
});

test("/footer stands in an example for a selected chip with nothing to show", async () => {
  await withAgentDir(async () => {
    const ui = await mount();
    const list = await openChecklist(ui);
    const down = (n) => {
      for (let i = 0; i < n; i += 1) list.handleInput("\x1b[B");
    };
    assert.doesNotMatch(strip(ui.raw()[0]), / bypass/);
    selectRow(list, /^→ Bypass/, "\x1b[B"); // not bypassed, so the example shows, red like the real chip, blinking
    assert.match(ui.raw()[0], /\x1b\[5m\x1b\[4m\x1b\[91mbypass\x1b\[39m\x1b\[24m\x1b\[25m/);
    const beforeContext = strip(ui.raw()[0]).indexOf("bypass");
    ui.click(beforeContext, 0);
    assert.equal(ui.guardianRequests.length, 0, "the stand-in has no click zone");
    selectRow(list, /^→ Session name/, "\x1b[B"); // unnamed session, so the example sits at the right end
    assert.match(strip(ui.raw()[0]), /session-name$/);
    down(1); // Extension statuses: none, so an example status row appears
    assert.equal(strip(ui.raw().at(-1)), "extension status");
    list.handleInput("\x1b");
    assert.equal(ui.raw().length, 1, "stand-ins gone when the checklist closes");
    assert.doesNotMatch(strip(ui.raw()[0]), /bypass|session-name/);
  });
});

test("/footer stand-ins never leak raw colour codes, for any selected chip", async () => {
  await withAgentDir(async () => {
    const ui = await mount();
    const list = await openChecklist(ui);
    for (const chip of FOOTER_CHIPS) {
      const shown = ui.plain().join("\n");
      assert.doesNotMatch(shown, /\d+;\d+;\d+|\x1b/, `${chip.id} selected: ${shown}`);
      list.handleInput("\x1b[B");
    }
    list.handleInput("\x1b");
  });
});

test("saved modes start each session; a click flips them for that session only", async () => {
  await withAgentDir(async (dir) => {
    writeFileSync(path.join(dir, "footer.json"), JSON.stringify({ modes: { context: "percent", dir: "full path" } }));
    const ui = await mount();
    assert.match(ui.plain()[0], /^\/Users\/someone\/.* 4%/);
    const line = ui.plain()[0];
    ui.click(line.indexOf(" 4%") + 1, 0);
    assert.match(ui.plain()[0], /41\/1m/, "click flips it");
    assert.deepEqual(JSON.parse(readFileSync(path.join(dir, "footer.json"), "utf8")).modes.context, "percent", "but saves nothing");
    await ui.startSession();
    assert.match(ui.plain()[0], / 4%/, "a new session starts in the saved mode again");
  });
});

test("git branch mode drops the dirty marker and arrows", async () => {
  await withAgentDir(async (dir) => {
    writeFileSync(path.join(dir, "footer.json"), JSON.stringify({ modes: { git: "branch" } }));
    const ui = await mount({ revList: "2\t1" });
    const line = await ui.settled();
    assert.match(line[0], /^dotfiles master gh /);
  });
});

test("/footer reorders with J/K or Shift+arrows, j/k navigate, and the name row stays put", async () => {
  await withAgentDir(async (dir) => {
    const ui = await mount();
    await ui.settled(); // git's answer is in
    const list = await openChecklist(ui);
    const file = path.join(dir, "footer.json");
    const rows = () => list.render(140).map(strip).filter((line) => /shown|hidden|name|tokens|full|clock|compact|number/.test(line));

    list.handleInput("J");
    list.handleInput("J"); // Directory down past Worktree (empty here) and Git
    assert.match(strip(ui.raw()[0]), /^master\* dotfiles gh /, "the footer follows");
    assert.equal(existsSync(file), false, "moves are session only too");
    assert.match(rows()[2], /→ Directory/, "the moved chip stays selected");

    list.handleInput("\x1b[1;2A");
    list.handleInput("\x1b[1;2A"); // Shift+Up twice: back to the top
    assert.match(strip(ui.raw()[0]), /^dotfiles master\* gh /);
    assert.doesNotMatch(list.render(140).map(strip).at(-1), /Unsaved/, "back to the saved order");

    list.handleInput("K"); // already first: no-op
    assert.match(strip(ui.raw()[0]), /^dotfiles master\* /);

    for (let i = 0; i < 4; i += 1) list.handleInput("j"); // Directory → Worktree → Git → Git condition → Provider
    assert.match(rows().find((line) => line.startsWith("→")), /Provider/, "j moves the selection down");
    list.handleInput("k");
    list.handleInput("k");
    assert.match(rows().find((line) => line.startsWith("→")), /Git/);

    selectRow(list, /^→ Session name/);
    list.handleInput("K");
    assert.match(rows().find((line) => line.startsWith("→")), /Session name/, "name row does not move");
    list.handleInput("\x1b[1;2A"); // Shift+Up on the name row: still nothing to save
    assert.equal(existsSync(file), false);

    selectRow(list, /^→ Token rate/, "k"); // up past its Rate condition row
    list.handleInput("K"); // above Boot time
    list.handleInput("\x1bs");
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).order.slice(-3), ["rate", "boot", "timers"], "Alt+S saves the order");
    list.handleInput("\x1b");
  });
});

test("git condition: hidden only on a clean default branch with nothing to push or pull", () => {
  const clean = { isRepo: true, dirty: false, ahead: false, behind: false };
  const when = "unless clean default";
  assert.equal(gitChipHidden("always", "master", clean), false);
  assert.equal(gitChipHidden(when, "master", clean), true, "main/master without origin/HEAD");
  assert.equal(gitChipHidden(when, "main", clean), true);
  assert.equal(gitChipHidden(when, "trunk", { ...clean, defaultBranch: "trunk" }), true, "origin/HEAD wins");
  assert.equal(gitChipHidden(when, "master", { ...clean, defaultBranch: "trunk" }), false);
  assert.equal(gitChipHidden(when, "feature", clean), false);
  assert.equal(gitChipHidden(when, "master", { ...clean, dirty: true }), false);
  assert.equal(gitChipHidden(when, "master", { ...clean, ahead: true }), false);
  assert.equal(gitChipHidden(when, "master", { ...clean, behind: true }), false);
  assert.equal(gitChipHidden(when, "master", { ...clean, isRepo: false }), false, "unknown yet: keep it");
});

test("the git chip hides on a clean default branch when its condition is saved", async () => {
  await withAgentDir(async (dir) => {
    writeFileSync(path.join(dir, "footer.json"), JSON.stringify({ gitWhen: "unless clean default" }));
    assert.equal((await (await mount({ porcelain: "" })).settled())[0], "dotfiles gh sonn hi 41/1m");
    assert.match((await (await mount()).settled())[0], /^dotfiles master\* /, "dirty");
    assert.match((await (await mount({ porcelain: "", revList: "0\t2" })).settled())[0], /^dotfiles master ⇡ /, "ahead");
    assert.match((await (await mount({ porcelain: "", branch: "feature" })).settled())[0], /^dotfiles feature /);
    assert.match(
      (await (await mount({ porcelain: "", originHead: "origin/main\n" })).settled())[0],
      /^dotfiles master /,
      "master is not the default when origin/HEAD says main",
    );
  });
});

test("/footer's Git condition row sits under Git and saves with Alt+S", async () => {
  await withAgentDir(async (dir) => {
    const ui = await mount();
    const list = await openChecklist(ui);
    const shown = list.render(140).map(strip);
    const at = shown.findIndex((line) => /^(→ |  )Git {2,}/.test(line));
    assert.match(shown[at + 1], /Git condition\s+always/);
    // Indented under its chip: a setting of Git, not a chip of its own.
    assert.match(shown[at + 1], /^ {4}Git condition/);
    selectRow(list, /^→\s+Git condition/);
    assert.match(ui.raw()[0], /\x1b\[5m.*master/, "previews the git chip");
    list.handleInput("\r"); // always → unless clean default
    list.handleInput("\x1bs");
    assert.deepEqual(JSON.parse(readFileSync(path.join(dir, "footer.json"), "utf8")), {
      hidden: [],
      gitWhen: "unless clean default",
    });
    list.handleInput("\x1b");
  });
});

test("context threshold: tokens or window share, unknown counts as below", () => {
  assert.equal(contextAboveThreshold(undefined, 10, 100), true);
  assert.equal(contextAboveThreshold("always", null, 100), true);
  assert.equal(contextAboveThreshold(">50k", 50_000, 1_000_000), false);
  assert.equal(contextAboveThreshold(">50k", 50_001, 1_000_000), true);
  assert.equal(contextAboveThreshold(">25%", 250_001, 1_000_000), true);
  assert.equal(contextAboveThreshold(">25%", 60_000, 200_000), true, "share of a smaller window");
  assert.equal(contextAboveThreshold(">25%", 40_000, 200_000), false);
  assert.equal(contextAboveThreshold(">100k", null, 1_000_000), false);
});

test("the context chip hides below its saved threshold", async () => {
  await withAgentDir(async (dir) => {
    writeFileSync(path.join(dir, "footer.json"), JSON.stringify({ contextMin: ">50k" }));
    let ui = await mount();
    assert.doesNotMatch(ui.plain()[0], /41\/1m/, "41k is under 50k");
    ui = await mount({ contextUsage: { tokens: 120_000, contextWindow: 1_000_000, percent: 12 } });
    assert.match(ui.plain()[0], / 120\/1m/);
    assert.equal(readFooterConfig().contextMin, ">50k");
    writeFileSync(path.join(dir, "footer.json"), JSON.stringify({ contextMin: ">60%" }));
    assert.equal(readFooterConfig().contextMin, undefined, "unknown thresholds fall back to always");
  });
});

test("/footer's Context threshold row sits under Context and saves with Alt+S", async () => {
  await withAgentDir(async (dir) => {
    const ui = await mount();
    const list = await openChecklist(ui);
    const shown = list.render(140).map(strip);
    const at = shown.findIndex((line) => /Context\s+41\/1m/.test(line));
    assert.match(shown[at + 1], /Context threshold\s+always/);
    selectRow(list, /^→\s+Context threshold/);
    assert.match(ui.raw()[0], /\x1b\[5m.*41/, "previews the context chip");
    list.handleInput("J"); // not a chip: no move
    assert.match(list.render(140).map(strip).find((line) => line.startsWith("→")), /Context threshold/);
    list.handleInput("\r"); // always → >50k
    list.handleInput("\x1b");
    assert.doesNotMatch(ui.plain()[0], /41\/1m/, "applies to this session at once");
    const again = await openChecklist(ui);
    again.handleInput("\x1bs");
    assert.deepEqual(JSON.parse(readFileSync(path.join(dir, "footer.json"), "utf8")), { hidden: [], contextMin: ">50k" });
    again.handleInput("\x1b");
  });
});

test("/footer on and off switch the whole footer; anything else shows usage", async () => {
  const ui = await mount();
  await ui.run("footer", "off");
  assert.equal(ui.notices.at(-1).message, "footer disabled");
  await ui.run("footer", "on");
  assert.equal(ui.notices.at(-1).message, "footer enabled");
  await ui.run("footer", "sideways");
  assert.equal(ui.notices.at(-1).level, "warning");
  assert.match(ui.notices.at(-1).message, /^Usage: \/footer/);
});

// ---- timers chip (session scheduler) --------------------------------------

test("parseTimerStatus reads the scheduler's plain-text status and nothing else", () => {
  assert.deepEqual(parseTimerStatus("1 timer"), { active: 1, paused: 0 });
  assert.deepEqual(parseTimerStatus("2 timers · 1 paused"), { active: 2, paused: 1 });
  assert.deepEqual(parseTimerStatus("3 paused"), { active: 0, paused: 3 });
  assert.equal(parseTimerStatus("⏰ 2 ⏸1"), undefined, "the old emoji form is not ours to guess at");
  assert.equal(parseTimerStatus(undefined), undefined);
});

test("formatTimersChip: count, detailed, and paused-only", () => {
  const counts = { active: 2, paused: 1 };
  assert.equal(formatTimersChip(counts, "count"), "◷ 2");
  assert.equal(formatTimersChip(counts, "detailed"), "◷ 2 timers · 1 paused");
  assert.equal(formatTimersChip({ active: 1, paused: 0 }, "detailed"), "◷ 1 timer");
  assert.equal(formatTimersChip({ active: 0, paused: 2 }, "count"), "◷ 2 paused", "a bare 0 would hide that anything exists");
  assert.equal(formatTimersChip({ active: 0, paused: 0 }, "count"), "");
  assert.equal(formatTimersChip(undefined, "count"), "");
});

test("the timers chip is listed in /footer with count and detailed modes", () => {
  assert.ok(FOOTER_CHIPS.some((chip) => chip.id === "timers"));
  assert.deepEqual(CHIP_MODES.timers, ["count", "detailed"]);
  assert.ok(DEFAULT_CHIP_ORDER.includes("timers"));
});

test("the timers chip takes the scheduler status off the status row", async () => {
  const ui = await mount({
    statuses: new Map([
      ["session-scheduler", "2 timers · 1 paused"],
      ["turn-timer", "3s"],
    ]),
  });
  const [main, statusRow] = await ui.settled(120);
  assert.match(main, /◷ 2(?! timers)/, "count mode by default");
  assert.equal(statusRow, "3s", "the scheduler status is not repeated below");
});

test("the timers chip follows footer.json: detailed, or hidden everywhere", async () => {
  await withAgentDir(async (dir) => {
    writeFileSync(path.join(dir, "footer.json"), JSON.stringify({ modes: { name: "footer", timers: "detailed" } }));
    let ui = await mount({ statuses: new Map([["session-scheduler", "1 timer"]]) });
    assert.match((await ui.settled(120))[0], /◷ 1 timer\b/);

    writeFileSync(path.join(dir, "footer.json"), JSON.stringify({ hidden: ["timers"], modes: { name: "footer" } }));
    ui = await mount({ statuses: new Map([["session-scheduler", "1 timer"]]) });
    const lines = await ui.settled(120);
    assert.ok(!lines.some((line) => /◷|timer/.test(line)), lines.join("\n"));
  });
});

test("a scheduler status the chip cannot read stays on the status row", async () => {
  const ui = await mount({ statuses: new Map([["session-scheduler", "something new"]]) });
  const lines = await ui.settled(120);
  assert.equal(lines.at(-1), "something new");
  assert.doesNotMatch(lines[0], /◷/);
});

test("clicking the timers chip flips count/detailed for this session only", async () => {
  await withAgentDir(async (dir) => {
    writeFileSync(path.join(dir, "footer.json"), JSON.stringify({ modes: { name: "footer" } }));
    const ui = await mount({ statuses: new Map([["session-scheduler", "2 timers · 1 paused"]]) });
    const line = (await ui.settled(120))[0];
    assert.match(line, /◷ 2(?! timers)/);

    assert.deepEqual(ui.click(line.indexOf("◷"), 0), { handled: true });
    const detailed = ui.plain()[0];
    assert.match(detailed, /◷ 2 timers · 1 paused/);

    assert.deepEqual(ui.click(detailed.indexOf("◷"), 0), { handled: true });
    assert.match(ui.plain()[0], /◷ 2(?! timers)/, "a second click flips back");
    assert.deepEqual(JSON.parse(readFileSync(path.join(dir, "footer.json"), "utf8")).modes, { name: "footer" }, "nothing saved");
  });
});

test("a saved detailed timers mode is where the click starts from", async () => {
  await withAgentDir(async (dir) => {
    writeFileSync(path.join(dir, "footer.json"), JSON.stringify({ modes: { name: "footer", timers: "detailed" } }));
    const ui = await mount({ statuses: new Map([["session-scheduler", "1 timer"]]) });
    const line = (await ui.settled(120))[0];
    assert.match(line, /◷ 1 timer\b/);
    ui.click(line.indexOf("◷"), 0);
    assert.match(ui.plain()[0], /◷ 1(?! timer)/);
  });
});

test("renderCursorChip: three modes, over-pace color, no limit, session suffix, malformed stash", () => {
  const dim = (t) => `[dim]${t}[/dim]`;
  const cycle = { spentCents: 11328, limitDollars: 200, cycleStart: 0, cycleEnd: 100_000, sessionCents: 2 };
  const plain = (s) => s.replace(/\x1b\[\d+m/g, "");
  assert.equal(plain(renderCursorChip(cycle, "mini", dim, 60_000)), "⬡ $113");
  assert.equal(plain(renderCursorChip(cycle, "compact", dim, 60_000)), "⬡ $113/$200");
  assert.equal(plain(renderCursorChip(cycle, "detailed", dim, 60_000)), "⬡ $113.28/$200 (57%)[dim] · +$0.02 here[/dim]");
  assert.match(renderCursorChip(cycle, "mini", dim, 10_000), /\x1b\[31m/, "57% used at 10% elapsed is red in every mode");
  assert.doesNotMatch(renderCursorChip(cycle, "compact", dim, 99_000), /\x1b\[31m/, "57% used at 99% elapsed isn't red");
  assert.equal(plain(renderCursorChip({ spentCents: 1319 }, "compact", dim)), "⬡ $13");
  assert.equal(plain(renderCursorChip({ spentCents: 1319 }, "detailed", dim)), "⬡ $13.19");
  assert.equal(plain(renderCursorChip({ spentCents: 0, sessionCents: 5 }, "mini", dim)), "⬡ +$0.05 here");
  assert.equal(renderCursorChip(undefined, "compact", dim), "");
  assert.equal(renderCursorChip({ spentCents: Number.NaN }, "compact", dim), "");
  assert.equal(parseCursorStatusText("cursor $81.60/$200 (41%) · +$0.02 here").sessionCents, 2);
  assert.equal(parseCursorStatusText("not a cursor status"), undefined);
});

test("readCursorChipStash: structured stash and malformed input", () => {
  const key = CURSOR_CHIP_STASH_KEY;
  delete globalThis[key];
  assert.equal(readCursorChipStash(), undefined);
  globalThis[key] = { spentCents: 100, limitDollars: 200, cycleStart: 1, cycleEnd: 2, sessionCents: 3 };
  assert.deepEqual(readCursorChipStash(), { spentCents: 100, limitDollars: 200, cycleStart: 1, cycleEnd: 2, sessionCents: 3 });
  globalThis[key] = { sessionCents: 5 };
  assert.deepEqual(readCursorChipStash(), { spentCents: 0, sessionCents: 5 });
  globalThis[key] = "nope";
  assert.equal(readCursorChipStash(), undefined);
  delete globalThis[key];
});

test("resolveCursorChipFigures: no status means no chip; stash wins when status is set", () => {
  const stash = { spentCents: 100, limitDollars: 200, cycleStart: 0, cycleEnd: 1, sessionCents: 0 };
  assert.equal(resolveCursorChipFigures(stash, undefined), undefined);
  assert.equal(resolveCursorChipFigures(stash, ""), undefined);
  assert.deepEqual(resolveCursorChipFigures(stash, "cursor $1.00/$200 (0%)"), stash);
  assert.deepEqual(
    resolveCursorChipFigures(undefined, "cursor $81.60/$200 (41%)"),
    parseCursorStatusText("cursor $81.60/$200 (41%)"),
  );
});

test("cursor billing chip sits on the border row, not the status row", async (t) => {
  globalThis[CURSOR_CHIP_STASH_KEY] = {
    spentCents: 8160,
    limitDollars: 200,
    cycleStart: 0,
    cycleEnd: 1e12,
    sessionCents: 2,
  };
  t.after(() => delete globalThis[CURSOR_CHIP_STASH_KEY]);
  const ui = await mount({
    statuses: new Map([
      [CURSOR_STATUS_KEY, "cursor $81.60/$200 (41%) · +$0.02 here"],
      ["turn-timer", "3s"],
    ]),
  });
  const [main, statusRow] = await ui.settled(120);
  assert.match(main, /⬡ \$82(?!\/)/, "mini by default");
  assert.doesNotMatch(main, /here/);
  assert.equal(statusRow, "3s");
  assert.doesNotMatch(statusRow ?? "", /cursor/i);
  // A click cycles mini → compact → detailed.
  ui.click(ui.plain()[0].indexOf("⬡"), 0);
  assert.match(ui.plain()[0], /⬡ \$82\/\$200(?! \()/);
  ui.click(ui.plain()[0].indexOf("⬡"), 0);
  assert.match(ui.plain()[0], /⬡ \$81\.60\/\$200 \(41%\) · \+\$0\.02 here/);
});

test("cursor chip falls back to status text when the stash is empty", async (t) => {
  t.after(() => delete globalThis[CURSOR_CHIP_STASH_KEY]);
  const ui = await mount({
    statuses: new Map([[CURSOR_STATUS_KEY, "cursor $81.60/$200 (41%)"]]),
  });
  assert.match((await ui.settled(120))[0], /⬡ \$82(?!\/)/);
});

test("displaySessionName drops one matching pair of outer quotes", () => {
  assert.equal(displaySessionName('"Spaced Name Namer"'), "Spaced Name Namer");
  assert.equal(displaySessionName("\u201cCanvas Leak Plumber\u201d"), "Canvas Leak Plumber");
  assert.equal(displaySessionName("Flaky CI Wrangler"), "Flaky CI Wrangler");
  assert.equal(displaySessionName('say "hi"'), 'say "hi"');
  assert.equal(displaySessionName('"'), '"');
  assert.equal(displaySessionName(undefined), "");
});
