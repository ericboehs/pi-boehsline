import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { settingsFor } from "../../lib/config.ts";
import { activeReset, lateReset, weekStart, LATE_RESET_MS, type ScheduledReset, type ScheduledResetSource } from "../../lib/scheduled-reset.ts";
import { usageDirectory } from "../../lib/usage-cache.ts";
import { waitForLease } from "../../lib/usage-lease.ts";

export const CODEX_RESETS_URL = "https://codex-resets.com/api/v1/status";
export const CODEX_RESETS_FILE = "usage-codex-reset.json";
export const CODEX_RESETS_INTERVAL_MS = 15 * 60_000;
export const CODEX_RESETS_KEEP_MS = LATE_RESET_MS;
export const CODEX_RESETS_TIMEOUT_MS = 2_000;
export const CODEX_RESETS_MAX_BYTES = 64 * 1024;

interface State {
  checkedAt?: number;
  goodAt?: number;
  etag?: string;
  at?: number;
}

type Fields = Record<string, unknown>;
const isFields = (value: unknown): value is Fields => typeof value === "object" && value !== null && !Array.isArray(value);

const ISO_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/;
export function isoMs(value: unknown): number | undefined {
  if (typeof value !== "string" || !ISO_TIME.test(value) || Number(value.slice(11, 13)) > 23) return;
  const day = value.slice(0, 10);
  const ms = Date.parse(value);
  if (Number.isFinite(ms) && new Date(day).toISOString().startsWith(day)) return ms;
}

export function parseAnnouncement(body: unknown): { at?: number } | undefined {
  const data = isFields(body) ? body.data : undefined;
  if (!isFields(data)) return;
  const reset = data.scheduled_reset;
  if (reset === null) return {};
  if (!isFields(reset)) return;
  if (reset.status === "cancelled") return {};
  if (reset.status !== "scheduled") return;
  if (reset.reset_type === "banked") return {};
  if (reset.reset_type !== "regular") return;
  const at = isoMs(reset.scheduled_for);
  return at === undefined ? undefined : { at };
}

export function announcementsEnabled() {
  return settingsFor("provider-usage", { codexAnnouncedResets: true }).codexAnnouncedResets === true;
}

export function siteFile() {
  return join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "pi-provider-usage", CODEX_RESETS_FILE);
}

export function readState<T extends object>(file: string): Partial<T> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    return isFields(parsed) ? (parsed as Partial<T>) : {};
  } catch {
    return {};
  }
}

export function writeState(target: string, state: object): void {
  const tmp = `${target}.tmp.${randomUUID()}`;
  try {
    writeFileSync(tmp, JSON.stringify(state), { flag: "wx", mode: 0o600 });
    renameSync(tmp, target);
  } finally {
    rmSync(tmp, { force: true });
  }
}

export function within(state: State, intervalMs: number, nowMs: number, file: string): boolean {
  if (typeof state.checkedAt !== "number") return false;
  if (state.checkedAt > nowMs) {
    state.checkedAt = nowMs;
    writeState(file, state);
  }
  return nowMs - state.checkedAt < intervalMs;
}

async function boundedText(response: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body?.getReader();
  if (!reader) return "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks).toString("utf8");
    size += value.byteLength;
    if (size > CODEX_RESETS_MAX_BYTES) {
      await reader.cancel().catch(() => {});
      throw new Error("answer too large");
    }
    chunks.push(value);
  }
}

async function ask(known: State, nowMs: number): Promise<State | undefined> {
  const response = await fetch(CODEX_RESETS_URL, {
    headers: {
      accept: "application/json",
      "user-agent": "pi-provider-usage/1.0",
      ...(known.etag ? { "if-none-match": known.etag } : {}),
    },
    redirect: "error",
    credentials: "omit",
    signal: AbortSignal.timeout(CODEX_RESETS_TIMEOUT_MS),
  });
  if (response.status === 304 && known.etag) return { ...known, checkedAt: nowMs, goodAt: nowMs };
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    return undefined;
  }
  const found = parseAnnouncement(JSON.parse(await boundedText(response)));
  if (!found) return undefined;
  if (found.at === undefined && known.at !== undefined && known.goodAt !== undefined &&
      known.at <= nowMs && known.at < known.goodAt + CODEX_RESETS_KEEP_MS && nowMs < known.at + LATE_RESET_MS) {
    return { checkedAt: nowMs, at: known.at, goodAt: known.goodAt };
  }
  const etag = response.headers.get("etag");
  return { checkedAt: nowMs, goodAt: nowMs, ...found, ...(etag && etag.length <= 200 ? { etag } : {}) };
}

export async function refreshAnnouncement() {
  let lease;
  try {
    if (!announcementsEnabled()) return;
    const file = siteFile();
    lease = await waitForLease(file, CODEX_RESETS_TIMEOUT_MS + 500);
    if (!lease) return;
    const nowMs = Date.now();
    let state = readState<State>(file);
    if (typeof state.goodAt === "number" && state.goodAt > nowMs) {
      state = { checkedAt: state.checkedAt };
      writeState(file, state);
    }
    if (!within(state, CODEX_RESETS_INTERVAL_MS, nowMs, file)) {
      state = { ...state, checkedAt: nowMs };
      writeState(file, state);
      const next = await ask(state, nowMs).catch(() => undefined);
      if (next) writeState(file, next);
    }
  } catch {
    return undefined;
  } finally {
    lease?.release();
  }
}

export function announcedCodexReset(source: ScheduledResetSource, scope: string | undefined, now: number): ScheduledReset | undefined {
  if (!announcementsEnabled()) return;
  const { at, goodAt } = readState<State>(siteFile());
  const start = weekStart(source);
  if (!Number.isFinite(start) || start > now) return;
  const file = join(usageDirectory(), "usage-codex-weeks.json");
  const stored = readState<{ scope: string; weeks: Record<string, number | null> }>(file);
  const weeks = scope && scope === stored.scope && isFields(stored.weeks) ? stored.weeks : {};
  if (typeof at === "number" && !(at in weeks)) weeks[at] = start;
  for (const [date, first] of Object.entries(weeks)) {
    if (Number(date) + LATE_RESET_MS <= now) delete weeks[date];
    else if (start >= Number(date) || (typeof first === "number" && start > first + 3_600_000)) weeks[date] = null;
  }
  if (scope) writeState(file, { scope, weeks });
  if (typeof at !== "number" || typeof goodAt !== "number" || weeks[at] === null) return;
  const scheduledReset = { at, until: goodAt + CODEX_RESETS_KEEP_MS };
  const row = { ...source, scheduledReset };
  return activeReset(row, now) || lateReset(row, now) ? scheduledReset : undefined;
}
