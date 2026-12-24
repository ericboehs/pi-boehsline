/**
 * What a pi opened by a timer wake checks for itself, last of all: that no
 * other pi has the session, and that the timer may still be sent.
 *
 * Every question here has three answers, and "can't tell" is never read as
 * the convenient one.
 */

import { readFileSync } from "node:fs";
import { hostname } from "node:os";

import { isLifecycleRecord, lifecyclePath } from "./lifecycle.ts";
import { type ProcessProbe, probeProcess } from "./process-identity.ts";
import { readSessionIndex } from "./session-index.ts";
import { type TimerWake, readTimerWakeState, readTimerWakeSwitch } from "./timer-wake-state.ts";

export const GUARDIAN_STATUS_EVENT = "approval-guardian:status";
/** Botsun's extensions emit it once pi has taken a message from the owner's verified phone. */
export const OWNER_MESSAGE_EVENT = "botsun:owner-message";

export type OtherPi = "nobody" | "live" | "unknown";

export interface OtherPiDeps {
  probe?: (pid: number) => ProcessProbe;
  host?: string;
  pid?: number;
}

/** Whether another pi has this session, from its lifecycle record and the timer index. */
export function otherPi(sessionId: string, { probe = probeProcess, host = hostname(), pid = process.pid }: OtherPiDeps = {}): OtherPi {
  const holder = (at: string, holderPid: number, start: string | undefined): OtherPi => {
    if (at !== host) return "unknown";
    if (holderPid === pid) return "nobody";
    const seen = probe(holderPid);
    if (seen.state === "dead") return "nobody";
    if (seen.state === "unknown" || start === undefined) return "unknown";
    return seen.start === start ? "live" : "nobody";
  };

  let fromRecord: OtherPi = "nobody";
  try {
    const record: unknown = JSON.parse(readFileSync(lifecyclePath(sessionId), "utf8"));
    if (!isLifecycleRecord(record)) return "unknown";
    if (record.state === "live") fromRecord = holder(record.host, record.pid, record.pidStart);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return "unknown";
  }
  if (fromRecord !== "nobody") return fromRecord;

  const { index, error, corrupt, malformed } = readSessionIndex();
  if (error !== undefined || corrupt !== undefined || malformed?.includes(sessionId)) return "unknown";
  const entry = index.sessions[sessionId];
  return entry?.pid === undefined ? "nobody" : holder(entry.host, entry.pid, entry.pidStart);
}

interface Events {
  emit?(channel: string, data: unknown): void;
}

/**
 * Whether the approval guardian is loaded and not bypassed. The bus is shared
 * and carries no sender, so exactly one answer, given before `emit` returns,
 * counts; anything else is a no.
 */
export function guardianOn(events: Events | undefined): boolean {
  const answers: unknown[] = [];
  let open = true;
  events?.emit?.(GUARDIAN_STATUS_EVENT, {
    reply: (answer: unknown) => {
      if (open) answers.push(answer);
    },
  });
  open = false;
  const [only] = answers;
  return answers.length === 1 && typeof only === "object" && only !== null && (only as { bypassed?: unknown }).bypassed === false;
}

/** The wake as it stands on disk right now, or why it may not go on. */
export function wakeStanding(wakeId: string | undefined, sessionId: string): { wake: TimerWake } | { reason: string } {
  const read = readTimerWakeState();
  if ("problem" in read) return { reason: "state-lost" };
  const wake = wakeId === undefined ? undefined : read.state.wakes[wakeId];
  if (!wake || wake.sessionId !== sessionId || wake.outcome) return { reason: "wake-gone" };
  const { enabled, since } = readTimerWakeSwitch();
  if (!enabled || wake.at < since) return { reason: "switch-off" };
  if (read.state.mutes[sessionId] !== undefined) return { reason: "muted" };
  return { wake };
}
