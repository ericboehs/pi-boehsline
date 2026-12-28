/**
 * The timer wake's own files: a closed chat reopened once for a one-shot its
 * owner set. Off by default, and nothing here is written while it is off.
 *
 *   ~/.pi/agent/scheduler/
 *     timer-wake.json        the switch: { v, enabled, since }
 *     timer-wake-state.json  in flight, spent, released, limits, mutes (0600)
 *
 * Apart from the older waker's wake.json and wake-state.json on purpose: each
 * would otherwise act on the other's switch and spent timers.
 *
 * Every reader keeps "missing" and "unreadable" apart from "empty". A state
 * file that is gone while the switch is on means the spent list is gone, so
 * nothing wakes until the switch is turned on again.
 */

import { chmodSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

import { withLockedFile } from "./locked-file.ts";
import { schedulerDir } from "./task-registry.ts";

const VERSION = 1;
export const WAKE_ID_RE = /^[0-9a-f]{16}$/;
/** The outcome of a wake that worked; every other one says why it sent nothing. */
export const WAKE_SENT = "sent";

export const TIMER_WAKE_ID_ENV = "PI_TIMER_WAKE_ID";
export const TIMER_WAKE_SESSION_ENV = "PI_TIMER_WAKE_SESSION";

export interface TimerWakeSwitch {
  enabled: boolean;
  /** When it was last turned on: a timer due before that never wakes. */
  since: number;
  /** Set when the file exists but can't be read. It counts as off. */
  problem?: string;
}

/** Why a wake sent nothing, or how it ended. A word, never content. */
export interface WakeOutcome {
  reason: string;
  at: number;
}

export interface TimerWake {
  wakeId: string;
  sessionId: string;
  sessionFile: string;
  cwd: string;
  timerId: string;
  dueAt: number;
  /** When it was claimed. */
  at: number;
  /** When timer-wake-exec started pi, and which process it is. */
  execAt?: number;
  execPid?: number;
  execStart?: string;
  /** Time the Mac slept since the claim; the limits don't count it. */
  sleptMs?: number;
  /** When its chat was first seen live. */
  liveAt?: number;
  outcome?: WakeOutcome;
}

export interface TimerWakeState {
  v: number;
  /** In flight, by wake id. */
  wakes: Record<string, TimerWake>;
  /** `session timer dueAt` → when it was spent. */
  spent: Record<string, number>;
  /** Released timers: when, until when a refused lookup holds them back, and why each time (once per reason). */
  released: Record<string, { wakeId?: string; at: number; until?: number; reasons: string[] }>;
  /** Claims that count toward the limits. */
  claims: Array<{ wakeId: string; at: number }>;
  /** Chats a wake opened that still wait for their owner. */
  opened: Record<string, { wakeId: string; dueAt: number }>;
  /** Chats that stay closed until their owner writes in them, and since when. */
  mutes: Record<string, number>;
  /** Failures in a row, and the last one's wake: its window may still be answered later. */
  failures: Record<string, { count: number; lastAt: number; wakeId: string; dueAt: number }>;
  /** Failures not yet handed to Botsun. */
  unsent: Array<{ wakeId?: string; at?: number; sessionId: string; dueAt: number; reason: string }>;
  lastPassAt?: number;
  /** Nothing wakes before this: just booted, or the lid was just opened. */
  quietUntil?: number;
}

export function timerWakeSwitchPath(): string {
  return join(schedulerDir(), "timer-wake.json");
}

export function timerWakeStatePath(): string {
  return join(schedulerDir(), "timer-wake-state.json");
}

export function emptyTimerWakeState(): TimerWakeState {
  return { v: VERSION, wakes: {}, spent: {}, released: {}, claims: [], opened: {}, mutes: {}, failures: {}, unsent: [] };
}

export function writePrivateJson(path: string, value: unknown): void {
  const temp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, undefined, 2)}\n`, { mode: 0o600 });
  chmodSync(temp, 0o600);
  renameSync(temp, path);
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isTime = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** The switch. Missing is off; anything not understood is off with a `problem`. */
export function readTimerWakeSwitch(): TimerWakeSwitch {
  const off = (problem?: string): TimerWakeSwitch => ({ enabled: false, since: 0, ...(problem ? { problem } : {}) });
  let raw: string;
  try {
    raw = readFileSync(timerWakeSwitchPath(), "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? off() : off("unreadable");
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isObject(parsed) || parsed.v !== VERSION || typeof parsed.enabled !== "boolean" || !isTime(parsed.since)) return off("unreadable");
    return { enabled: parsed.enabled, since: parsed.since };
  } catch {
    return off("unreadable");
  }
}

const isWake = (value: unknown): value is TimerWake =>
  isObject(value)
  && typeof value.wakeId === "string" && WAKE_ID_RE.test(value.wakeId)
  && ["sessionId", "sessionFile", "cwd", "timerId"].every((key) => typeof value[key] === "string")
  && isTime(value.dueAt) && isTime(value.at)
  && [value.execAt, value.execPid, value.sleptMs, value.liveAt].every((time) => time === undefined || isTime(time))
  && (value.execStart === undefined || typeof value.execStart === "string")
  && (value.outcome === undefined || (isObject(value.outcome) && typeof value.outcome.reason === "string" && isTime(value.outcome.at)));

const every = (value: unknown, check: (item: unknown) => boolean): boolean => isObject(value) && Object.values(value).every(check);

/** All of it or nothing: a spent list with a hole in it could repeat a timer. */
function isState(value: unknown): value is TimerWakeState {
  return isObject(value) && value.v === VERSION
    && every(value.wakes, isWake)
    && every(value.spent, isTime)
    && every(value.released, (item) => isObject(item) && isTime(item.at) && (item.until === undefined || isTime(item.until))
      && (item.wakeId === undefined || (typeof item.wakeId === "string" && WAKE_ID_RE.test(item.wakeId)))
      && Array.isArray(item.reasons) && item.reasons.every((reason) => typeof reason === "string"))
    && Array.isArray(value.claims) && value.claims.every((item) => isObject(item) && typeof item.wakeId === "string" && isTime(item.at))
    && every(value.opened, (item) => isObject(item) && typeof item.wakeId === "string" && isTime(item.dueAt))
    && every(value.mutes, isTime)
    && every(value.failures, (item) => isObject(item) && isTime(item.count) && isTime(item.lastAt) && typeof item.wakeId === "string" && isTime(item.dueAt))
    && Array.isArray(value.unsent)
    && value.unsent.every((item) => isObject(item)
      && (item.wakeId === undefined || (typeof item.wakeId === "string" && WAKE_ID_RE.test(item.wakeId) && isTime(item.at)))
      && typeof item.sessionId === "string" && isTime(item.dueAt) && typeof item.reason === "string")
    && (value.lastPassAt === undefined || isTime(value.lastPassAt))
    && (value.quietUntil === undefined || isTime(value.quietUntil));
}

export type StateRead = { state: TimerWakeState } | { problem: "missing" | "unreadable" };

export function readTimerWakeState(): StateRead {
  let raw: string;
  try {
    raw = readFileSync(timerWakeStatePath(), "utf8");
  } catch (error) {
    return { problem: (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable" };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return isState(parsed) ? { state: parsed } : { problem: "unreadable" };
  } catch {
    return { problem: "unreadable" };
  }
}

/** Thrown when the state can't be read: only turning the switch on starts a new one. */
export class StateLost extends Error {
  readonly problem: string;
  constructor(problem: string) {
    super(`timer-wake-state.json is ${problem}`);
    this.problem = problem;
  }
}

/** Read, change and save the state under its lock. Never creates the file. */
export function withTimerWakeState<R>(mutate: (state: TimerWakeState, save: () => void) => R, attempts?: number): R {
  return withLockedFile(timerWakeStatePath(), readTimerWakeState, (read) => {
    if ("problem" in read) throw new StateLost(read.problem);
    return mutate(read.state, () => writePrivateJson(timerWakeStatePath(), read.state));
  }, attempts === undefined ? {} : { attempts });
}

/** Note how a wake ended, once: the first reason is the one that explains it. */
export function noteOutcome(wakeId: string | undefined, reason: string, now = Date.now()): void {
  if (!wakeId) return;
  try {
    withTimerWakeState((state, save) => {
      const wake = state.wakes[wakeId];
      if (!wake || wake.outcome) return;
      wake.outcome = { reason, at: now };
      save();
    }, 25);
  } catch {
    // Without a state file nothing wakes, so there is nothing to explain to.
  }
}
