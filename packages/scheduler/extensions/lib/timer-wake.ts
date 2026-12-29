/**
 * The timer wake's decisions: which closed chat, if any, is opened again for a
 * one-shot its owner set, and what became of the ones before it.
 *
 * Botsun's host loop calls `claimTimerWake` once a minute and opens at most the
 * one chat it names; the window it opens runs `timerWakeExec`, which checks
 * everything again and starts pi; the scheduler inside that pi checks last
 * (lib/woken.ts). Nothing here opens a terminal.
 *
 * A timer is saved as spent before its chat is opened, so a crash anywhere
 * after that means one wake too few, never one too many. Only a release (a
 * refusal before any window was asked for) makes it claimable again.
 *
 * With the switch off this writes nothing at all.
 */

import { createHash, randomBytes } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, sep } from "node:path";
import { pathToFileURL } from "node:url";

import { type LifecycleRecord, SESSION_ID_RE, lifecyclePath, readLifecycle } from "./lifecycle.ts";
import { withLockedFile } from "./locked-file.ts";
import { type ProcessProbe } from "./process-identity.ts";
import { type SessionIndexEntry, readSessionIndex } from "./session-index.ts";
import {
  StateLost,
  TIMER_WAKE_ID_ENV,
  TIMER_WAKE_SESSION_ENV,
  type TimerWake,
  type TimerWakeState,
  WAKE_ID_RE,
  WAKE_SENT,
  emptyTimerWakeState,
  noteOutcome,
  readTimerWakeState,
  readTimerWakeSwitch,
  timerWakeStatePath,
  timerWakeSwitchPath,
  withTimerWakeState,
  writePrivateJson,
} from "./timer-wake-state.ts";
import {
  type WakeDeps,
  type WakeExecDeps,
  appendWakeLog,
  classifyClose,
  readSessionHeader,
  readWakeConfig,
  resolvePi,
} from "./wake.ts";
import { otherPi, wakeStanding } from "./woken.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** A timer with less than this left before it is too late isn't worth a chat. */
export const MIN_LEFT_MS = 2 * MINUTE;
/** Nothing wakes this long after a boot or after the Mac slept. */
export const QUIET_MS = 5 * MINUTE;
/** Two passes further apart than this: the Mac was asleep, or nobody was asking. */
export const GAP_MS = 3 * MINUTE;
/** A wake nobody is starting has failed by then; one still starting (a trust prompt) by STUCK_MS. */
export const NO_START_MS = 3 * MINUTE;
export const STUCK_MS = 10 * MINUTE;
/** A close this recent may still turn out to be the Mac shutting down. */
export const CLOSE_SETTLE_MS = 2 * MINUTE;
export const LOOKUP_HOLD_MS = 30 * MINUTE;
export const FAILURES_STOP = 2;
export const LIMITS = { minute: 1, hour: 4, day: 12, waiting: 3 };
const KEEP_MS = 7 * DAY;

/** The release reason that means Botsun's own row for the claim was never saved. */
export const AUDIT_FAILED = "audit-failed";
const REASON_RE = /^[a-z][a-z-]{0,39}$/;

/** A wake that ended this way was stopped by its owner: no push, not counted. */
const OWNER_REASONS = new Set(["open", "open-elsewhere", "switch-off", "muted", "wake-gone"]);

/** pi's own trust code, from the install that would be started. */
export interface TrustCode {
  ProjectTrustStore: new (agentDir: string) => { get(cwd: string): boolean | null };
  hasTrustRequiringProjectResources(cwd: string): boolean;
}

export interface TimerWakeDeps extends WakeDeps {
  loadTrust?: (pi: string | undefined) => Promise<TrustCode | undefined>;
}

export const agentDir = (deps: Pick<WakeDeps, "env">): string =>
  deps.env.PI_CODING_AGENT_DIR ?? deps.env.PI_AGENT_DIR ?? join(deps.env.HOME ?? "", ".pi", "agent");

const timerKey = (sessionId: string, timerId: string, dueAt: number) => `${sessionId} ${timerId} ${dueAt}`;

// ── pi's install ──

const PI_PACKAGE = "@earendil-works/pi-coding-agent";
const SCRIPT_MAX_BYTES = 64 * 1024;

function packageAbove(file: string): string | undefined {
  for (let dir = dirname(file); dir !== dirname(dir); dir = dirname(dir)) {
    try {
      if ((JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name?: unknown }).name === PI_PACKAGE) return dir;
    } catch {
      // not here
    }
  }
  return undefined;
}

/**
 * The package a `pi` command runs: the one above its real file, or, for a
 * shell wrapper, the one its `exec` lines name. Undefined when that isn't
 * exactly one.
 */
export function piInstall(pi: string, home = ""): string | undefined {
  try {
    const real = realpathSync(pi);
    if (statSync(real).size > SCRIPT_MAX_BYTES) return packageAbove(real);
    const text = readFileSync(real, "utf8");
    if (!/^#!.*sh\b/.test(text.split("\n")[0] ?? "")) return packageAbove(real);
    const targets = [...text.matchAll(/^\s*exec\s.*?((?:\$HOME)?\/[^"'\s]*\/dist\/[^"'\s]+\.m?js)/gm)]
      .map((match) => packageAbove((match[1] as string).replace("$HOME", home)));
    return new Set(targets).size === 1 ? targets[0] : undefined;
  } catch {
    return undefined;
  }
}

export async function loadTrustCode(pi: string | undefined, home = ""): Promise<TrustCode | undefined> {
  const dir = pi === undefined ? undefined : piInstall(pi, home);
  if (!dir) return undefined;
  try {
    const code = (await import(pathToFileURL(join(dir, "dist", "index.js")).href)) as Partial<TrustCode>;
    return typeof code.ProjectTrustStore === "function" && typeof code.hasTrustRequiringProjectResources === "function"
      ? code as TrustCode
      : undefined;
  } catch {
    return undefined;
  }
}

/** What pi would do with this folder, asked of pi's own code. `defaultProjectTrust` is not a yes. */
export function trustProblem(cwd: string, code: TrustCode | undefined, dir: string): string | undefined {
  if (!code) return "trust-unknown";
  try {
    const saved = new code.ProjectTrustStore(dir).get(cwd);
    if (saved === true) return undefined;
    if (saved === false) return "trust-no";
    return code.hasTrustRequiringProjectResources(cwd) ? "trust-ask" : undefined;
  } catch {
    return "trust-unknown";
  }
}

// ── one chat ──

/** Whether the approval guardian would come back bypassed (packages/approval-guardian/src/bypass-marker.ts). */
export function bypassMarkerPath(sessionId: string, dir: string): string {
  return join(dir, "approval-guardian", "bypassed", `${createHash("sha256").update(sessionId, "utf8").digest("hex")}.json`);
}

function bypassProblem(sessionId: string, dir: string): string | undefined {
  try {
    lstatSync(bypassMarkerPath(sessionId, dir));
    return "bypassed";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : "bypassed";
  }
}

/** The session's file: its owner's own, plain, in pi's sessions folder, and really this session. */
function fileProblem(sessionId: string, file: string, deps: WakeDeps): { problem: string } | { cwd: string } {
  try {
    if (!isAbsolute(file)) return { problem: "file" };
    const stat = lstatSync(file);
    const root = realpathSync(join(agentDir(deps), "sessions"));
    if (!stat.isFile() || stat.uid !== deps.uid) return { problem: "file" };
    if (!realpathSync(file).startsWith(root + sep)) return { problem: "file" };
    const header = readSessionHeader(file);
    if (header?.id !== sessionId) return { problem: "file" };
    if (!isAbsolute(header.cwd) || !statSync(header.cwd).isDirectory()) return { problem: "folder-gone" };
    return { cwd: header.cwd };
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
    return { problem: missing && readSessionHeader(file) ? "folder-gone" : "file" };
  }
}

interface ChatCheck {
  sessionId: string;
  entry: SessionIndexEntry | undefined;
  deps: TimerWakeDeps;
  trust: TrustCode | undefined;
}

/**
 * Why this chat can't be opened, or what to open. Asked at the claim and again
 * in the new window. No lifecycle record means it wasn't an ordinary chat
 * (print mode, a subagent, an older pi), and those are never opened.
 */
export function chatToOpen({ sessionId, entry, deps, trust }: ChatCheck): { problem: string } | { file: string; cwd: string } {
  const holder = otherPi(sessionId, { probe: deps.probe, host: deps.hostname() });
  if (holder !== "nobody") return { problem: holder === "live" ? "open" : "cannot-tell" };
  const record = readLifecycle(sessionId);
  if (!record) return { problem: "no-record" };
  if (record.host !== deps.hostname() || entry?.host !== deps.hostname()) return { problem: "other-host" };
  if (entry.sessionFile !== record.sessionFile) return { problem: "file" };
  const bypassed = bypassProblem(sessionId, agentDir(deps));
  if (bypassed) return { problem: bypassed };
  const found = fileProblem(sessionId, record.sessionFile, deps);
  if ("problem" in found) return found;
  const untrusted = trustProblem(found.cwd, trust, agentDir(deps));
  return untrusted ? { problem: untrusted } : { file: record.sessionFile, cwd: found.cwd };
}

// ── settling ──

export interface WakeFailure {
  wakeId?: string;
  sessionId: string;
  dueAt: number;
  reason: string;
}

const openedByHand = (record: LifecycleRecord | undefined, since: number) =>
  record !== undefined && record.opener === "manual" && record.liveSince > since;

function holderState(record: LifecycleRecord, deps: WakeDeps): "live" | "dead" | "unknown" {
  const seen: ProcessProbe = deps.probe(record.pid);
  if (seen.state === "dead") return "dead";
  if (seen.state === "unknown" || record.pidStart === undefined) return "unknown";
  return seen.start === record.pidStart ? "live" : "dead";
}

/** What became of one wake: still going, over, or failed. */
function wakeResult(wake: TimerWake, state: TimerWakeState, deps: WakeDeps, now: number): "going" | "over" | { failed: string } {
  const record = readLifecycle(wake.sessionId);
  const ours = record?.timerWakeId === wake.wakeId ? record : undefined;
  if (ours) {
    wake.liveAt ??= ours.liveSince;
    state.opened[wake.sessionId] ??= { wakeId: wake.wakeId, dueAt: wake.dueAt };
  }
  if (wake.outcome) {
    return wake.outcome.reason === WAKE_SENT || OWNER_REASONS.has(wake.outcome.reason) ? "over" : { failed: wake.outcome.reason };
  }
  if (openedByHand(record, wake.at)) return "over";
  const elapsed = now - wake.at - (wake.sleptMs ?? 0);
  if (ours) {
    const holder = ours.state === "live" ? holderState(ours, deps) : "dead";
    if (holder !== "dead") return elapsed >= STUCK_MS ? "over" : "going";
    return ours.state === "live" || classifyClose(ours, deps).crash ? { failed: "crashed" } : "over";
  }
  const starting = wake.execPid !== undefined
    && [deps.probe(wake.execPid)].some((seen) => seen.state === "unknown" || (seen.state === "alive" && seen.start === wake.execStart));
  if (elapsed < (starting ? STUCK_MS : NO_START_MS)) return "going";
  const { enabled, since } = readTimerWakeSwitch();
  if (!enabled || wake.at < since || state.mutes[wake.sessionId] !== undefined) return "over";
  return { failed: starting ? "stuck" : "no-start" };
}

/**
 * Close the books on earlier wakes. A woken chat its owner closed without
 * writing in it stays closed from then on; one the Mac's shutdown closed
 * doesn't, so a fresh close waits until a reboot would have shown. Passes run
 * every minute, so a signal close still unsettled after a later boot was the
 * shutdown's, however long the Mac stayed off.
 */
function settle(state: TimerWakeState, deps: WakeDeps, now: number): void {
  for (const wake of Object.values(state.wakes)) {
    const result = wakeResult(wake, state, deps, now);
    if (result === "going") continue;
    delete state.wakes[wake.wakeId];
    if (result === "over") {
      if (wake.outcome?.reason === WAKE_SENT) delete state.failures[wake.sessionId];
      appendWakeLog("timer-done", wake.sessionId, { wakeId: wake.wakeId, reason: wake.outcome?.reason ?? "opened" }, now);
      continue;
    }
    const count = (state.failures[wake.sessionId]?.count ?? 0) + 1;
    state.failures[wake.sessionId] = { count, lastAt: now, wakeId: wake.wakeId, dueAt: wake.dueAt };
    state.unsent.push({ wakeId: wake.wakeId, at: now, sessionId: wake.sessionId, dueAt: wake.dueAt, reason: result.failed });
    appendWakeLog("timer-fail", wake.sessionId, { wakeId: wake.wakeId, reason: result.failed, failures: count }, now);
  }
  // A window answered after its wake had failed still opened the chat.
  for (const [sessionId, { wakeId, dueAt }] of Object.entries(state.failures)) {
    if (readLifecycle(sessionId)?.timerWakeId === wakeId) state.opened[sessionId] ??= { wakeId, dueAt };
  }
  for (const [sessionId, { wakeId }] of Object.entries(state.opened)) {
    const record = readLifecycle(sessionId);
    if (record?.timerWakeId !== wakeId || record.ownerWrote) {
      delete state.opened[sessionId];
      continue;
    }
    if (record.state === "live") {
      if (holderState(record, deps) === "dead") delete state.opened[sessionId];
      continue;
    }
    const closedAt = record.closedAt ?? record.lastSeen;
    if (now - closedAt < CLOSE_SETTLE_MS) continue;
    const boot = deps.bootTime();
    const shutDown = record.how?.startsWith("signal:") === true && boot !== undefined && boot > closedAt;
    if (!shutDown && !classifyClose(record, deps).crash) state.mutes[sessionId] = closedAt;
    delete state.opened[sessionId];
  }
  for (const [sessionId, at] of Object.entries(state.mutes)) {
    const record = readLifecycle(sessionId);
    if (record?.ownerWrote && record.liveSince > at) delete state.mutes[sessionId];
  }
  for (const [sessionId, { lastAt }] of Object.entries(state.failures)) {
    const record = readLifecycle(sessionId);
    if (openedByHand(record, lastAt) || (record?.ownerWrote && record.lastSeen > lastAt)) delete state.failures[sessionId];
  }
  for (const [key, at] of Object.entries(state.spent)) if (now - at > KEEP_MS) delete state.spent[key];
  for (const [key, { at }] of Object.entries(state.released)) if (now - at > KEEP_MS) delete state.released[key];
  state.claims = state.claims.filter((claim) => now - claim.at < DAY);
}

// ── the claim ──

interface Candidate {
  sessionId: string;
  entry: SessionIndexEntry;
  timerId: string;
  dueAt: number;
}

/** A closed chat with a timer still to come, for its row on the phone. */
export interface ChatStatus {
  sessionId: string;
  cwd?: string;
  dueAt: number;
  /** Why it isn't opened, when it is known that it won't be right now. */
  reason?: string;
}

export interface ClaimResult {
  enabled: boolean;
  /** Why nothing can wake at all: state-lost, old-waker, index, switch-unreadable. */
  problem?: string;
  wake?: { wakeId: string; sessionId: string; cwd: string; dueAt: number; seen: string[] };
  failures: WakeFailure[];
  chats: ChatStatus[];
  /** Chats a timer opened that still wait for their owner. */
  opened: Array<{ sessionId: string; dueAt: number }>;
  muted: string[];
}

const nothing = (enabled: boolean, problem?: string): ClaimResult =>
  ({ enabled, ...(problem ? { problem } : {}), failures: [], chats: [], opened: [], muted: [] });

/** Every timer on this Mac that is still worth opening its chat for, oldest first. */
function upcoming(state: TimerWakeState, since: number, deps: WakeDeps, now: number): { timers: Candidate[]; problem?: string } {
  const { index, error, corrupt } = readSessionIndex();
  if (error !== undefined || corrupt !== undefined) return { timers: [], problem: "index" };
  const timers = Object.entries(index.sessions).flatMap(([sessionId, entry]) => {
    if (entry.since !== since || !SESSION_ID_RE.test(sessionId) || entry.host !== deps.hostname()) return [];
    return (entry.wakeable ?? [])
      .filter(({ id, dueAt, until }) =>
        dueAt > since
        && Math.min(until, dueAt + DAY) - Math.max(now, dueAt) >= MIN_LEFT_MS
        && state.spent[timerKey(sessionId, id, dueAt)] === undefined)
      .map(({ id, dueAt }) => ({ sessionId, entry, timerId: id, dueAt }));
  });
  return { timers: timers.sort((left, right) => left.dueAt - right.dueAt) };
}

/** Why this chat isn't up for a wake at all, before looking at its files. */
function resting(sessionId: string, state: TimerWakeState): string | undefined {
  if (state.mutes[sessionId] !== undefined) return "muted";
  if ((state.failures[sessionId]?.count ?? 0) >= FAILURES_STOP) return "failed-twice";
  if (Object.values(state.wakes).some((wake) => wake.sessionId === sessionId)) return "in-flight";
  if (state.opened[sessionId]) return "just-closed";
  return undefined;
}

function overLimit(state: TimerWakeState, now: number): boolean {
  const within = (ms: number) => state.claims.filter((claim) => now - claim.at < ms).length;
  const waiting = new Set([...Object.keys(state.opened), ...Object.values(state.wakes).map((wake) => wake.sessionId)]);
  return within(MINUTE) >= LIMITS.minute || within(HOUR) >= LIMITS.hour || within(DAY) >= LIMITS.day || waiting.size >= LIMITS.waiting;
}

/** Whether it is too soon after a boot or a sleep; also moves the clock wakes in flight are judged by. */
function tooSoon(state: TimerWakeState, deps: WakeDeps, now: number): boolean {
  const gap = state.lastPassAt === undefined ? 0 : now - state.lastPassAt;
  if (gap > GAP_MS) for (const wake of Object.values(state.wakes)) wake.sleptMs = (wake.sleptMs ?? 0) + gap - MINUTE;
  if (gap > GAP_MS || gap < 0) state.quietUntil = now + QUIET_MS;
  state.lastPassAt = now;
  const boot = deps.bootTime();
  return boot === undefined || now - boot < QUIET_MS || now < Math.min(state.quietUntil ?? 0, now + QUIET_MS);
}

const oldWakerOn = (): boolean => {
  const { config, error } = readWakeConfig();
  return config.enabled || error !== undefined;
};

/**
 * One pass: settle what is in flight, then pick at most one timer and save it
 * as spent before anyone hears of it.
 */
export async function claimTimerWake(deps: TimerWakeDeps): Promise<ClaimResult> {
  const { enabled, since, problem } = readTimerWakeSwitch();
  const seen = readTimerWakeState();
  if ("problem" in seen) return nothing(enabled, problem ? "switch-unreadable" : enabled ? "state-lost" : undefined);
  if (!enabled && Object.keys(seen.state.wakes).length + Object.keys(seen.state.opened).length + seen.state.unsent.length === 0) {
    return nothing(false, problem ? "switch-unreadable" : undefined);
  }
  const pi = resolvePi(readWakeConfig().config, deps);
  const now = deps.now();
  const pending = enabled && upcoming(seen.state, since, deps, now).timers.length > 0;
  const trust = pending ? await (deps.loadTrust ?? ((path) => loadTrustCode(path, deps.env.HOME)))(pi) : undefined;

  try {
    return withTimerWakeState((state, save) => {
      const early = tooSoon(state, deps, now);
      settle(state, deps, now);
      const pendingFailures = state.unsent.filter(item => item.at === undefined || now - item.at < DAY);
      state.unsent = pendingFailures.filter(item => item.wakeId !== undefined);
      const result: ClaimResult = {
        ...nothing(enabled),
        failures: pendingFailures
          .filter(item => item.reason !== "turn-error" || deps.env.BOTSUN_TIMER_TURN_ERRORS === "1")
          .map(({ at: _at, ...failure }) => failure),
        opened: Object.entries(state.opened).map(([sessionId, { dueAt }]) => ({ sessionId, dueAt })),
        muted: Object.keys(state.mutes),
      };
      const on = readTimerWakeSwitch();
      const stop = on.problem ? "switch-unreadable" : oldWakerOn() ? "old-waker" : undefined;
      if (!on.enabled || stop) {
        save();
        return { ...result, enabled: on.enabled, ...(stop ? { problem: stop } : {}) };
      }
      const { timers, problem: unreadable } = upcoming(state, on.since, deps, now);
      const rested = (timer: Candidate) => state.released[timerKey(timer.sessionId, timer.timerId, timer.dueAt)];
      const ready = timers
        .filter((timer) => timer.dueAt <= now)
        .sort((left, right) => (rested(left)?.at ?? 0) - (rested(right)?.at ?? 0) || left.dueAt - right.dueAt);
      const rows = new Map<string, ChatStatus>();
      const mayClaim = !early && !overLimit(state, now);
      for (const timer of [...ready, ...timers.filter(timer => timer.dueAt > now)]) {
        const { sessionId, entry, timerId, dueAt } = timer;
        if (result.wake?.sessionId === sessionId || rows.get(sessionId)?.cwd) continue;
        const back = rested(timer);
        const rest = resting(sessionId, state) ?? (back?.until !== undefined && back.until > now ? back.reasons.at(-1) : undefined);
        const found = rest ? { problem: rest } : chatToOpen({ sessionId, entry, deps, trust });
        if ("problem" in found) {
          if (!rows.has(sessionId)) rows.set(sessionId, { sessionId, dueAt, reason: found.problem });
          continue;
        }
        if (dueAt > now || !mayClaim || result.wake) {
          const reason = back?.reasons.at(-1) ?? (early ? "just-started" : !mayClaim || result.wake ? "limit" : undefined);
          rows.set(sessionId, { sessionId, dueAt, ...(reason ? { reason } : { cwd: found.cwd }) });
          continue;
        }
        rows.delete(sessionId);
        const wakeId = back?.wakeId ?? randomBytes(8).toString("hex");
        state.wakes[wakeId] = { wakeId, sessionId, sessionFile: found.file, cwd: found.cwd, timerId, dueAt, at: now };
        state.spent[timerKey(sessionId, timerId, dueAt)] = now;
        state.claims.push({ wakeId, at: now });
        result.wake = { wakeId, sessionId, cwd: found.cwd, dueAt, seen: back?.reasons ?? [] };
      }
      save();
      if (result.wake) {
        appendWakeLog(result.wake.seen.length ? "timer-retry" : "timer-claim", result.wake.sessionId, { wakeId: result.wake.wakeId, due: new Date(result.wake.dueAt).toISOString() }, now);
      }
      return { ...result, chats: [...rows.values()], ...(unreadable ? { problem: unreadable } : {}) };
    });
  } catch (error) {
    if (error instanceof StateLost) return nothing(enabled, "state-lost");
    throw error;
  }
}

/**
 * Take a claim back: nothing was asked to open, so the timer may be tried
 * again. Refused once a window has started on it. `hold` is for a chat that
 * Botsun's own lookup refused, which won't be different a minute from now.
 */
export function releaseTimerWake(wakeId: string, reason: string, { hold = false, now = Date.now() } = {}): boolean {
  if (!WAKE_ID_RE.test(wakeId) || !REASON_RE.test(reason)) throw new Error("release needs a wake id and a reason");
  return withTimerWakeState((state, save) => {
    const wake = state.wakes[wakeId];
    if (!wake || wake.execAt !== undefined) return false;
    const key = timerKey(wake.sessionId, wake.timerId, wake.dueAt);
    const reasons = state.released[key]?.reasons ?? [];
    const again = reasons.includes(reason);
    delete state.wakes[wakeId];
    delete state.spent[key];
    state.claims = state.claims.filter((claim) => claim.wakeId !== wakeId);
    state.released[key] = {
      wakeId, at: now,
      ...(hold ? { until: now + LOOKUP_HOLD_MS } : {}),
      reasons: [...reasons.filter((known) => known !== reason), reason],
    };
    save();
    if (!again) appendWakeLog("timer-release", wake.sessionId, { wakeId, reason }, now);
    return true;
  });
}

export function toldTimerWake(ids: string[]): void {
  if (!ids.length || ids.some(id => !WAKE_ID_RE.test(id))) throw new Error("told needs wake ids");
  const told = new Set(ids);
  withTimerWakeState((state, save) => {
    state.unsent = state.unsent.filter(item => !item.wakeId || !told.has(item.wakeId));
    save();
  });
}

/** "Don't wake": this chat stays closed until its owner writes in it. */
export function muteTimerWake(sessionId: string, now = Date.now()): void {
  if (!SESSION_ID_RE.test(sessionId)) throw new Error("mute needs a session id");
  withTimerWakeState((state, save) => {
    state.mutes[sessionId] = now;
    save();
  });
}

// ── the switch ──

export interface SwitchResult {
  enabled: boolean;
  /** A new state file had to be started, so "Don't wake" choices are gone. */
  mutesLost?: boolean;
}

/**
 * On: the switch with its new time first, then the state, so a failure in
 * between leaves nothing that wakes. Already on with a readable state changes
 * nothing, so a timer that is waiting keeps waiting.
 */
export function setTimerWake(enabled: boolean, now = Date.now()): SwitchResult {
  return withLockedFile(timerWakeSwitchPath(), readTimerWakeSwitch, (before) => {
    if (!enabled) {
      writePrivateJson(timerWakeSwitchPath(), { v: 1, enabled: false, since: before.since });
      return { enabled: false };
    }
    if (before.enabled && "state" in readTimerWakeState()) return { enabled: true };
    writePrivateJson(timerWakeSwitchPath(), { v: 1, enabled: true, since: Math.max(now, before.since + 1) });
    const mutesLost = withLockedFile(timerWakeStatePath(), readTimerWakeState, (read) => {
      const state = "state" in read ? read.state : emptyTimerWakeState();
      delete state.lastPassAt;
      writePrivateJson(timerWakeStatePath(), state);
      return "problem" in read && (read.problem === "unreadable" || before.since > 0 || before.problem !== undefined);
    });
    return { enabled: true, ...(mutesLost ? { mutesLost } : {}) };
  });
}

export interface TimerWakeStatus {
  enabled: boolean;
  problem?: string;
  inFlight: number;
  lastHour: number;
  lastDay: number;
  muted: string[];
}

export function timerWakeStatus(now = Date.now()): TimerWakeStatus {
  const { enabled, problem } = readTimerWakeSwitch();
  const read = readTimerWakeState();
  const state = "state" in read ? read.state : emptyTimerWakeState();
  const indexProblem = () => {
    const { error, corrupt } = readSessionIndex();
    return error !== undefined || corrupt !== undefined ? "index" : undefined;
  };
  const trouble = problem ? "switch-unreadable" : !enabled ? undefined : "problem" in read ? "state-lost" : oldWakerOn() ? "old-waker" : indexProblem();
  return {
    enabled,
    ...(trouble ? { problem: trouble } : {}),
    inFlight: Object.keys(state.wakes).length,
    lastHour: state.claims.filter((claim) => now - claim.at < HOUR).length,
    lastDay: state.claims.filter((claim) => now - claim.at < DAY).length,
    muted: Object.keys(state.mutes),
  };
}

// ── the window ──

/**
 * What the new window runs: every check of the claim again, under the
 * session's lock, then pi. It says it has started (its own pid) before pi
 * does; when that can't be saved there is no pi, because the claim could
 * still be released and tried again beside it.
 */
export async function timerWakeExec(wakeId: string, deps: WakeExecDeps & TimerWakeDeps): Promise<number> {
  if (!WAKE_ID_RE.test(wakeId)) return 2;
  const attempts = deps.lockAttempts ?? 500;
  const read = readTimerWakeState();
  const wake = "state" in read ? read.state.wakes[wakeId] : undefined;
  if (!wake) {
    appendWakeLog("timer-refuse", undefined, { wakeId, reason: "wake-gone" }, deps.now());
    return 3;
  }
  const { sessionId } = wake;
  const refuse = (reason: string) => {
    noteOutcome(wakeId, reason, deps.now());
    appendWakeLog("timer-refuse", sessionId, { wakeId, reason }, deps.now());
    return 3;
  };
  const pi = resolvePi(readWakeConfig().config, deps);
  if (!pi) return refuse("pi-missing");
  const trust = await (deps.loadTrust ?? ((path) => loadTrustCode(path, deps.env.HOME)))(pi);

  type Verdict = { problem: string } | { cwd: string } | "started";
  let verdict: Verdict;
  try {
    verdict = withLockedFile(lifecyclePath(sessionId), () => readSessionIndex().index.sessions[sessionId], (entry): Verdict => {
      const standing = wakeStanding(wakeId, sessionId);
      if ("reason" in standing) return { problem: standing.reason };
      if (standing.wake.execAt !== undefined) return "started";
      if (oldWakerOn()) return { problem: "old-waker" };
      const found = chatToOpen({ sessionId, entry, deps, trust });
      if ("problem" in found) return found;
      if (found.file !== wake.sessionFile || found.cwd !== wake.cwd) return { problem: "file" };
      const self = deps.probe(process.pid);
      if (self.state !== "alive") return { problem: "cannot-tell" };
      return withTimerWakeState((state, save): Verdict => {
        const current = state.wakes[wakeId];
        if (!current || current.outcome) return { problem: "wake-gone" };
        Object.assign(current, { execAt: deps.now(), execPid: process.pid, execStart: self.start });
        save();
        return { cwd: found.cwd };
      }, attempts);
    }, { attempts });
  } catch {
    return refuse("cannot-save");
  }
  if (verdict === "started") return 3;
  if ("problem" in verdict) return refuse(verdict.problem);
  appendWakeLog("timer-exec", sessionId, { wakeId }, deps.now());

  const { PI_WAKE_ID: _old, ...env } = deps.env;
  const { code } = await deps.spawnPi(pi, ["--session", wake.sessionFile, "--scheduler-timer-wake"], {
    cwd: verdict.cwd,
    env: { ...env, [TIMER_WAKE_ID_ENV]: wakeId, [TIMER_WAKE_SESSION_ENV]: sessionId },
  });
  if (code !== 0) {
    if (readLifecycle(sessionId)?.timerWakeId !== wakeId) noteOutcome(wakeId, "no-start", deps.now());
    appendWakeLog("timer-exit", sessionId, { wakeId, code }, deps.now());
  }
  return code;
}
