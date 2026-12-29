// Which closed chat a timer opens again: the claim, its release, the switch and the window's own check.
// Temp folders only; ps, the clock, the boot time and pi itself are faked.
import { schedulerDir, scratch } from "./helpers/woken-pi.mjs";

import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";

import { bypassMarkerPath as guardiansPath } from "../packages/approval-guardian/src/bypass-marker.ts";
import { indexPath } from "../packages/scheduler/extensions/lib/session-index.ts";
import { lifecyclePath } from "../packages/scheduler/extensions/lib/lifecycle.ts";
import { runWakePhase, wakeLogPath, wakeStatePath } from "../packages/scheduler/extensions/lib/wake.ts";
import { noteOutcome, readTimerWakeState, timerWakeStatePath, timerWakeSwitchPath } from "../packages/scheduler/extensions/lib/timer-wake-state.ts";
import * as timerWake from "../packages/scheduler/extensions/lib/timer-wake.ts";
import {
  bypassMarkerPath,
  claimTimerWake,
  loadTrustCode,
  muteTimerWake,
  piInstall,
  releaseTimerWake,
  setTimerWake,
  timerWakeExec,
  timerWakeStatus,
  trustProblem,
} from "../packages/scheduler/extensions/lib/timer-wake.ts";

const SEC = 1_000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const HOST = "this-mac";
const START = Date.UTC(2026, 11, 24, 8, 0, 0);
const CLI = fileURLToPath(new URL("../packages/scheduler/bin/pi-scheduler", import.meta.url));
const sessions = join(scratch, "sessions");
const PI = join(scratch, "bin", "pi");
mkdirSync(join(scratch, "bin"), { recursive: true });
writeFileSync(PI, "#!/bin/sh\nexit 99\n");
chmodSync(PI, 0o755);

/** This Mac, as the tests set it. */
let mac;
const trusted = { ProjectTrustStore: class { get() { return true; } }, hasTrustRequiringProjectResources: () => true };
const deps = (extra = {}) => ({
  now: () => mac.now,
  hostname: () => HOST,
  bootTime: () => mac.boot,
  probe: (pid) => (pid === process.pid ? { state: "alive", start: "me", args: "" } : mac.procs[pid] ?? { state: "dead" }),
  run: () => { mac.ran += 1; return { status: 1, stdout: "", stderr: "" }; },
  platform: "darwin",
  uid: process.getuid(),
  env: { HOME: scratch, PATH: join(scratch, "bin"), PI_CODING_AGENT_DIR: scratch, PI_WAKE_ID: "aa" },
  node: process.execPath,
  self: CLI,
  loadTrust: async () => mac.trust,
  ...extra,
});

let count = 0;
beforeEach(() => {
  for (const name of readdirSync(schedulerDir)) rmSync(join(schedulerDir, name), { recursive: true, force: true });
  for (const dir of [sessions, join(scratch, "approval-guardian")]) rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(schedulerDir, "sessions"), { recursive: true });
  mac = { now: START, boot: START - DAY, procs: {}, trust: trusted, ran: 0 };
});

const json = (path) => JSON.parse(readFileSync(path, "utf8"));
const state = () => readTimerWakeState().state;
const log = () => (existsSync(wakeLogPath()) ? readFileSync(wakeLogPath(), "utf8") : "");

function lifecycle(chat, fields = {}) {
  const record = {
    v: 1, sessionFile: chat.file, cwd: chat.cwd, host: HOST, pid: 4242, pidStart: "then", liveSince: START - 3 * HOUR, lastSeen: START - 2 * HOUR,
    state: "closed", how: "user", closedAt: START - 2 * HOUR, opener: "manual", ...fields,
  };
  writeFileSync(lifecyclePath(chat.id), JSON.stringify(record));
}

function index(chat, wakeable, fields = {}) {
  const file = existsSync(indexPath()) ? json(indexPath()) : { v: 1, sessions: {} };
  file.sessions[chat.id] = { sessionFile: chat.file, cwd: chat.cwd, host: HOST, liveSince: 1, count: 1, updatedAt: 1, ...(wakeable ? { wakeable, since: START } : {}), ...fields };
  writeFileSync(indexPath(), JSON.stringify(file));
}

/** A closed chat with one timer, due `dueAt`. */
function chat(dueAt = START + 10 * MIN, { until = dueAt + DAY, id = `chat-${++count}` } = {}) {
  const cwd = join(scratch, "work", id);
  const folder = join(sessions, "--work--");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(folder, { recursive: true });
  const made = { id, cwd, file: join(folder, `2026_${id}.jsonl`), dueAt };
  writeFileSync(made.file, `${JSON.stringify({ type: "session", version: 3, id, cwd })}\n`);
  lifecycle(made);
  index(made, [{ id: "t1", dueAt, until }]);
  return made;
}

/** Botsun's loop: a pass every minute until `ms` have gone by. The last answer, and every wake. */
async function passes(ms, extra) {
  const wakes = [];
  const failures = [];
  let last;
  for (const end = mac.now + ms; mac.now <= end; mac.now += MIN) {
    last = await claimTimerWake(deps(extra));
    if (last.wake) wakes.push(last.wake);
    failures.push(...last.failures);
    if (last.failures.length) timerWake.toldTimerWake(last.failures.map(item => item.wakeId));
  }
  return { last, wakes, failures };
}

/** The switch on, and the clock a while later with a pass every minute. */
async function claimed(made) {
  setTimerWake(true, START);
  mac.now = made.dueAt;
  const { wake } = await claimTimerWake(deps());
  assert.equal(wake?.sessionId, made.id);
  return wake;
}

/** The woken pi's own record. */
const live = (made, wakeId, fields = {}) => {
  mac.procs[77] = { state: "alive", start: "woken", args: "" };
  lifecycle(made, { pid: 77, pidStart: "woken", state: "live", how: undefined, closedAt: undefined, liveSince: mac.now, lastSeen: mac.now, opener: "wake", timerWakeId: wakeId, ...fields });
};

const exec = async (wakeId, extra = {}) => {
  const started = [];
  const code = await timerWakeExec(wakeId, deps({ lockAttempts: 2, spawnPi: async (...args) => { started.push(args); return { code: 0, stderrTail: [] }; }, ...extra }));
  return { code, started };
};

// ── R1, R2, R12: which timer, and when ──

test("off: no chat, no question to pi's code, and not one file written", async () => {
  chat(START - MIN);
  const before = readdirSync(schedulerDir).sort();
  const answer = await claimTimerWake(deps({ loadTrust: () => assert.fail("asked") }));
  assert.deepEqual(answer, { enabled: false, failures: [], chats: [], opened: [], muted: [] });
  assert.deepEqual(readdirSync(schedulerDir).sort(), before);
});

test("a due timer is claimed once, saved as spent before anyone hears of it, and names the chat's own folder", async () => {
  const made = chat();
  setTimerWake(true, START);
  mac.now = made.dueAt - SEC;
  const early = await claimTimerWake(deps());
  assert.equal(early.wake, undefined);
  assert.deepEqual(early.chats, [{ sessionId: made.id, dueAt: made.dueAt, cwd: made.cwd }], "its row says when");
  mac.now = made.dueAt;
  const { wake } = await claimTimerWake(deps());
  assert.match(wake.wakeId, /^[0-9a-f]{16}$/);
  assert.deepEqual(wake, { wakeId: wake.wakeId, sessionId: made.id, cwd: made.cwd, dueAt: made.dueAt, seen: [] });
  assert.equal(state().spent[`${made.id} t1 ${made.dueAt}`], mac.now);
  assert.equal(state().wakes[wake.wakeId].sessionFile, made.file);
  assert.equal(statSync(timerWakeStatePath()).mode & 0o777, 0o600);
  assert.equal((await passes(3 * HOUR)).wakes.length, 0);
});

for (const [name, dueAt, until, now, wakes] of [
  ["just due", START + HOUR, START + 2 * HOUR, START + HOUR, true],
  ["not due yet", START + HOUR, START + 2 * HOUR, START + HOUR - 1, false],
  ["two minutes left", START + HOUR, START + 2 * HOUR, START + 2 * HOUR - 2 * MIN, true],
  ["one minute left", START + HOUR, START + 2 * HOUR, START + 2 * HOUR - MIN, false],
  ["25 h late, whatever its misfire", START + HOUR, START + 90 * DAY, START + 26 * HOUR, false],
  ["due before the switch went on", START - MIN, START + DAY, START + HOUR, false],
  ["3 AM", Date.UTC(2026, 11, 25, 3), Date.UTC(2026, 11, 25, 9), Date.UTC(2026, 11, 25, 3), true],
]) {
  test(`when: ${name}`, async () => {
    chat(dueAt, { until });
    setTimerWake(true, START);
    mac.now = now;
    assert.equal((await claimTimerWake(deps())).wake !== undefined, wakes);
    assert.equal(mac.ran, 0, "no program is run: no power or wake schedule, no terminal");
  });
}

test("an entry without `wakeable` (an older pi) never wakes; an unreadable index says so", async () => {
  const made = chat();
  index(made, undefined, { nextDueAt: made.dueAt, wake: "always", nextAlwaysDueAt: made.dueAt });
  setTimerWake(true, START);
  mac.now = made.dueAt;
  assert.equal((await claimTimerWake(deps())).wake, undefined);
  writeFileSync(indexPath(), "{");
  assert.equal((await claimTimerWake(deps())).problem, "index");
});

// ── R7, R8, R9, R10: one refusal each, at the claim and again in the window ──

const marker = (made) => {
  mkdirSync(join(scratch, "approval-guardian", "bypassed"), { recursive: true });
  writeFileSync(bypassMarkerPath(made.id, scratch), "{}");
};
const store = (answer, asks = true) => ({
  ProjectTrustStore: class { get() { if (answer instanceof Error) throw answer; return answer; } },
  hasTrustRequiringProjectResources: () => asks,
});
const elsewhere = (made, make) => {
  rmSync(made.file);
  const other = join(scratch, `${made.id}.jsonl`);
  writeFileSync(other, `${JSON.stringify({ type: "session", id: made.id, cwd: made.cwd })}\n`);
  make(other);
};
for (const [name, reason, setup] of [
  ["live", "open", (c) => { mac.procs[5] = { state: "alive", start: "s", args: "" }; lifecycle(c, { state: "live", pid: 5, pidStart: "s" }); }],
  ["live in the index only", "open", (c) => { mac.procs[5] = { state: "alive", start: "s", args: "" }; index(c, [{ id: "t1", dueAt: c.dueAt, until: c.dueAt + DAY }], { pid: 5, pidStart: "s" }); }],
  ["ps can't tell", "cannot-tell", (c) => { mac.procs[5] = { state: "unknown" }; lifecycle(c, { state: "live", pid: 5, pidStart: "s" }); }],
  ["live with no start time", "cannot-tell", (c) => { mac.procs[5] = { state: "alive", start: "s", args: "" }; lifecycle(c, { state: "live", pid: 5, pidStart: undefined }); }],
  ["print mode, a subagent or --no-session: no record", "no-record", (c) => rmSync(lifecyclePath(c.id))],
  ["closed on another host", "other-host", (c) => lifecycle(c, { host: "elsewhere" })],
  ["a bypass marker", "bypassed", marker],
  ["trust.json says no", "trust-no", () => { mac.trust = store(false); }],
  ["pi would ask", "trust-ask", () => { mac.trust = store(null); }],
  ["trust.json unreadable", "trust-unknown", () => { mac.trust = store(new Error("bad")); }],
  ["pi's trust code not importable", "trust-unknown", () => { mac.trust = undefined; }],
  ["a planted index entry", "file", (c) => index({ ...c, file: "/etc/hosts" }, [{ id: "t1", dueAt: c.dueAt, until: c.dueAt + DAY }])],
  ["a file outside pi's sessions", "file", (c) => elsewhere(c, (file) => { lifecycle({ ...c, file }); index({ ...c, file }, [{ id: "t1", dueAt: c.dueAt, until: c.dueAt + DAY }]); })],
  ["a symlink", "file", (c) => elsewhere(c, (file) => symlinkSync(file, c.file))],
  ["no file", "file", (c) => rmSync(c.file)],
  ["another session's header", "file", (c) => writeFileSync(c.file, `${JSON.stringify({ type: "session", id: "other", cwd: c.cwd })}\n`)],
  ["another user's file", "file", () => { mac.uid = process.getuid() + 1; }],
  ["its folder is gone", "folder-gone", (c) => rmSync(c.cwd, { recursive: true })],
]) {
  const uid = () => (mac.uid === undefined ? {} : { uid: mac.uid });
  test(`the claim refuses: ${name}`, async () => {
    const made = chat();
    setTimerWake(true, START);
    mac.now = made.dueAt;
    setup(made);
    const answer = await claimTimerWake(deps(uid()));
    assert.equal(answer.wake, undefined);
    assert.deepEqual(answer.chats, [{ sessionId: made.id, dueAt: made.dueAt, reason }]);
    assert.deepEqual(state().spent, {}, "still waiting");
  });
  test(`the window refuses: ${name}`, async () => {
    const made = chat();
    const wake = await claimed(made);
    setup(made);
    const { code, started } = await exec(wake.wakeId, uid());
    assert.equal(code, 3);
    assert.deepEqual(started, []);
    assert.equal(state().wakes[wake.wakeId].outcome.reason, reason);
    assert.equal(state().wakes[wake.wakeId].execAt, undefined);
  });
}

test("future reminder in a temporary home: too little misfire time even when exactly due", async () => {
  chat(START + HOUR, { until: START + HOUR + MIN });
  setTimerWake(true, START);
  assert.deepEqual((await claimTimerWake(deps())).chats, []);
});

for (const [name, change, reason] of [
  ["untrusted folder", () => { mac.trust = store(false); }, "trust-no"],
  ["guardian bypass", marker, "bypassed"],
  ["unreadable index", () => writeFileSync(indexPath(), "{"), "index"],
  ["muted", made => muteTimerWake(made.id, mac.now), "muted"],
]) {
  test(`future reminder in a temporary home: ${name} has no verified row`, async () => {
    const made = chat();
    setTimerWake(true, START);
    assert.equal((await claimTimerWake(deps())).chats[0]?.cwd, made.cwd);
    change(made);
    const result = await claimTimerWake(deps());
    assert.equal(result.wake, undefined);
    assert.equal(result.problem ?? result.chats[0]?.reason, reason);
    assert.equal(result.chats[0]?.cwd, undefined);
  });
}

test("a folder with nothing to trust, and one whose parent is trusted, are fine: pi's own code, a temp store", async () => {
  const code = await import("@earendil-works/pi-coding-agent");
  const agent = join(scratch, "trust-agent");
  const project = join(scratch, "projects", "a");
  mkdirSync(join(project, ".pi", "extensions"), { recursive: true });
  mkdirSync(join(scratch, "projects", "plain"), { recursive: true });
  mkdirSync(agent, { recursive: true });
  const save = (value) => writeFileSync(join(agent, "trust.json"), typeof value === "string" ? value : JSON.stringify(value));
  const real = statSync(project).isDirectory() && (await import("node:fs")).realpathSync(project);
  const parent = real.slice(0, -2);
  save({});
  assert.equal(trustProblem(project, code, agent), "trust-ask");
  assert.equal(trustProblem(join(scratch, "projects", "plain"), code, agent), undefined, "no project files");
  save({ [real]: true });
  assert.equal(trustProblem(project, code, agent), undefined);
  save({ [parent]: true });
  assert.equal(trustProblem(project, code, agent), undefined, "a trusted parent");
  save({ [parent]: false });
  assert.equal(trustProblem(join(scratch, "projects", "plain"), code, agent), "trust-no");
  save("{");
  assert.equal(trustProblem(project, code, agent), "trust-unknown");
});

test("pi's install is found from its real file or its wrapper's one exec, and otherwise not at all", async () => {
  const make = (name, exports) => {
    const dir = join(scratch, "installs", name, "packages", "coding-agent");
    mkdirSync(join(dir, "dist"), { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", type: "module" }));
    writeFileSync(join(dir, "dist", "cli.js"), "#!/usr/bin/env node\n");
    writeFileSync(join(dir, "dist", "index.js"), exports);
    return dir;
  };
  const one = make("one", "export class ProjectTrustStore {}\nexport const hasTrustRequiringProjectResources = () => true;\n");
  const two = make("two", "export const nothing = 1;\n");
  const bin = (name, text) => { const path = join(scratch, "bin", name); writeFileSync(path, text); return path; };
  symlinkSync(join(one, "dist", "cli.js"), join(scratch, "bin", "linked"));
  assert.match(piInstall(join(scratch, "bin", "linked")), /installs\/one\/packages\/coding-agent$/);
  assert.equal(piInstall(bin("wrapper", `#!/bin/bash\nexport A=1\nexec node ${one}/dist/cli.js "$@"\n`)), one);
  assert.equal(piInstall(bin("home", `#!/bin/sh\nexec node $HOME/one/packages/coding-agent/dist/cli.js "$@"\n`), join(scratch, "installs")), one);
  assert.equal(piInstall(bin("both", `#!/bin/sh\nexec node ${one}/dist/cli.js\nexec node ${two}/dist/cli.js\n`)), undefined, "which one?");
  assert.equal(piInstall(bin("none", "#!/bin/sh\nexit 0\n")), undefined);
  assert.equal(piInstall(join(scratch, "bin", "missing")), undefined);
  assert.equal(typeof (await loadTrustCode(join(scratch, "bin", "linked")))?.ProjectTrustStore, "function");
  assert.equal(await loadTrustCode(bin("other", `#!/bin/sh\nexec node ${two}/dist/cli.js\n`)), undefined, "no trust code in it");
  assert.equal(await loadTrustCode(undefined), undefined);
});

test("the bypass marker is the guardian's own file", () => {
  assert.equal(bypassMarkerPath("some-session", process.env.PI_CODING_AGENT_DIR), guardiansPath("some-session"));
});

// ── the window ──

test("the window saves its own pid, then starts pi on the absolute file with both variables and not the old waker's", async () => {
  const made = chat();
  const wake = await claimed(made);
  let saved;
  const { code, started } = await exec(wake.wakeId, {
    spawnPi: async (...args) => { saved = { ...state().wakes[wake.wakeId], args }; return { code: 7, stderrTail: ["SECRET words"] }; },
  });
  assert.equal(code, 7);
  assert.deepEqual(started, []);
  const [pi, args, options] = saved.args;
  assert.equal(pi, PI);
  assert.deepEqual(args, ["--session", made.file, "--scheduler-timer-wake"], "no --approve, never an id");
  assert.equal(state().wakes[wake.wakeId].outcome.reason, "no-start");
  assert.equal(options.cwd, made.cwd);
  assert.equal(options.env.PI_TIMER_WAKE_ID, wake.wakeId);
  assert.equal(options.env.PI_TIMER_WAKE_SESSION, made.id);
  assert.equal("PI_WAKE_ID" in options.env, false);
  assert.deepEqual([saved.execAt, saved.execPid, saved.execStart], [mac.now, process.pid, "me"]);
  assert.match(log(), /timer-exit .*code=7/);
  assert.doesNotMatch(log(), /SECRET/, "pi's stderr stays in the window");
});

for (const [name, reason, setup] of [
  ["the switch went off", "switch-off", () => setTimerWake(false, mac.now)],
  ["off and on again", "switch-off", () => { setTimerWake(false, mac.now); setTimerWake(true, mac.now + 1); }],
  ["the chat was muted", "muted", (made) => muteTimerWake(made.id, mac.now)],
  ["the older waker is on", "old-waker", () => writeFileSync(join(schedulerDir, "wake.json"), '{"enabled":true}')],
]) {
  test(`the window refuses: ${name}`, async () => {
    const made = chat();
    const wake = await claimed(made);
    setup(made);
    const { code, started } = await exec(wake.wakeId);
    assert.equal(code, 3);
    assert.deepEqual(started, []);
    assert.equal(state().wakes[wake.wakeId].outcome.reason, reason);
  });
}

test("the window starts nothing: a released wake, a lost state, an unknown id, its own pid unreadable, a second window", async () => {
  const made = chat();
  const first = await claimed(made);
  assert.equal(releaseTimerWake(first.wakeId, "offline", { now: mac.now }), true);
  assert.deepEqual((await exec(first.wakeId)).started, [], "released");
  assert.deepEqual((await exec("0000000000000000")).started, []);
  assert.equal((await exec("../../etc")).code, 2);

  mac.now += MIN;
  const { wake } = await claimTimerWake(deps());
  const blind = await exec(wake.wakeId, { probe: () => ({ state: "unknown" }) });
  assert.deepEqual(blind.started, []);

  mac.now += MIN;
  const other = chat(mac.now);
  const { wake: next } = await claimTimerWake(deps());
  assert.equal(next.sessionId, other.id);
  assert.equal((await exec(next.wakeId)).started.length, 1);
  assert.deepEqual((await exec(next.wakeId)).started, [], "started already");
  rmSync(timerWakeStatePath());
  assert.deepEqual((await exec(next.wakeId)).started, []);
  assert.equal(existsSync(timerWakeStatePath()), false, "only the switch starts a new one");
});

test("execAt that can't be saved starts nothing", async () => {
  const wake = await claimed(chat());
  mkdirSync(`${timerWakeStatePath()}.lock`);
  const { code, started } = await exec(wake.wakeId);
  rmSync(`${timerWakeStatePath()}.lock`, { recursive: true });
  assert.equal(code, 3);
  assert.deepEqual(started, []);
});

// ── step 4: release ──

test("a release makes the timer claimable again, but not once the window has started", async () => {
  const made = chat();
  const wake = await claimed(made);
  assert.equal(releaseTimerWake(wake.wakeId, "offline", { now: mac.now }), true);
  assert.deepEqual([state().spent, state().claims, state().wakes], [{}, [], {}]);
  assert.equal(releaseTimerWake(wake.wakeId, "offline", { now: mac.now }), false);
  mac.now += MIN;
  const { wake: again } = await claimTimerWake(deps());
  assert.deepEqual(again.seen, ["offline"]);
  assert.equal((await exec(again.wakeId)).started.length, 1);
  assert.equal(releaseTimerWake(again.wakeId, "offline", { now: mac.now }), false, "a pi may be running");
  assert.ok(state().wakes[again.wakeId]);
  assert.throws(() => releaseTimerWake(again.wakeId, "Two words", {}));
});

test("temporary release, refusal, retry and failure share one audit id", async () => {
  const made = chat();
  const first = await claimed(made);
  releaseTimerWake(first.wakeId, "busy", { now: mac.now });
  mac.now += MIN;
  const { wake } = await claimTimerWake(deps());
  assert.equal(wake.wakeId, first.wakeId);
  assert.deepEqual(wake.seen, ["busy"]);
  rmSync(made.file);
  assert.equal((await exec(wake.wakeId)).started.length, 0);
  const result = await claimTimerWake(deps());
  assert.equal(result.failures[0].wakeId, first.wakeId);
  const lines = log().trim().split("\n");
  for (const kind of ["claim", "release", "retry", "refuse", "fail"]) {
    assert.ok(lines.some(line => line.includes(`timer-${kind}`) && line.includes(first.wakeId)), kind);
  }
  assert.ok(lines.every(line => line.includes(first.wakeId)));
});

test("20 min of Rex offline: the day's limit is untouched, and the log has one claim and one refusal", async () => {
  const made = chat();
  setTimerWake(true, START);
  mac.now = made.dueAt;
  let tries = 0;
  for (let i = 0; i < 20; i += 1, mac.now += MIN) {
    const { wake } = await claimTimerWake(deps());
    if (!wake) continue;
    tries += 1;
    releaseTimerWake(wake.wakeId, "offline", { now: mac.now });
  }
  assert.equal(tries, 20);
  assert.deepEqual(state().claims, []);
  assert.equal(log().match(/timer-claim/g).length, 1);
  assert.equal(log().match(/timer-release/g).length, 1);
  assert.deepEqual((await claimTimerWake(deps())).wake.seen, ["offline"]);
});

test("a timer Botsun's lookup refuses rests 30 min and doesn't keep a second chat's waiting", async () => {
  const first = chat(START + 10 * MIN);
  const second = chat(START + 11 * MIN);
  setTimerWake(true, START);
  mac.now = first.dueAt;
  const { wake } = await claimTimerWake(deps());
  releaseTimerWake(wake.wakeId, "not-found", { hold: true, now: mac.now });
  mac.now = second.dueAt;
  assert.equal((await claimTimerWake(deps())).wake.sessionId, second.id);
  const { wakes, last } = await passes(28 * MIN);
  assert.deepEqual(wakes, []);
  assert.equal(last.chats.find((row) => row.sessionId === first.id).reason, "not-found");
  assert.deepEqual((await passes(2 * MIN)).wakes.map((found) => found.sessionId), [first.id]);
});

test("a released timer goes behind the ones that were never tried", async () => {
  const first = chat(START + 10 * MIN);
  setTimerWake(true, START);
  mac.now = first.dueAt;
  const { wake } = await claimTimerWake(deps());
  const second = chat(START + 10 * MIN + 1);
  releaseTimerWake(wake.wakeId, "offline", { now: mac.now });
  mac.now += MIN;
  assert.equal((await claimTimerWake(deps())).wake.sessionId, second.id);
});

// ── R5: closed on purpose, mutes ──

for (const [how, fields, mutes] of [
  ["/quit", { how: "user" }, true],
  ["Close on the phone or a closed window", { how: "signal:SIGHUP", closeVerdict: "user" }, true],
  ["its last tmux window closed", { how: "signal:SIGHUP", closeVerdict: "tmux-gone" }, true],
  ["/new in it", { how: "switched" }, true],
  ["a crash", { how: "crash" }, false],
  ["a reboot", { how: "signal:SIGHUP", closeVerdict: "tmux-gone", reboot: 30 * SEC }, false],
  ["a shutdown, off for 8 h", { how: "signal:SIGTERM", closeVerdict: "tmux-gone", reboot: 8 * HOUR }, false],
  ["a shutdown tmux outlived", { how: "signal:SIGHUP", closeVerdict: "user", reboot: 30 * SEC }, false],
  ["/quit, then a shutdown", { how: "user", reboot: 30 * SEC }, true],
  ["a power loss", { state: "live" }, false],
  ["/quit after he wrote in it", { how: "user", ownerWrote: true }, false],
]) {
  test(`after a wake: ${how} ${mutes ? "mutes" : "doesn't mute"}`, async () => {
    const made = chat();
    const wake = await claimed(made);
    live(made, wake.wakeId);
    noteOutcome(wake.wakeId, "sent", mac.now);
    mac.now += MIN;
    const { opened } = await claimTimerWake(deps());
    assert.deepEqual(opened, [{ sessionId: made.id, dueAt: made.dueAt }], "opened by its timer");
    const { reboot, ...close } = fields;
    const closedAt = mac.now;
    delete mac.procs[77];
    lifecycle(made, { opener: "wake", timerWakeId: wake.wakeId, pid: 77, liveSince: made.dueAt, closedAt, lastSeen: closedAt, ...close });
    const next = closedAt + 8 * MIN + (reboot ?? 0);
    index(made, [{ id: "t2", dueAt: closedAt + SEC, until: closedAt + DAY }]);
    if (reboot) mac.boot = closedAt + reboot;
    mac.now = closedAt + Math.max(MIN, reboot ?? 0);
    assert.equal((await claimTimerWake(deps())).wake?.sessionId, close.ownerWrote || how === "a power loss" ? made.id : undefined, "a fresh close waits");
    if (close.ownerWrote || how === "a power loss") return;
    const { wakes, last } = await passes(next - mac.now + MIN);
    assert.equal(last.muted.includes(made.id), mutes);
    assert.equal(wakes.length, mutes ? 0 : 1);
    if (!mutes) return;
    lifecycle(made, { liveSince: mac.now, closedAt: mac.now + SEC, lastSeen: mac.now + SEC });
    mac.now += MIN;
    assert.deepEqual((await claimTimerWake(deps())).muted, [made.id]);
    lifecycle(made, { ownerWrote: true, liveSince: mac.now, lastSeen: mac.now });
    const again = await claimTimerWake(deps());
    assert.deepEqual(again.muted, [], "he wrote in it, so it is an ordinary chat again");
    assert.equal(again.wake?.sessionId, made.id);
  });
}

test("an ordinary close keeps the timer, whatever kind it was; Don't wake holds until he writes in the chat", async () => {
  for (const how of ["user", "switched", "signal:SIGHUP", "signal:SIGTERM", "crash"]) {
    mac.now = START;
    rmSync(timerWakeStatePath(), { force: true });
    rmSync(timerWakeSwitchPath(), { force: true });
    const made = chat();
    lifecycle(made, { how });
    const wake = await claimed(made);
    assert.equal(wake.sessionId, made.id, how);
    rmSync(indexPath());
  }
  const made = chat(mac.now + 10 * MIN);
  muteTimerWake(made.id, mac.now);
  const { wakes, last } = await passes(12 * MIN);
  assert.deepEqual(wakes, []);
  assert.deepEqual(last.chats, [{ sessionId: made.id, dueAt: made.dueAt, reason: "muted" }]);
  lifecycle(made, { liveSince: mac.now, closedAt: mac.now, lastSeen: mac.now });
  assert.equal((await passes(MIN)).wakes.length, 0);
  lifecycle(made, { ownerWrote: true, liveSince: mac.now, lastSeen: mac.now });
  assert.equal((await passes(MIN)).wakes.length, 1);
  assert.throws(() => muteTimerWake("../x"));
});

test("a window answered after its wake had failed still mutes when he closes it without a word", async () => {
  const made = chat();
  const wake = await claimed(made);
  assert.deepEqual((await passes(4 * MIN)).failures.map((failure) => failure.reason), ["no-start"]);
  live(made, wake.wakeId);
  await passes(MIN);
  delete mac.procs[77];
  lifecycle(made, { opener: "wake", timerWakeId: wake.wakeId, pid: 77, liveSince: mac.now - MIN, closedAt: mac.now, lastSeen: mac.now });
  assert.deepEqual((await passes(4 * MIN)).last.muted, [made.id]);
});

// ── R11, R14: limits, boot and sleep ──

test("one a minute, four an hour, twelve a day", async () => {
  setTimerWake(true, START);
  mac.now = START + 10 * MIN;
  for (let i = 0; i < 14; i += 1) chat(mac.now - i);
  /** Each opens and he writes in it, so only the time limits count. */
  const took = [];
  for (const end = mac.now + 5 * HOUR; mac.now < end; mac.now += 20 * SEC) {
    const { wake } = await claimTimerWake(deps());
    if (!wake) continue;
    took.push(mac.now);
    noteOutcome(wake.wakeId, "sent", mac.now);
  }
  assert.equal(took.length, 12);
  assert.deepEqual(took.slice(0, 5).map((at) => (at - took[0]) / MIN), [0, 1, 2, 3, 60]);
});

test("three woken chats waiting for him: the fourth waits", async () => {
  setTimerWake(true, START);
  mac.now = START + 10 * MIN;
  const made = [0, 1, 2, 3].map((i) => chat(mac.now - i));
  const { wakes } = await passes(2 * MIN);
  assert.equal(wakes.length, 3);
  for (const wake of wakes) {
    live(made.find((one) => one.id === wake.sessionId), wake.wakeId);
    noteOutcome(wake.wakeId, "sent", mac.now);
  }
  const waiting = await passes(HOUR);
  assert.deepEqual(waiting.wakes, []);
  assert.equal(waiting.last.chats[0].reason, "limit");
  live(made.find((one) => one.id === wakes[0].sessionId), wakes[0].wakeId, { ownerWrote: true });
  assert.equal((await passes(MIN)).wakes.length, 1);
});

for (const [name, wait, setup] of [
  ["a reboot", 5, () => { mac.boot = mac.now; }],
  ["the lid opened", 5, () => {}],
  ["an unknown boot time", undefined, () => { mac.boot = undefined; }],
]) {
  test(`${name} with six due: nothing for five minutes, then one a minute, oldest first`, async () => {
    setTimerWake(true, START);
    await claimTimerWake(deps());
    const made = [0, 1, 2, 3, 4, 5].map((i) => chat(START + (i + 1) * MIN));
    mac.now = START + HOUR;
    setup();
    const back = mac.now;
    const took = [];
    for (; mac.now <= back + 7 * MIN; mac.now += MIN) {
      const { wake } = await claimTimerWake(deps());
      if (wake) took.push([(mac.now - back) / MIN, wake.sessionId]);
    }
    assert.deepEqual(took, wait === undefined ? [] : [[wait, made[0].id], [wait + 1, made[1].id], [wait + 2, made[2].id]]);
  });
}

test("just booted, with no earlier pass to compare with: nothing until five minutes are up", async () => {
  const made = chat();
  setTimerWake(true, START);
  mac.now = made.dueAt;
  mac.boot = mac.now - 5 * MIN + SEC;
  assert.equal((await claimTimerWake(deps())).wake, undefined);
  mac.now += SEC;
  assert.equal((await claimTimerWake(deps())).wake?.sessionId, made.id);
});

// ── "When it goes wrong" ──

test("temporary turn-error outbox waits for a capable host and repeats until told without reopening", async () => {
  const wake = await claimed(chat());
  noteOutcome(wake.wakeId, "sent", mac.now);
  const { sessionId, wakeId, dueAt } = wake;
  const failure = { sessionId, wakeId, dueAt, reason: "turn-error" };
  writeFileSync(timerWakeStatePath(), JSON.stringify({ ...state(), unsent: [{ ...failure, at: mac.now }] }));
  assert.deepEqual((await claimTimerWake(deps())).failures, []);
  assert.match(log(), /timer-done .+ reason=sent/);
  const host = deps();
  host.env.BOTSUN_TIMER_TURN_ERRORS = "1";
  for (let i = 0; i < 2; i++) {
    mac.now += MIN;
    const pass = await claimTimerWake(host);
    assert.deepEqual(pass.failures, [failure]);
    assert.equal(pass.wake, undefined);
    assert.deepEqual(state().failures, {});
  }
  timerWake.toldTimerWake([wakeId]);
  assert.deepEqual((await claimTimerWake(host)).failures, []);
  assert.deepEqual(state().unsent, []);
});

test("temporary failure outbox: dropped reply, off, batch told including unknown id", async () => {
  const wake = await claimed(chat());
  noteOutcome(wake.wakeId, "not-started", mac.now);
  const first = await claimTimerWake(deps());
  setTimerWake(false, mac.now);
  assert.deepEqual((await claimTimerWake(deps())).failures, first.failures);
  assert.equal(first.failures[0].wakeId, wake.wakeId);
  const args = [CLI, "timer-wake", "told", "aaaaaaaaaaaaaaaa", wake.wakeId];
  for (let repeat = 0; repeat < 2; repeat++) {
    assert.equal(childProcess.spawnSync(process.execPath, args, { env: { ...process.env, HOME: scratch } }).status, 0);
  }
  assert.deepEqual((await claimTimerWake(deps())).failures, []);
});

test("temporary failure outbox expires 24 hours after failure, not due time", async () => {
  const wake = await claimed(chat());
  mac.now += MIN;
  noteOutcome(wake.wakeId, "timer-gone", mac.now);
  const first = await claimTimerWake(deps());
  mac.now += DAY - 1;
  assert.deepEqual((await claimTimerWake(deps())).failures, first.failures);
  mac.now++;
  assert.deepEqual((await claimTimerWake(deps())).failures, []);
  assert.deepEqual(state().unsent, []);
});

test("temporary legacy failure without id drains once", async () => {
  setTimerWake(true, START);
  const unsent = [{ sessionId: "legacy", dueAt: START, reason: "no-start" }];
  writeFileSync(timerWakeStatePath(), JSON.stringify({ ...state(), unsent }));
  assert.deepEqual((await claimTimerWake(deps())).failures, unsent);
  assert.deepEqual((await claimTimerWake(deps())).failures, []);
});

test("a wake nobody started fails after 3 min, one still starting after 10; the Mac's sleep doesn't count", async () => {
  const made = chat();
  const wake = await claimed(made);
  mac.now += 3 * MIN - SEC;
  assert.deepEqual((await claimTimerWake(deps())).failures, []);
  mac.now += SEC;
  assert.deepEqual((await claimTimerWake(deps())).failures, [{ wakeId: wake.wakeId, sessionId: made.id, dueAt: made.dueAt, reason: "no-start" }]);
  timerWake.toldTimerWake([wake.wakeId]);
  assert.deepEqual((await claimTimerWake(deps())).failures, [], "one push per timer");
  assert.ok(state().spent[`${made.id} t1 ${made.dueAt}`], "never tried again");

  const slow = chat(mac.now + MIN);
  mac.now += MIN;
  const { wake: next } = await claimTimerWake(deps());
  assert.equal(next.sessionId, slow.id);
  await exec(next.wakeId);
  assert.deepEqual((await passes(5 * MIN)).failures, []);
  mac.now += 8 * HOUR;
  assert.deepEqual((await passes(3 * MIN)).failures, [], "asleep");
  assert.deepEqual((await passes(3 * MIN)).failures.map((failure) => failure.reason), ["stuck"]);
  assert.notEqual(wake.wakeId, next.wakeId);
});

test("a window that ended without a live chat fails after 3 min; a pi that crashed before sending fails at once", async () => {
  const made = chat();
  const wake = await claimed(made);
  await exec(wake.wakeId, { probe: () => ({ state: "alive", start: "gone", args: "" }) });
  mac.procs = {};
  const ended = { probe: () => ({ state: "dead" }) };
  assert.deepEqual((await passes(2 * MIN, ended)).failures, []);
  assert.deepEqual((await passes(MIN, ended)).failures.map((failure) => failure.reason), ["no-start"]);

  const other = chat(mac.now);
  const { wake: next } = await claimTimerWake(deps());
  assert.equal(next.sessionId, other.id);
  lifecycle(other, { state: "live", pid: 88, pidStart: "x", opener: "wake", timerWakeId: next.wakeId, liveSince: mac.now });
  assert.deepEqual((await claimTimerWake(deps())).failures.map((failure) => failure.reason), ["crashed"]);
});

test("two failures in a row stop that chat's wakes until he opens it", async () => {
  const made = chat();
  await claimed(made);
  index(made, [2, 3].map((n) => ({ id: `t${n}`, dueAt: made.dueAt + n * 10 * MIN, until: made.dueAt + DAY })));
  const { wakes, failures, last } = await passes(35 * MIN);
  assert.equal(wakes.length, 1, "the second one");
  assert.equal(failures.length, 2);
  assert.equal(last.chats[0].reason, "failed-twice");
  lifecycle(made, { liveSince: mac.now, closedAt: mac.now, lastSeen: mac.now });
  assert.equal((await passes(MIN)).wakes.length, 1);
});

for (const [name, stop] of [
  ["opened the chat himself", (made) => lifecycle(made, { liveSince: mac.now, state: "live", pid: 5 })],
  ["turned it off", () => setTimerWake(false, mac.now)],
  ["muted it", (made) => muteTimerWake(made.id, mac.now)],
]) {
  test(`no push, and not counted, when he ${name}`, async () => {
    const made = chat();
    await claimed(made);
    mac.now += SEC;
    mac.procs[5] = { state: "alive", start: "then", args: "" };
    stop(made);
    assert.deepEqual((await passes(12 * MIN)).failures, []);
    assert.deepEqual([state().wakes, state().failures], [{}, {}]);
  });
}

for (const [reason, pushed] of [["guardian-off", true], ["timer-gone", true], ["not-started", true], ["open-elsewhere", false], ["sent", false]]) {
  test(`the woken pi's last word, ${reason}, is ${pushed ? "pushed once" : "not a failure"}`, async () => {
    const wake = await claimed(chat());
    noteOutcome(wake.wakeId, reason, mac.now);
    assert.deepEqual((await passes(5 * MIN)).failures.map((failure) => failure.reason), pushed ? [reason] : []);
    assert.deepEqual(state().wakes, {});
  });
}

// ── R16: the switch ──

for (const mode of ["off/on", "lost state", "legacy index"]) {
  test(`temporary chat: future reminder across ${mode} needs a new visit`, async () => {
    setTimerWake(true, START);
    const made = chat();
    const timers = json(indexPath()).sessions[made.id].wakeable;
    if (mode === "lost state") rmSync(timerWakeStatePath());
    if (mode === "off/on") setTimerWake(false, START + MIN);
    if (mode === "legacy index") index(made, timers, { since: undefined });
    setTimerWake(true, START + 2 * MIN);
    mac.now = made.dueAt - MIN;
    assert.deepEqual((await claimTimerWake(deps())).chats, []);
    mac.now = made.dueAt;
    assert.equal((await claimTimerWake(deps())).wake, undefined);
    lifecycle(made, { liveSince: mac.now, closedAt: mac.now });
    index(made, timers, { since: json(timerWakeSwitchPath()).since });
    assert.equal((await claimTimerWake(deps())).wake.sessionId, made.id);
  });
}

test("on, twice, keeps a waiting timer; off and on again doesn't bring back an old one", async () => {
  const made = chat();
  setTimerWake(true, START);
  mac.now = made.dueAt + MIN;
  setTimerWake(true, mac.now);
  assert.equal(json(timerWakeSwitchPath()).since, START);
  setTimerWake(false, mac.now);
  assert.equal((await claimTimerWake(deps())).enabled, false);
  setTimerWake(true, mac.now);
  assert.equal((await passes(10 * MIN)).wakes.length, 0);
});

test("a lost or damaged state opens nothing until `on`, which says the mutes are gone and repeats nothing", async () => {
  for (const lose of [() => rmSync(timerWakeStatePath()), () => writeFileSync(timerWakeStatePath(), '{"v":1}')]) {
    rmSync(timerWakeSwitchPath(), { force: true });
    rmSync(timerWakeStatePath(), { force: true });
    assert.deepEqual(setTimerWake(true, START), { enabled: true }, "the first time, nothing was lost");
    const made = chat();
    mac.now = made.dueAt;
    lose();
    const answer = await claimTimerWake(deps());
    assert.deepEqual([answer.wake, answer.problem], [undefined, "state-lost"]);
    assert.equal(timerWakeStatus(mac.now).problem, "state-lost");
    assert.throws(() => muteTimerWake(made.id));
    assert.deepEqual(setTimerWake(true, mac.now), { enabled: true, mutesLost: true });
    assert.equal((await claimTimerWake(deps())).wake, undefined);
    rmSync(indexPath());
  }
});

test("status names an index that can't be read, but only while it is on", () => {
  setTimerWake(true, START);
  assert.equal("problem" in timerWakeStatus(START), false);
  writeFileSync(indexPath(), "{");
  assert.equal(timerWakeStatus(START).problem, "index");
  rmSync(indexPath());
  mkdirSync(indexPath());
  assert.equal(timerWakeStatus(START).problem, "index");
  setTimerWake(false, START);
  assert.equal("problem" in timerWakeStatus(START), false);
});

test("the state can't be written after the switch: on, but nothing wakes; the switch can't be written: no new state", async () => {
  mkdirSync(timerWakeStatePath());
  assert.throws(() => setTimerWake(true, START));
  assert.equal(json(timerWakeSwitchPath()).enabled, true);
  const made = chat();
  mac.now = made.dueAt;
  assert.equal((await claimTimerWake(deps())).problem, "state-lost");

  rmSync(timerWakeStatePath(), { recursive: true });
  rmSync(timerWakeSwitchPath());
  mkdirSync(timerWakeSwitchPath());
  assert.throws(() => setTimerWake(true, START));
  assert.equal(existsSync(timerWakeStatePath()), false);
  assert.equal(timerWakeStatus().problem, "switch-unreadable");
  assert.equal(timerWakeStatus().enabled, false);
});

test("the older waker and this one never act on each other's switch or timers", async () => {
  const made = chat();
  setTimerWake(true, START);
  mac.now = made.dueAt;
  runWakePhase(deps());
  assert.equal(existsSync(wakeStatePath()), false);
  assert.deepEqual(state().spent, {});
  for (const text of ['{"enabled":true}', "{"]) {
    writeFileSync(join(schedulerDir, "wake.json"), text);
    const answer = await claimTimerWake(deps());
    assert.deepEqual([answer.wake, answer.problem], [undefined, "old-waker"]);
  }
  rmSync(join(schedulerDir, "wake.json"));
  assert.equal((await claimTimerWake(deps())).wake?.sessionId, made.id);
});

test("nothing the chat says reaches the log or the state", async () => {
  const made = chat();
  writeFileSync(made.file, `${readFileSync(made.file, "utf8")}${JSON.stringify({ type: "custom", data: { prompt: "PRIVATE" } })}\n`);
  const wake = await claimed(made);
  await exec(wake.wakeId);
  await passes(12 * MIN);
  assert.doesNotMatch(log() + readFileSync(timerWakeStatePath(), "utf8"), /PRIVATE/);
});

// ── the command ──

test("pi-scheduler timer-wake: status, on, off, mute, claim and release as Botsun calls them", () => {
  const run = (...args) => {
    const { status, stdout, stderr } = childProcess.spawnSync(process.execPath, [CLI, ...args], {
      encoding: "utf8",
      env: { ...process.env, HOME: scratch, PATH: `${join(scratch, "bin")}:/usr/bin:/bin`, PI_SCHEDULER_DIR: schedulerDir, PI_CODING_AGENT_DIR: scratch },
    });
    return { status, stdout, stderr };
  };
  const answer = (...args) => JSON.parse(run("timer-wake", ...args, "--json").stdout);
  assert.deepEqual(answer("status"), { enabled: false, inFlight: 0, lastHour: 0, lastDay: 0, muted: [] });
  assert.equal(existsSync(timerWakeSwitchPath()), false, "asking writes nothing");
  assert.equal(answer("on").enabled, true);
  assert.match(run("timer-wake", "on").stdout, /only after you've opened it once/);
  assert.deepEqual(answer("mute", "abc"), { muted: "abc" });
  assert.deepEqual(answer("status").muted, ["abc"]);
  assert.deepEqual(answer("claim"), { enabled: true, failures: [], opened: [], muted: ["abc"], chats: [] });
  assert.deepEqual(answer("release", "0000000000000000", "--reason", "offline", "--hold"), { released: false });
  assert.equal(answer("off").enabled, false);
  assert.equal(run("timer-wake", "claim").status, 1, "a person asking would use the timer up");
  assert.equal(run("timer-wake", "bogus").status, 1);
  assert.equal(run("timer-wake", "off", "--hold").status, 1);
  assert.equal(run("timer-wake-exec", "0000000000000000").status, 3);
});
