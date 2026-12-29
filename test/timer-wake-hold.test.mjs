// The pi a timer wake opened, with the real scheduler, bg and guardian wrapper on one bus.
import { fakePi, makeSession, newProcess, saveTimers, savedTimers, schedulerDir, scratch, settleTicks } from "./helpers/woken-pi.mjs";

import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { once as nextEvent } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { hostname } from "node:os";
import { join } from "node:path";
import { beforeEach, test } from "node:test";

import bg from "../extensions/bg/index.ts";
import { registerBgCodemode } from "../extensions/bg/codemode.ts";
import scheduler, { wakeableTimers } from "../packages/scheduler/extensions/session-scheduler.ts";
import { claimTimerWake, setTimerWake } from "../packages/scheduler/extensions/lib/timer-wake.ts";
import { defaultWakeDeps } from "../packages/scheduler/extensions/lib/wake.ts";
import { indexPath, readSessionIndex } from "../packages/scheduler/extensions/lib/session-index.ts";
import { lifecyclePath, readLifecycle } from "../packages/scheduler/extensions/lib/lifecycle.ts";
import { processStart } from "../packages/scheduler/extensions/lib/process-identity.ts";
import { emptyTimerWakeState, readTimerWakeState, timerWakeStatePath, timerWakeSwitchPath } from "../packages/scheduler/extensions/lib/timer-wake-state.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = Date.UTC(2026, 11, 24, 15, 0, 0);
const WAKE_ID = "00112233445566aa";

/** A guardian that answers, for the tests that aren't about it. */
const guardian = (api) => api.events.on("approval-guardian:status", ({ reply }) => reply({ bypassed: false }));
const once = (id, fields = {}) => ({ id, kind: "once", prompt: `say ${id}`, createdAt: NOW - HOUR, nextRunAt: NOW - MIN, ...fields });
const loop = (id, fields = {}) => ({ id, kind: "interval", intervalMs: HOUR, prompt: `say ${id}`, createdAt: NOW - HOUR, nextRunAt: NOW - MIN, ...fields });

beforeEach(() => {
  for (const name of readdirSync(schedulerDir)) rmSync(join(schedulerDir, name), { recursive: true, force: true });
  mkdirSync(join(schedulerDir, "sessions"), { recursive: true });
  newProcess();
});

function switchOn(enabled = true, since = NOW - 2 * HOUR) {
  writeFileSync(timerWakeSwitchPath(), JSON.stringify({ v: 1, enabled, since }));
}

/** The wake `claim` left for this chat, in flight. */
function claimed(session, fields = {}, state = {}) {
  switchOn();
  const wake = { wakeId: WAKE_ID, sessionId: session.id, sessionFile: session.file, cwd: session.cwd, timerId: "mine", dueAt: NOW - MIN, at: NOW - 5_000, ...fields };
  writeFileSync(timerWakeStatePath(), JSON.stringify({ ...emptyTimerWakeState(), wakes: { [WAKE_ID]: wake }, ...state }));
}

const outcome = () => readTimerWakeState().state?.wakes[WAKE_ID]?.outcome?.reason;

/** Open `session` as a timer wake does. The clock and the timers are the test's. */
async function wake(t, session, { extensions = [guardian, scheduler], beforeStart, id = WAKE_ID, login } = {}) {
  if (!t.clock) {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: NOW });
    t.clock = true;
  }
  process.env.PI_TIMER_WAKE_ID = id;
  process.env.PI_TIMER_WAKE_SESSION = session.id;
  const pi = await fakePi(session, extensions).load();
  if (login) pi.login = login;
  await beforeStart?.(pi);
  await pi.start();
  t.mock.timers.tick(1);
  await settleTicks();
  t.after(() => pi.shutdown());
  return pi;
}

/** /reload: a new instance of every extension, in the same process. */
async function reload(t, pi, extensions) {
  await pi.shutdown("reload");
  const next = await fakePi(pi.session, extensions).load();
  await next.start("reload");
  t.mock.timers.tick(1);
  await settleTicks();
  t.after(() => next.shutdown());
  return next;
}

test("only the claimed timer fires; the rest arrive after the owner's first message, his first", async (t) => {
  for (const how of ["type", "phone"]) {
    newProcess();
    const session = makeSession();
    saveTimers(session, [once("mine"), once("second"), once("agents", { source: "agent" }), loop("often", { wake: "always" })]);
    claimed(session);
    const pi = await wake(t, session);
    assert.equal(pi.delivered.length, 1);
    assert.match(pi.delivered[0], /say mine$/);
    await pi.quiet();
    assert.equal(outcome(), "sent");
    assert.deepEqual(savedTimers(session).map((task) => task.id), ["second", "agents", "often"], "removed when delivered, the rest still listed");
    t.mock.timers.tick(HOUR);
    await pi.quiet();
    assert.equal(pi.delivered.length, 1, "held for as long as he is away");

    pi[how]("hello");
    await pi.quiet();
    t.mock.timers.tick(20_000);
    await pi.quiet();
    assert.equal(pi.delivered[1], "hello");
    const rest = pi.delivered.slice(2).map((text) => /say (\w+)/.exec(text)[1]).sort();
    assert.deepEqual(rest, ["agents", "often", "second"], how);
    assert.match(pi.delivered[2], /because this session was waiting for the user's first message/);
    assert.deepEqual(pi.refused, []);
    assert.equal(readLifecycle(session.id).ownerWrote, true);
  }
});

test("the first message only lifts the hold: nothing goes out from its own event", async (t) => {
  const session = makeSession();
  saveTimers(session, [once("mine", { nextRunAt: NOW + HOUR }), once("second")]);
  claimed(session);
  const pi = await wake(t, session);
  assert.equal(pi.delivered.length, 0);
  // Mid-preflight pi still says idle: a second prompt here would cost one of the two.
  pi.phone("hello");
  assert.equal(pi.ctx.isIdle(), true);
  await settleTicks();
  assert.deepEqual(pi.delivered, ["hello"]);
  t.mock.timers.tick(9_000);
  await settleTicks();
  assert.deepEqual(pi.delivered, ["hello"], "not while his turn runs");
  await pi.quiet();
  assert.match(pi.delivered[1], /say second/);
  assert.equal(pi.delivered.length, 2);
  assert.deepEqual(pi.refused, []);
});

test("a first message that starts no turn: held timers wait past 10 idle seconds", async (t) => {
  const session = makeSession();
  saveTimers(session, [once("mine", { nextRunAt: NOW + HOUR }), once("second"), once("third")]);
  claimed(session);
  const pi = await wake(t, session);
  pi.api.events.emit("botsun:owner-message", { sessionId: session.id });
  t.mock.timers.tick(9_900);
  await settleTicks();
  assert.equal(pi.delivered.length, 0);
  t.mock.timers.tick(200);
  await settleTicks();
  assert.equal(pi.delivered.length, 0);
  pi.phone("ready");
  await settleTicks();
  assert.equal(pi.delivered.length, 1, "one at a time");
  await pi.quiet();
  assert.equal(pi.delivered.slice(1).length, 2);
  assert.deepEqual(pi.refused, []);
});

test("another agent's message, and an event for another chat, release nothing", async (t) => {
  const session = makeSession();
  saveTimers(session, [once("mine"), once("second")]);
  claimed(session);
  const pi = await wake(t, session);
  await pi.quiet();
  pi.extension("from another agent");
  await pi.quiet();
  pi.api.events.emit("botsun:owner-message", { sessionId: "someone-else" });
  pi.api.events.emit("botsun:owner-message", {});
  pi.api.events.emit("botsun:owner-message", undefined);
  t.mock.timers.tick(60_000);
  await pi.quiet();
  assert.equal(pi.delivered.length, 2, "the claimed timer and the agent's own words");
  assert.equal(readLifecycle(session.id).ownerWrote, undefined);
});

test("the hold survives /reload, and an agent's new timer is held too", async (t) => {
  const session = makeSession();
  saveTimers(session, [once("mine"), once("second")]);
  claimed(session);
  const first = await wake(t, session);
  await first.quiet();
  const pi = await reload(t, first, [guardian, scheduler]);
  assert.equal(readLifecycle(session.id).timerWakeId, WAKE_ID);
  await pi.commands.get("once").handler("1m added later", pi.ctx);
  t.mock.timers.tick(10 * MIN);
  await pi.quiet();
  assert.deepEqual(pi.delivered, []);
  pi.type("hello");
  await pi.quiet();
  assert.equal(pi.delivered.length, 3);
  assert.equal(pi.delivered[0], "hello");
});

test("/reload while his message is on its way still releases what was held", async (t) => {
  const session = makeSession();
  saveTimers(session, [once("mine", { nextRunAt: NOW + HOUR }), once("second")]);
  claimed(session);
  const first = await wake(t, session);
  first.api.events.emit("botsun:owner-message", { sessionId: session.id });
  const pi = await reload(t, first, [guardian, scheduler]);
  assert.deepEqual(pi.delivered, [], "still waits its turn");
  t.mock.timers.tick(10_100);
  await pi.quiet();
  assert.deepEqual(pi.delivered, []);
  pi.phone("ready");
  await pi.quiet();
  assert.equal(pi.delivered.slice(1).length, 1);
  assert.match(pi.delivered[1], /say second/);
});

test("a held timer past its misfire is dropped at the first message, with the usual notice", async (t) => {
  const session = makeSession();
  saveTimers(session, [once("mine"), once("skips", { misfire: "skip" }), once("hour", { misfire: HOUR }), once("ever", { misfire: "always" })]);
  claimed(session);
  const pi = await wake(t, session);
  await pi.quiet();
  t.mock.timers.tick(10 * HOUR);
  pi.type("morning");
  await settleTicks();
  for (const id of ["skips", "hour"]) assert.ok(pi.notices.some((text) => text.startsWith(`Skipped ${id}:`)), id);
  await pi.quiet();
  assert.deepEqual(pi.delivered.slice(1).map((text) => text.split("\n").at(-1)), ["morning", "say ever"]);
  assert.deepEqual(savedTimers(session), []);
});

// ── a claimed prompt pi takes and then refuses ──

const ids = (session) => savedTimers(session).filter(task => !task.handedOver).map((task) => task.id);
const expired = async () => false;

for (const scenario of ["model error", "pi error after a pass", "error before queued output", "retry succeeds", "success", "aborted", "Escape during retry leaves the error", "reminder succeeded, a steer from another chat then fails", "owner intervened", "phone", "type", "later turn"]) {
  test(`temporary reminder settlement: ${scenario}`, async (t) => {
    const session = makeSession();
    saveTimers(session, [once("mine")]);
    claimed(session);
    const pi = await wake(t, session);
    const assistant = stopReason => session.entries.push({ type: "message", message: { role: "assistant", stopReason,
      ...(stopReason === "error" ? { errorMessage: "private failure" } : {}) } });
    if (scenario === "pi error after a pass") {
      const { state } = readTimerWakeState();
      delete state.wakes[WAKE_ID];
      state.opened[session.id] = { wakeId: WAKE_ID, dueAt: NOW - MIN };
      writeFileSync(timerWakeStatePath(), JSON.stringify(state));
    }
    if (scenario === "retry succeeds") {
      assistant("error");
      assert.deepEqual(readTimerWakeState().state.unsent, []);
    }
    if (scenario === "owner intervened") pi.api.events.emit("botsun:owner-message", { sessionId: session.id });
    if (scenario === "phone" || scenario === "type" || scenario === "later turn") {
      assistant("stop");
      await pi.endTurn();
      if (scenario === "later turn") pi.extension("another prompt");
      else pi[scenario]("my message");
      await settleTicks();
    }
    const steer = scenario.startsWith("reminder succeeded");
    if (steer) {
      assistant("stop");
      pi.api.sendUserMessage("from another chat", { deliverAs: "steer" });
      await settleTicks();
    } else {
      assistant(["retry succeeds", "success"].includes(scenario) ? "stop" : scenario === "aborted" ? "aborted" : "error");
    }
    if (scenario === "error before queued output") session.entries.push({ type: "message", message: { role: "bashExecution" } });
    await pi.endTurn({ aborted: scenario === "aborted", afterQueue: steer ? () => assistant("error") : undefined });
    if (steer) assert.equal(pi.delivered.at(-1), "from another chat");
    if (scenario === "pi error after a pass") assert.equal(readTimerWakeState().state.opened[session.id].wakeId, WAKE_ID);
    else assert.equal(outcome(), "sent");
    await pi.endTurn();
    const { state } = readTimerWakeState();
    const expected = { wakeId: WAKE_ID, sessionId: session.id, dueAt: NOW - MIN, at: Date.now(), reason: "turn-error" };
    assert.deepEqual(state.unsent, scenario.includes("error") ? [expected] : []);
    assert.deepEqual(state.failures, {});
    if (scenario !== "pi error after a pass") assert.equal(outcome(), "sent");
    assert.deepEqual(savedTimers(session), []);
    assert.equal(pi.delivered.filter(text => text.endsWith("say mine")).length, 1);
    assert.deepEqual(pi.refused, []);
  });
}

test("an expired login: the timer is back after a minute, the wake failed, and it arrives with his first message", async (t) => {
  const session = makeSession();
  saveTimers(session, [once("mine"), once("second")]);
  claimed(session);
  const pi = await wake(t, session, { login: expired });
  assert.equal(pi.refused.length, 1);
  assert.equal(outcome(), undefined, "nothing says it was sent");
  t.mock.timers.tick(59_000);
  assert.deepEqual([ids(session), outcome()], [["second"], undefined]);
  t.mock.timers.tick(1_000);
  assert.deepEqual([ids(session), outcome()], [["second", "mine"], "not-started"]);
  assert.ok(pi.notices.some((text) => /not sent \(not-started\)/.test(text)));
  t.mock.timers.tick(HOUR);
  await pi.quiet();
  assert.equal(pi.refused.length, 1, "one try");
  pi.login = async () => true;
  pi.type("hello");
  await pi.quiet();
  assert.equal(pi.delivered[0], "hello");
  assert.deepEqual(pi.delivered.slice(1).map((text) => text.split("\n").at(-1)).sort(), ["say mine", "say second"]);
  assert.deepEqual(ids(session), []);
});

for (const how of ["type", "phone"]) {
  test(`his first message is refused too (${how}): every timer stays saved until one of his starts a turn`, async (t) => {
    const session = makeSession();
    saveTimers(session, [once("mine"), once("second")]);
    claimed(session);
    const pi = await wake(t, session, { login: expired });
    t.mock.timers.tick(MIN);
    assert.equal(outcome(), "not-started");
    pi[how]("hello");
    await settleTicks();
    for (let second = 0; second < 60; second += 10) {
      t.mock.timers.tick(10_000);
      await settleTicks();
    }
    assert.deepEqual(ids(session).sort(), ["mine", "second"]);
    assert.deepEqual(pi.delivered, []);
    assert.equal(pi.refused.length, 2, "the claimed prompt and his message, no timer");

    pi.login = async () => true;
    pi[how]("hello again");
    await pi.quiet();
    t.mock.timers.tick(20_000);
    await pi.quiet();
    assert.equal(pi.delivered[0], "hello again");
    assert.deepEqual(pi.delivered.slice(1).map((text) => text.split("\n").at(-1)).sort(), ["say mine", "say second"]);
    assert.deepEqual(ids(session), []);
    assert.equal(pi.refused.length, 2);
  });
}

test("temporary held one-shot refused after the owner turn remains retryable", async t => {
  const session = makeSession();
  saveTimers(session, [once("mine"), once("second")]);
  claimed(session);
  const pi = await wake(t, session);
  await pi.quiet();
  pi.type("ready");
  await settleTicks();
  pi.login = expired;
  await pi.quiet();
  assert.equal(savedTimers(session)[0]?.handedOver?.wakeId, WAKE_ID);
  t.mock.timers.tick(MIN);
  assert.deepEqual(ids(session), ["second"]);
  pi.login = async () => true;
  pi.type("again");
  await pi.quiet();
  assert.match(pi.delivered.at(-1), /say second$/);
  assert.deepEqual(ids(session), []);
});

test("temporary successful wake keeps overdue work saved after a refused owner reply", async t => {
  const session = makeSession();
  saveTimers(session, [once("mine"), once("second")]);
  claimed(session);
  const pi = await wake(t, session);
  await pi.quiet();
  pi.login = expired;
  pi.phone("hello");
  await settleTicks();
  t.mock.timers.tick(20_000);
  await settleTicks();
  assert.deepEqual(ids(session), ["second"]);
  assert.deepEqual(pi.refused, ["hello"]);
  pi.login = async () => true;
  pi.extension("not the owner");
  await pi.quiet();
  assert.deepEqual(ids(session), ["second"]);
  pi.type("ready");
  await pi.quiet();
  assert.match(pi.delivered.at(-1), /say second$/);
  assert.deepEqual(ids(session), []);
});

test("a turn that starts after 61 s: delivered once, and not listed any more", async (t) => {
  const session = makeSession();
  saveTimers(session, [once("mine"), once("second")]);
  claimed(session);
  let unlock;
  const pi = await wake(t, session, { login: () => new Promise((resolve) => { unlock = resolve; }) });
  t.mock.timers.tick(61_000);
  assert.deepEqual(ids(session), ["second", "mine"]);
  pi.login = async () => true;
  unlock(true);
  await pi.quiet();
  assert.deepEqual(ids(session), ["second"]);
  pi.type("hello");
  await pi.quiet();
  assert.equal(pi.delivered.filter((text) => /say mine$/.test(text)).length, 1);
  assert.equal(pi.delivered.length, 3);
});

test("queued into another agent's long turn, the claimed prompt is waited for, not sent twice", async (t) => {
  const session = makeSession();
  saveTimers(session, [once("mine")]);
  claimed(session);
  // The other agent's words arrive while pi still checks the login for the claimed prompt.
  let checks = 0;
  let unlock;
  const pi = await wake(t, session, { login: () => (checks++ === 0 ? new Promise((resolve) => { unlock = resolve; }) : Promise.resolve(true)) });
  pi.extension("from another agent");
  await settleTicks();
  unlock(true);
  await settleTicks();
  assert.deepEqual(pi.delivered, ["from another agent"]);
  t.mock.timers.tick(5 * MIN);
  assert.deepEqual([ids(session), pi.busy()], [[], true]);
  await pi.quiet();
  assert.equal(outcome(), "sent");
  assert.equal(pi.delivered.filter((text) => /say mine$/.test(text)).length, 1);
});

test("he writes while the refused prompt is still waited for: his message, then the reminder, once", async (t) => {
  const session = makeSession();
  saveTimers(session, [once("mine"), once("second")]);
  claimed(session);
  const pi = await wake(t, session, { login: expired });
  t.mock.timers.tick(30_000);
  pi.login = async () => true;
  pi.type("hello");
  await pi.quiet();
  assert.deepEqual(pi.delivered, ["hello"]);
  t.mock.timers.tick(30_000);
  assert.equal(outcome(), "not-started");
  t.mock.timers.tick(20_000);
  await pi.quiet();
  assert.deepEqual(pi.delivered.slice(1).map((text) => text.split("\n").at(-1)).sort(), ["say mine", "say second"]);
  assert.deepEqual(ids(session), []);
});

for (const [how, leave] of [
  ["/reload", async (t, pi) => { await reload(t, pi, [guardian, scheduler]); t.mock.timers.tick(MIN); }],
  ["/quit", (_t, pi) => pi.shutdown()],
]) {
  test(`${how} before the refusal is known loses nothing`, async (t) => {
    const session = makeSession();
    saveTimers(session, [once("mine")]);
    claimed(session);
    const pi = await wake(t, session, { login: expired });
    assert.deepEqual(ids(session), []);
    await leave(t, pi);
    assert.deepEqual([ids(session), outcome()], [["mine"], "not-started"]);
  });
}

test("a claimed timer pi refuses at once is a failure too", async (t) => {
  const session = makeSession();
  saveTimers(session, [once("mine")]);
  claimed(session);
  await wake(t, session, { beforeStart: (pi) => { pi.api.sendUserMessage = () => { throw new Error("stale"); }; } });
  assert.deepEqual([ids(session), outcome()], [["mine"], "not-started"]);
});

// ── the last check, inside pi ──

for (const [name, setup, reason] of [
  ["the wake is gone", (s) => claimed(s, {}, { wakes: {} }), undefined],
  ["the wake is another chat's", (s) => claimed(s, { sessionId: "other" }), "wake-gone"],
  ["the wake already failed", (s) => claimed(s, { outcome: { reason: "no-start", at: NOW } }), "no-start"],
  ["the switch went off", (s) => { claimed(s); switchOn(false); }, "switch-off"],
  ["the switch file is gone", (s) => { claimed(s); rmSync(timerWakeSwitchPath()); }, "switch-off"],
  ["the switch was turned off and on again", (s) => { claimed(s); switchOn(true, NOW); }, "switch-off"],
  ["the chat was muted", (s) => claimed(s, {}, { mutes: { [s.id]: NOW } }), "muted"],
  ["the state file is gone", (s) => { claimed(s); rmSync(timerWakeStatePath()); }, undefined],
  ["the state file is damaged", (s) => { claimed(s); writeFileSync(timerWakeStatePath(), "{"); }, undefined],
  ["the timer has another due time", (s) => claimed(s, { dueAt: NOW - 2 * MIN }), "timer-gone"],
  ["the timer isn't in the chat", (s) => claimed(s, { timerId: "other" }), "timer-gone"],
]) {
  test(`sends nothing and holds everything: ${name}`, async (t) => {
    const session = makeSession();
    saveTimers(session, [once("mine"), once("second")]);
    const pi = await wake(t, session, { beforeStart: () => setup(session) });
    assert.deepEqual(pi.delivered, []);
    assert.equal(outcome(), reason);
    assert.deepEqual(savedTimers(session).map((task) => task.id), ["mine", "second"]);
    pi.type("hello");
    await pi.quiet();
    assert.equal(pi.delivered.length, 3, "all of them after his message");
  });
}

for (const [name, task] of [["an agent's", { source: "agent" }], ["one marked --no-wake", { timerWake: "never" }], ["a paused one", { paused: true }]]) {
  test(`a claim for ${name} timer sends nothing`, async (t) => {
    const session = makeSession();
    saveTimers(session, [once("mine", task)]);
    claimed(session);
    const pi = await wake(t, session);
    assert.deepEqual(pi.delivered, []);
    assert.equal(outcome(), "timer-gone");
  });
}

const answers = (...given) => (api) => api.events.on("approval-guardian:status", ({ reply }) => given.forEach((answer) => reply(answer)));
for (const [name, extension] of [
  ["no guardian", () => {}],
  ["bypassed", answers({ bypassed: true })],
  ["two answers", answers({ bypassed: false }, { bypassed: false })],
  ["a late answer", (api) => api.events.on("approval-guardian:status", ({ reply }) => setImmediate(() => reply({ bypassed: false })))],
  ["bypassed left out", answers({})],
  ["bypassed not a boolean", answers({ bypassed: 0 })],
  ["no answer at all in it", answers(undefined)],
]) {
  test(`the guardian must say it is on: ${name}`, async (t) => {
    const session = makeSession();
    saveTimers(session, [once("mine")]);
    claimed(session);
    const pi = await wake(t, session, { extensions: [extension, scheduler] });
    assert.deepEqual(pi.delivered, []);
    assert.equal(outcome(), "guardian-off");
  });
}

{
  const other = process.ppid;
  const record = (session, fields = {}) => writeFileSync(lifecyclePath(session.id), JSON.stringify({
    v: 1, sessionFile: session.file, cwd: session.cwd, host: hostname(), pid: other, pidStart: processStart(other),
    liveSince: NOW - MIN, lastSeen: NOW - MIN, state: "live", opener: "manual", ...fields,
  }));
  const entry = (session, fields = {}) => ({ sessionFile: session.file, cwd: session.cwd, host: hostname(), liveSince: 1, count: 1, updatedAt: 1, ...fields });
  const index = (sessions) => writeFileSync(indexPath(), JSON.stringify({ v: 1, sessions }));
  const cases = {
    "opened by hand during boot": (s) => record(s),
    "no start time": (s) => record(s, { pidStart: undefined }),
    "on another host": (s) => record(s, { host: "elsewhere" }),
    "an unreadable lifecycle file": (s) => writeFileSync(lifecyclePath(s.id), "{"),
    "a lifecycle file of another shape": (s) => writeFileSync(lifecyclePath(s.id), "{}"),
    "held in the index": (s) => index({ [s.id]: entry(s, { pid: other, pidStart: processStart(other) }) }),
    "held in the index, no start": (s) => index({ [s.id]: entry(s, { pid: other }) }),
    "held in the index on another host": (s) => index({ [s.id]: entry(s, { pid: other, host: "elsewhere" }) }),
    "a corrupt index": () => writeFileSync(indexPath(), "{"),
    "an unreadable index": () => mkdirSync(indexPath()),
    "a malformed entry": (s) => index({ [s.id]: { ...entry(s), count: "one" } }),
  };
  const read = (path) => { try { return readFileSync(path, "utf8"); } catch (error) { return error.code; } };
  for (const [name, setup] of Object.entries(cases)) test(`a woken pi leaves and changes neither file: ${name}`, async (t) => {
    const session = makeSession();
    saveTimers(session, [once("mine")]);
    claimed(session);
    setup(session);
    const before = [read(lifecyclePath(session.id)), read(indexPath())];
    const pi = await wake(t, session);
    assert.equal(pi.shutdowns, 1, name);
    await pi.endTurn();
    await pi.shutdown();
    assert.deepEqual([read(lifecyclePath(session.id)), read(indexPath())], before, name);
    assert.deepEqual(pi.delivered, [], name);
    assert.match(outcome(), name === "opened by hand during boot" || name === "held in the index" ? /^open-elsewhere$/ : /^cannot-tell$/, name);
  });
}

async function temporaryChild(t, session, waking, action) {
  const child = childProcess.spawn(process.execPath, ["--input-type=module", "-e", `
    import { fakePi } from './test/helpers/woken-pi.mjs';
    import { appendFileSync, existsSync } from 'node:fs';
    import scheduler from './packages/scheduler/extensions/session-scheduler.ts';
    process.env.PI_SCHEDULER_DIR = ${JSON.stringify(schedulerDir)};
    process.env.BOEHSLINE_ENABLE = 'scheduler-tool';
    const session = ${JSON.stringify(session)};
    if (${waking}) Object.assign(process.env, { PI_TIMER_WAKE_SESSION: session.id, PI_TIMER_WAKE_ID: '${WAKE_ID}' });
    Date.now = () => ${NOW};
    const pi = await fakePi(session, [${guardian.toString()}, scheduler]).load();
    process.on('message', () => {});
    ${action}
  `], { stdio: ["ignore", "inherit", "inherit", "ipc"] });
  t.after(() => { if (child.connected) child.kill("SIGKILL"); });
  return child;
}

for (const signal of [false, true]) test(`temporary unanswered ${signal ? "signal" : "user"} close stays muted across an immediate look`, async t => {
  const session = makeSession();
  saveTimers(session, [once("mine"), once("later", { nextRunAt: NOW + HOUR })]);
  claimed(session);
  const pi = await wake(t, session);
  await pi.quiet();
  if (signal) globalThis[Symbol.for("pi-boehsline.scheduler.lifecycle")].signal = "SIGHUP";
  await pi.shutdown();
  if (!signal) assert.ok(readTimerWakeState().state.mutes[session.id]);
  newProcess();
  const look = await fakePi(session, [scheduler]).load();
  await look.start();
  await look.shutdown();
  assert.ok(readTimerWakeState().state.mutes[session.id]);
});

for (const action of ["event", "manual", "type", "phone", "once"]) {
  test(`temporary mute across ${action} and close`, async (t) => {
    const session = makeSession();
    claimed(session, {}, { wakes: {}, mutes: { [session.id]: NOW - MIN } });
    const pi = await fakePi(session, [scheduler]).load();
    await pi.start();
    if (action === "event") pi.extension("event");
    if (action === "type" || action === "phone") pi[action]("hello");
    if (action === "once") await pi.commands.get("once").handler("2h hello", pi.ctx);
    await pi.quiet();
    await pi.shutdown();
    assert.equal(session.id in readTimerWakeState().state.mutes, ["event", "manual"].includes(action));
  });
}

test("temporary chat: explicit restart in a fresh process catches up the held one-shot", { timeout: 8000 }, async (t) => {
  const session = makeSession();
  saveTimers(session, [once("mine"), once("held")]);
  claimed(session);
  const pi = await wake(t, session);
  await pi.quiet();
  assert.deepEqual(ids(session), ["held"]);
  await pi.shutdown();
  const child = await temporaryChild(t, session, false, `
    await pi.start();
    await new Promise(resolve => setTimeout(resolve, 30));
    await pi.quiet();
    process.send(pi.delivered);
  `);
  const [delivered] = await nextEvent(child, "message");
  assert.deepEqual(delivered.map(text => text.split("\n").at(-1)), ["say held"]);
});

for (const phase of ["before", "recorded", "rescheduled", "legacy snapshot", "after"]) {
  test(`temporary session SIGKILL ${phase} turn: restore only undelivered reminder`, { timeout: 8000 }, async (t) => {
    const session = makeSession();
    saveTimers(session, [once("mine")]);
    claimed(session, {}, { spent: { mine: NOW } });
    const child = await temporaryChild(t, session, true, `
      const append = entry => appendFileSync(session.file, JSON.stringify(entry) + '\\n');
      const store = pi.api.appendEntry;
      pi.api.appendEntry = (customType, data) => {
        store(customType, data);
        append({type:'custom', customType, data});
      };
      const send = pi.api.sendUserMessage;
      pi.api.sendUserMessage = (text, options) => {
        if ('${phase}' === 'before') return process.send('pending');
        append({type:'message', message:{role:'user', content:text}});
        if ('${phase}' === 'legacy snapshot') {
          append(session.entries.at(-1));
          return process.send('legacy');
        }
        if ('${phase}' === 'recorded') return process.send('recorded');
        send(text, options);
      };
      pi.api.on('agent_settled', () => process.send('started'));
      await pi.start();
      if ('${phase}' === 'rescheduled') {
        while (!pi.delivered.length) await new Promise(resolve => setTimeout(resolve, 5));
        await pi.tools.get('schedule').execute('follow', { action: 'once', when: '2h', prompt: 'another' }, undefined, undefined, pi.ctx);
        process.send('rescheduled');
      }
      if ('${phase}' === 'after') await pi.quiet();
    `);
    await nextEvent(child, "message");
    child.kill("SIGKILL");
    await nextEvent(child, "exit");
    session.entries.push(...readFileSync(session.file, "utf8").trim().split("\n").slice(1).map(line => JSON.parse(line)));
    if (phase === "rescheduled") assert.deepEqual(savedTimers(session).map(task => [task.prompt, task.source]), [["another", "agent"]]);
    else if (phase === "after") assert.deepEqual(savedTimers(session), []);
    else assert.equal(savedTimers(session)[0]?.handedOver?.wakeId, WAKE_ID);
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: NOW });
    const pi = await fakePi(session, [scheduler]).load();
    await pi.start();
    t.mock.timers.tick(1);
    await pi.quiet();
    assert.equal(pi.delivered.length, phase === "before" ? 1 : 0);
    assert.deepEqual(readTimerWakeState().state.spent, { mine: NOW });
    await pi.shutdown();
  });
}

test("temporary last reminder waits on login: a second pi leaves without an index entry", { timeout: 8000 }, async t => {
  const session = makeSession();
  saveTimers(session, [once("mine")]);
  claimed(session);
  const first = await temporaryChild(t, session, true, `
    pi.login = () => new Promise(() => process.send(session.entries));
    await pi.start();
  `);
  [session.entries] = await nextEvent(first, "message");
  assert.equal(readSessionIndex().index.sessions[session.id], undefined);
  assert.equal(savedTimers(session)[0].handedOver.wakeId, WAKE_ID);
  const second = await fakePi(session, [scheduler]).load();
  await second.start();
  await second.quiet();
  assert.equal(second.shutdowns, 1);
  assert.equal(second.notices.length, 1);
  assert.deepEqual(second.delivered, []);
  assert.equal(readLifecycle(session.id).pid, first.pid);
  await second.shutdown();
});

for (const wakeFirst of [true, false]) {
  test(`temporary concurrent readers: ${wakeFirst ? "wake" : "manual"} publishes first`, { timeout: 8000 }, async (t) => {
    const session = makeSession();
    saveTimers(session, [once("mine", { nextRunAt: NOW + HOUR })]);
    const start = async (waking) => {
      const child = await temporaryChild(t, session, waking, `
        Object.defineProperty(pi.ctx, 'cwd', { get() {
          if (!existsSync(session.file + '.go')) {
            process.send('writing');
            for (let i=0; i<300 && !existsSync(session.file + '.go'); i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10);
          }
          return session.cwd;
        }});
        process.send('ready');
        await new Promise(resolve => process.once('message', resolve));
        await pi.start();
        process.send({ exits: pi.shutdowns, notices: pi.notices });
      `);
      await nextEvent(child, "message");
      return child;
    };
    const first = await start(wakeFirst);
    const second = await start(!wakeFirst);
    first.send("start");
    await nextEvent(first, "message");
    const locked = existsSync(`${lifecyclePath(session.id)}.lock`);
    second.send("start");
    const finished = Promise.all([nextEvent(first, "message"), nextEvent(second, "message")]);
    await new Promise(resolve => setTimeout(resolve, 75));
    writeFileSync(session.file + ".go", "");
    const [[a], [b]] = await finished;
    assert.equal(locked, true);
    assert.equal(a.exits, 0);
    assert.equal(b.exits, 1);
    assert.equal(readLifecycle(session.id).pid, first.pid);
    assert.equal(readSessionIndex().index.sessions[session.id].pid, first.pid);
  });
}

test("temporary unavailable session lock: a wake leaves", async (t) => {
  const session = makeSession();
  mkdirSync(`${lifecyclePath(session.id)}.lock`);
  const pi = await wake(t, session);
  assert.equal(pi.shutdowns, 1);
  assert.equal(existsSync(lifecyclePath(session.id)), false);
});

for (const [timerWakeId, shutdowns] of [[undefined, 0], [WAKE_ID, 1]]) {
  test(`temporary unavailable session lock: a chat opened by hand ${shutdowns ? "leaves only for a live timer pi" : "stays open"}`, async (t) => {
    const session = makeSession();
    writeFileSync(lifecyclePath(session.id), JSON.stringify({
      v: 1, sessionFile: session.file, cwd: session.cwd, host: hostname(), pid: process.ppid, liveSince: 1, lastSeen: 1, state: "live", opener: "manual",
      ...(timerWakeId ? { timerWakeId } : {}),
    }));
    mkdirSync(`${lifecyclePath(session.id)}.lock`);
    const pi = await fakePi(session, [scheduler]).load();
    await pi.start();
    assert.equal(pi.shutdowns, shutdowns);
    await pi.shutdown();
  });
}

test("a woken pi leaves when ps fails for a live holder", async (t) => {
  const session = makeSession();
  saveTimers(session, [once("mine")]);
  claimed(session);
  writeFileSync(lifecyclePath(session.id), JSON.stringify({
    v: 1, sessionFile: session.file, cwd: session.cwd, host: hostname(), pid: process.ppid, pidStart: "Thu Dec 24 10:00:00 2026",
    liveSince: 1, lastSeen: 1, state: "live", opener: "manual",
  }));
  const ps = t.mock.method(childProcess, "spawnSync", () => ({ error: new Error("ETIMEDOUT"), stdout: "" }));
  syncBuiltinESMExports();
  try {
    const pi = await wake(t, session);
    assert.equal(pi.shutdowns, 1);
    assert.equal(outcome(), "cannot-tell");
  } finally {
    ps.mock.restore();
    syncBuiltinESMExports();
  }
});

test("a holder that died, or whose pid is another process now, doesn't stop it", async (t) => {
  const dead = childProcess.spawnSync(process.execPath, ["-e", "0"]).pid;
  for (const [pid, pidStart] of [[dead, "Thu Dec 24 10:00:00 2026"], [process.ppid, "Thu Dec 24 10:00:00 1999"]]) {
    newProcess();
    const session = makeSession();
    saveTimers(session, [once("mine")]);
    claimed(session);
    writeFileSync(lifecyclePath(session.id), JSON.stringify({
      v: 1, sessionFile: session.file, cwd: session.cwd, host: hostname(), pid, pidStart, liveSince: 1, lastSeen: 1, state: "live", opener: "manual",
    }));
    const pi = await wake(t, session);
    assert.equal(pi.shutdowns, 0);
    assert.equal(pi.delivered.length, 1);
  }
});

test("both variables are gone after the first session start, and mean nothing in another chat or a later one", async (t) => {
  const session = makeSession();
  saveTimers(session, [once("mine")]);
  claimed(session);
  const other = makeSession();
  saveTimers(other, [once("others")]);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: NOW });
  t.clock = true;
  process.env.PI_TIMER_WAKE_ID = WAKE_ID;
  process.env.PI_TIMER_WAKE_SESSION = session.id;
  const pi = await fakePi(other, [guardian, scheduler]).load();
  await pi.start();
  assert.equal(process.env.PI_TIMER_WAKE_ID, undefined);
  assert.equal(process.env.PI_TIMER_WAKE_SESSION, undefined);
  t.mock.timers.tick(1);
  await pi.quiet();
  assert.equal(pi.delivered.length, 1, "an ordinary resume: its own timer catches up");
  assert.equal(readLifecycle(other.id).opener, "manual");
  await pi.shutdown("resume");

  process.env.PI_TIMER_WAKE_ID = WAKE_ID;
  process.env.PI_TIMER_WAKE_SESSION = session.id;
  const later = await fakePi(session, [guardian, scheduler]).load();
  await later.start("resume");
  t.mock.timers.tick(1);
  await later.quiet();
  assert.equal(readLifecycle(session.id).opener, "manual", "not this process's first session");
  assert.equal(process.env.PI_TIMER_WAKE_ID, undefined);
  await later.shutdown();
});

// ── what may wake a chat ──

test("only the owner's own one-shot without --no-wake is wakeable", () => {
  for (const source of [undefined, "agent"]) {
    for (const make of [once, loop]) {
      for (const mark of [{}, { wake: "crash" }, { wake: "always" }, { timerWake: "never" }]) {
        const found = wakeableTimers([make("x", { ...(source ? { source } : {}), ...mark })]).length;
        assert.equal(found, source === undefined && make === once && !mark.timerWake ? 1 : 0, JSON.stringify([source, make.name, mark]));
      }
    }
  }
  const until = (misfire) => wakeableTimers([once("x", { misfire })])[0]?.until;
  assert.equal(until(undefined), NOW - MIN + 24 * HOUR);
  assert.equal(until(HOUR), NOW - MIN + HOUR);
  assert.equal(until("always"), NOW - MIN + 24 * HOUR, "never more than a day");
  assert.equal(until("skip"), undefined);
  assert.deepEqual(wakeableTimers([once("x", { paused: true })]), []);
});

for (const mode of ["absent", "off"]) {
  test(`with the switch ${mode}, the index follows edits and cancellations without authorizing a claim`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: NOW });
    if (mode === "off") switchOn(false);
    const session = makeSession();
    saveTimers(session, [once("mine", { nextRunAt: NOW + HOUR }), once("other", { nextRunAt: NOW + 3 * HOUR })]);
    const pi = await fakePi(session, [scheduler]).load();
    await pi.start();
    const row = (id, dueAt) => ({ id, dueAt, until: dueAt + 24 * HOUR });
    const other = row("other", NOW + 3 * HOUR);
    const check = (...rows) => {
      const entry = readSessionIndex().index.sessions[session.id];
      assert.deepEqual(entry.wakeable, rows);
      assert.equal("since" in entry, false);
    };
    check(row("mine", NOW + HOUR), other);
    await pi.commands.get("once").handler("edit mine 2h moved", pi.ctx);
    check(row("mine", NOW + 2 * HOUR), other);
    await pi.commands.get("once").handler("cancel mine", pi.ctx);
    check(other);
    await pi.shutdown();
    check(other);

    setTimerWake(true, NOW);
    t.mock.timers.tick(3 * HOUR);
    const deps = { ...defaultWakeDeps(import.meta.filename), env: { HOME: scratch } };
    assert.deepEqual(await claimTimerWake(deps), { enabled: true, failures: [], chats: [], opened: [], muted: [] });
  });
}

for (const [name, excluded] of [
  ["loop", loop("again")],
  ["agent timer", once("agent", { source: "agent" })],
  ["paused timer", once("paused", { paused: true })],
  ["--misfire=skip", once("skip", { misfire: "skip" })],
  ["--no-wake", once("never", { timerWake: "never" })],
]) {
  test(`with waking off, the reminder index excludes ${name}`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: NOW });
    switchOn(false);
    const session = makeSession();
    const dueAt = NOW + HOUR;
    saveTimers(session, [once("mine", { nextRunAt: dueAt }), { ...excluded, nextRunAt: dueAt }]);
    const pi = await fakePi(session, [scheduler]).load();
    await pi.start();
    await pi.shutdown();
    const entry = readSessionIndex().index.sessions[session.id];
    assert.deepEqual(entry.wakeable, [{ id: "mine", dueAt, until: dueAt + 24 * HOUR }]);
    assert.equal("since" in entry, false);
  });
}

test("a live timer fires normally and the index follows the wake switch", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: NOW });
  const session = makeSession();
  saveTimers(session, [once("mine", { nextRunAt: NOW + HOUR })]);
  const pi = await fakePi(session, [guardian, scheduler]).load();
  await pi.start();
  assert.deepEqual(readdirSync(schedulerDir).sort(), ["session-timers.json", "sessions"], "neither timer-wake file");
  const entry = readSessionIndex().index.sessions[session.id];
  assert.deepEqual(entry.wakeable, [{ id: "mine", dueAt: NOW + HOUR, until: NOW + 25 * HOUR }]);
  assert.equal("since" in entry, false);
  assert.equal(pi.emitted.includes("approval-guardian:status"), false);
  t.mock.timers.tick(HOUR);
  await pi.quiet();
  assert.deepEqual(pi.delivered, ["say mine"], "a live timer, no prefix, no hold");

  await pi.commands.get("once").handler("2h mine", pi.ctx);
  const [timer] = savedTimers(session);
  switchOn();
  t.mock.timers.tick(MIN);
  assert.deepEqual(readSessionIndex().index.sessions[session.id].wakeable, [{ id: timer.id, dueAt: timer.nextRunAt, until: timer.nextRunAt + 24 * HOUR }], "an open chat follows the switch within a minute");
  assert.equal(readSessionIndex().index.sessions[session.id].since, NOW - 2 * HOUR);
  switchOn(true, NOW);
  t.mock.timers.tick(MIN);
  assert.equal(readSessionIndex().index.sessions[session.id].since, NOW);
  await pi.commands.get("once").handler(`edit ${timer.id} 2h --no-wake mine`, pi.ctx);
  assert.equal(savedTimers(session)[0].timerWake, "never");
  assert.equal("wakeable" in readSessionIndex().index.sessions[session.id], false);
  await pi.shutdown();
});

for (const [name, make] of [
  ["loop", () => loop("again", { wake: "always", nextRunAt: NOW + HOUR })],
  ["agent reminder", () => once("agent", { source: "agent", wake: "always", nextRunAt: NOW + HOUR })],
]) {
  test(`temporary session with only this timer never publishes a reminder row: ${name}`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: NOW });
    const session = makeSession();
    saveTimers(session, [make()]);
    switchOn();
    const pi = await fakePi(session, [scheduler]).load();
    await pi.start();
    await pi.shutdown();
    const entry = readSessionIndex().index.sessions[session.id];
    assert.equal(entry.count, 1);
    assert.equal(entry.wakeable, undefined);
    assert.deepEqual(pi.delivered, []);
  });
}

test("an agent's one-shot becomes the owner's, and wakeable, with /once edit", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: NOW });
  const session = makeSession();
  saveTimers(session, [once("a1", { source: "agent", nextRunAt: NOW + HOUR })]);
  switchOn();
  const pi = await fakePi(session, [scheduler]).load();
  await pi.start();
  const wakeable = () => readSessionIndex().index.sessions[session.id].wakeable;
  assert.equal(wakeable(), undefined);
  await pi.commands.get("once").handler("edit a1 2h mine now", pi.ctx);
  assert.deepEqual(wakeable().map((timer) => timer.id), ["a1"]);
  await pi.shutdown();
});

// ── background jobs ──

const waitFor = async (done) => {
  for (const end = performance.now() + 8_000; !done(); ) {
    if (performance.now() > end) assert.fail("timed out");
    await settleTicks();
  }
};

/** A job that ended while the chat was closed, as bg's registry has it. */
function endedJob(session) {
  const id = "abc123";
  const logPath = join(process.env.PI_BG_DIR, `${id}.log`);
  for (const dir of [process.env.PI_BG_DIR, process.env.PI_BG_STATE_DIR]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(logPath, "built\n");
  writeFileSync(`${logPath}.exit`, "0\n", { mode: 0o600 });
  const pid = childProcess.spawnSync(process.execPath, ["-e", "0"]).pid;
  writeFileSync(join(process.env.PI_BG_STATE_DIR, `${session.id}.json`), JSON.stringify({ v: 1, sessionId: session.id, savedAt: NOW, jobs: [
    { id, name: "build", command: "make", cwd: scratch, logPath, pid, pidStart: "Thu Dec 24 10:00:00 2026", startedAt: NOW - HOUR, killedByUser: false, seenAt: NOW },
  ] }), { mode: 0o600 });
}

for (const [order, extensions] of [["bg first", [guardian, bg, scheduler]], ["scheduler first", [guardian, scheduler, bg]]]) {
  for (const how of ["type", "phone"]) {
    test(`a finished job and a held timer both arrive once after his message, his first (${order}, ${how})`, async (t) => {
      const session = makeSession();
      saveTimers(session, [once("mine", { nextRunAt: NOW + HOUR }), once("second")]);
      claimed(session);
      endedJob(session);
      const first = await wake(t, session, { extensions });
      await waitFor(() => first.notices.some((text) => /bg abc123 finished; it reports after your first message/.test(text)));
      assert.deepEqual(first.delivered, []);
      const pi = await reload(t, first, extensions);
      await waitFor(() => pi.notices.some((text) => /bg abc123 finished/.test(text)));
      assert.deepEqual(pi.delivered, [], "also after /reload");
      pi[how]("hello");
      await pi.quiet();
      assert.equal(pi.delivered[0], "hello");
      assert.equal(pi.delivered.filter((text) => /say second/.test(text)).length, 1);
      assert.equal(pi.delivered.filter((text) => /^\[bg abc123\]/.test(text)).length, 1);
      assert.equal(pi.delivered.length, 3);
      assert.deepEqual(pi.refused, []);
    });
  }
}

test("during /reload, a job that reports before the scheduler has started is held too", async (t) => {
  const session = makeSession();
  saveTimers(session, [once("mine", { nextRunAt: NOW + HOUR })]);
  claimed(session);
  endedJob(session);
  let pi;
  const slow = (api) => api.on("session_start", async (event) => {
    if (event.reason !== "reload") return;
    t.mock.timers.tick(1);
    await waitFor(() => pi.delivered.length > 0 || pi.notices.some((text) => /bg abc123 finished/.test(text)));
  });
  const extensions = [guardian, bg, slow, scheduler];
  const first = await wake(t, session, { extensions });
  await waitFor(() => first.notices.some((text) => /bg abc123 finished/.test(text)));
  await first.shutdown("reload");
  pi = await fakePi(session, extensions).load();
  t.after(() => pi.shutdown());
  await pi.start("reload");
  await settleTicks();
  assert.deepEqual(pi.delivered, []);
  assert.ok(pi.notices.some((text) => /reports after your first message/.test(text)));
});

test("a pi started by a wake whose scheduler doesn't answer holds its job reports", async (t) => {
  const session = makeSession();
  endedJob(session);
  const pi = await wake(t, session, { extensions: [bg] });
  await waitFor(() => pi.notices.some((text) => /bg abc123 finished/.test(text)));
  assert.deepEqual(pi.delivered, []);
});

test("without a wake, a job that ended while closed reports as today", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: NOW });
  const session = makeSession();
  endedJob(session);
  const pi = await fakePi(session, [bg, scheduler]).load();
  await pi.start("resume");
  t.mock.timers.tick(1);
  await waitFor(() => pi.delivered.length === 1);
  assert.match(pi.delivered[0], /^\[bg abc123\]/);
  await pi.quiet();
  await pi.shutdown();
});

test("a background script's result waits too, also across /reload", async (t) => {
  const session = makeSession();
  saveTimers(session, [once("mine", { nextRunAt: NOW + HOUR })]);
  claimed(session);
  let finish;
  const codemode = (api) => registerBgCodemode(api, { runner: () => new Promise((resolve) => { finish = resolve; }) });
  const first = await wake(t, session, { extensions: [guardian, codemode, scheduler] });
  await first.tools.get("codemode_bg").execute("c", { code: "return 1", name: "script" }, undefined, undefined, { ...first.ctx, executeTool() {} });
  await settleTicks();
  finish({ content: [{ type: "text", text: "done" }] });
  await settleTicks();
  assert.deepEqual(first.delivered, []);
  assert.ok(first.notices.some((text) => /reports after your first message/.test(text)));
  const pi = await reload(t, first, [guardian, codemode, scheduler]);
  pi.type("hello");
  await pi.quiet();
  assert.equal(pi.delivered.length, 2);
  assert.match(pi.delivered[1], /codemode_bg .* succeeded/);
});

// ── the guardian wrapper ──

test("the guardian answers only after its session start, and never says it is on while bypassed", async (t) => {
  process.env.BOEHSLINE_ENABLE = "approval-guardian";
  t.after(() => { delete process.env.BOEHSLINE_ENABLE; });
  const { default: wrapper } = await import("../extensions/opt-in/approval-guardian/index.ts");
  const pi = await fakePi(makeSession(), [wrapper]).load();
  const ask = () => {
    const given = [];
    pi.api.events.emit("approval-guardian:status", { reply: (answer) => given.push(answer) });
    return given;
  };
  const slot = Symbol.for("pi-approval-guardian.temporary-bypass");
  const say = (active) => pi.api.events.emit("approval-guardian:temporary-bypass-state", { active });
  assert.deepEqual(ask(), [], "before session_start");
  await pi.start();
  assert.deepEqual(ask(), [{ bypassed: false }]);
  say(true);
  assert.deepEqual(ask(), [{ bypassed: true }]);
  say(false);
  assert.deepEqual(ask(), [{ bypassed: false }]);
  globalThis[slot] = { sessionFile: "x" };
  assert.deepEqual(ask(), [{ bypassed: true }], "the slot alone, no event");
  say(false);
  assert.deepEqual(ask(), [{ bypassed: true }], "the slot over a false event");
  delete globalThis[slot];
  pi.api.events.emit("approval-guardian:status", undefined);
  pi.api.events.emit("approval-guardian:status", { reply: "no" });
  assert.equal(existsSync(join(scratch, "approval-guardian")), false, "asking changes nothing");
});
