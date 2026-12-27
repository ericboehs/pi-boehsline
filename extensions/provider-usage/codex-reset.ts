/**
 * Extra Codex resets announced on codex-resets.com. It is somebody's website, so: one request per
 * 15 minutes for the whole computer (stamped on disk before asking), a short timeout, a small
 * size limit, nothing about the account sent, and only the date is kept, never the site's text.
 * Every failure is silent.
 */
import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { settingsFor } from "../../lib/config.ts";
import { LATE_RESET_MS, type ScheduledReset } from "../../lib/scheduled-reset.ts";
import { usageDirectory } from "../../lib/usage-cache.ts";

export const CODEX_RESETS_URL = "https://codex-resets.com/api/v1/status";
export const CODEX_RESETS_FILE = "usage-codex-reset.json";
export const CODEX_RESETS_INTERVAL_MS = 15 * 60_000;
/** How long the last good answer counts while the site is down or odd. */
export const CODEX_RESETS_KEEP_MS = 6 * 3_600_000;
export const CODEX_RESETS_TIMEOUT_MS = 2_000;
export const CODEX_RESETS_MAX_BYTES = 64 * 1024;

interface State {
  checkedAt?: number;
  goodAt?: number;
  etag?: string;
  /** The announced date in the last good answer; absent when it had none that counts. */
  at?: number;
}

type Fields = Record<string, unknown>;
const isFields = (value: unknown): value is Fields => typeof value === "object" && value !== null && !Array.isArray(value);

const ISO_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/;
/** An ISO time with a zone as ms epoch, else undefined. */
export function isoMs(value: unknown): number | undefined {
  const ms = typeof value === "string" && ISO_TIME.test(value) ? Date.parse(value) : Number.NaN;
  return Number.isFinite(ms) ? ms : undefined;
}

/**
 * The announced date in an answer. Undefined: not an answer we understand. `{}`: understood, and
 * nothing in it counts (a banked reset is used by hand, so it moves no window).
 */
export function parseAnnouncement(body: unknown): { at?: number } | undefined {
  const data = isFields(body) ? body.data : undefined;
  if (!isFields(data) || !("scheduled_reset" in data)) return undefined;
  const reset = data.scheduled_reset;
  if (reset === null) return {};
  if (!isFields(reset)) return undefined;
  if (reset.status !== "scheduled" || reset.reset_type !== "regular") return {};
  const at = isoMs(reset.scheduled_for);
  return at === undefined ? {} : { at };
}

export function readState<T extends object>(file: string): Partial<T> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(usageDirectory(), file), "utf8"));
    return isFields(parsed) ? (parsed as Partial<T>) : {};
  } catch {
    return {};
  }
}

export function writeState(file: string, state: object): void {
  const target = join(usageDirectory(), file);
  const tmp = `${target}.tmp.${randomUUID()}`;
  try {
    writeFileSync(tmp, JSON.stringify(state), { flag: "wx", mode: 0o600 });
    renameSync(tmp, target);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** Whether `last` is less than `intervalMs` ago. A stamp from the future (a clock set back) doesn't hold anything off. */
export function within(last: unknown, intervalMs: number, nowMs: number): boolean {
  return typeof last === "number" && last <= nowMs && nowMs - last < intervalMs;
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

/** One request; the state it leaves, or undefined for anything but a good answer. */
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
  // One whose time has passed may be late: the site dropping it doesn't end that (fetchCodex judges it).
  if (found.at === undefined && known.at !== undefined && known.at <= nowMs && nowMs < known.at + LATE_RESET_MS) found.at = known.at;
  const etag = response.headers.get("etag");
  return { checkedAt: nowMs, goodAt: nowMs, ...found, ...(etag && etag.length <= 200 ? { etag } : {}) };
}

/** The reset the last good answer named, asking the site when it is due. The caller judges whether it counts. Never throws. */
export async function announcedCodexReset(nowMs = Date.now()): Promise<ScheduledReset | undefined> {
  try {
    if (settingsFor("provider-usage", { codexAnnouncedResets: true }).codexAnnouncedResets !== true) return undefined;
    let state = readState<State>(CODEX_RESETS_FILE);
    if (!within(state.checkedAt, CODEX_RESETS_INTERVAL_MS, nowMs)) {
      // Stamped first: whatever happens to the request, nobody asks again for 15 minutes.
      // A stamp that can't be written throws, so there is no request either.
      state = { ...state, checkedAt: nowMs };
      writeState(CODEX_RESETS_FILE, state);
      const next = await ask(state, nowMs).catch(() => undefined);
      if (next) {
        state = next;
        writeState(CODEX_RESETS_FILE, state);
      }
    }
    if (typeof state.at !== "number" || typeof state.goodAt !== "number") return undefined;
    return { at: state.at, until: state.goodAt + CODEX_RESETS_KEEP_MS };
  } catch {
    return undefined;
  }
}
