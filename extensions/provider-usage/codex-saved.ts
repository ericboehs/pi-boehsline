/**
 * Codex resets saved on the account. The usage answer carries the count; the dates take a second
 * GET, made only when there is one and at most once an hour. Both are undocumented, so any other
 * shape shows less, never an error. Read only: no code here or elsewhere uses a reset.
 */
import { join } from "node:path";
import { usageDirectory } from "../../lib/usage-cache.ts";
import type { SavedResets } from "../../lib/saved-resets.ts";
import { isoMs, readState, within, writeState } from "./codex-reset.ts";

export const SAVED_RESETS_URL = "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits";
export const SAVED_RESETS_FILE = "usage-codex-saved.json";
export const SAVED_RESETS_INTERVAL_MS = 3_600_000;
export const SAVED_RESETS_TIMEOUT_MS = 2_000;

interface State {
  scope?: string;
  checkedAt?: number;
  /** The usage answer's count when the dates were read; another count means they are out of date. */
  seen?: number;
  /** Each available reset's expiry (ms epoch), null for one without. */
  expiries?: (number | null)[];
}

type Fields = Record<string, unknown>;
const isFields = (value: unknown): value is Fields => typeof value === "object" && value !== null && !Array.isArray(value);

/** The usage answer's count, or 0 for anything else. */
export function savedResetCount(usage: unknown): number {
  const credits = isFields(usage) ? usage.rate_limit_reset_credits : undefined;
  const count = isFields(credits) ? credits.available_count : undefined;
  return typeof count === "number" && Number.isSafeInteger(count) && count > 0 ? count : 0;
}

/** Each available reset's expiry; undefined when the answer isn't one we understand. */
export function parseSavedResets(body: unknown): (number | null)[] | undefined {
  const credits = isFields(body) ? body.credits : undefined;
  if (!Array.isArray(credits)) return undefined;
  const expiries: (number | null)[] = [];
  for (const credit of credits) {
    if (!isFields(credit) || typeof credit.status !== "string") return undefined;
    if (credit.status !== "available") continue;
    const at = credit.expires_at == null ? null : isoMs(credit.expires_at);
    if (at === undefined) return undefined;
    expiries.push(at);
  }
  return expiries;
}

export function savedCodexResets(
  count: number, scope: string | undefined, now: number,
  defer: ((task: () => Promise<unknown>) => void) | undefined,
  get: (url: string, timeout: number) => Promise<unknown>,
): SavedResets | undefined {
  const saved = count ? { count } : undefined;
  if (!scope) return saved;
  const file = join(usageDirectory(), SAVED_RESETS_FILE);
  let state = readState<State>(file);
  if (state.scope !== scope || (state.seen !== undefined && state.seen !== count)) {
    state = { scope, checkedAt: state.checkedAt };
    writeState(file, state);
  }
  if (count && defer && !within(state, SAVED_RESETS_INTERVAL_MS, now, file)) {
    writeState(file, { ...state, checkedAt: now, seen: count });
    defer(async () => {
      const expiries = parseSavedResets(await get(SAVED_RESETS_URL, SAVED_RESETS_TIMEOUT_MS));
      const current = readState<State>(file);
      if (expiries && current.scope === scope && current.seen === count && current.checkedAt === now) {
        writeState(file, { ...current, expiries });
      }
    });
  }
  if (state.seen !== count || !Array.isArray(state.expiries)) return saved;
  const left = state.expiries.filter(at => at === null || at > now);
  if (!left.length) return saved;
  const dates = left.filter(at => at !== null);
  return { count: left.length, ...(dates.length ? { expiresAt: Math.min(...dates) } : {}) };
}
