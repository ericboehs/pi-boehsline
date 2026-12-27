/**
 * Provider usage fetchers, parsers and formatters, shared by the extension
 * (index.ts) and the headless refresher (headless.ts). Side-effect free at
 * import: no typebox, tool-search or pi runtime imports, so plain Node can load
 * it. Fetchers take a narrow UsageContext the extension's ctx satisfies.
 */

import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { envOrSecret, readSecret, secretSourceLabel } from "../../lib/secrets.ts";
import type { UsageWindowSnapshot } from "../../lib/usage-snapshot.ts";
import { usageDirectory } from "../../lib/usage-cache.ts";
import { readMap, type Lease } from "../../lib/usage-lease.ts";
import { createHash } from "node:crypto";
import { formatResetClock, scheduledResetNote, type ScheduledReset } from "../../lib/scheduled-reset.ts";
import { announcedCodexReset, announcementsEnabled, refreshAnnouncement } from "./codex-reset.ts";
import { savedResetsNote, type SavedResets } from "../../lib/saved-resets.ts";
import { savedCodexResets, savedResetCount } from "./codex-saved.ts";
import { nexusDisplay, type NexusPlanUsage } from "./nexus.ts";
import { toNumber, formatDollars, MissingBillingCredential } from "./billing.ts";

export { formatResetClock };
export const REQUEST_TIMEOUT_MS = 10_000;

/** What a fetcher needs from pi: the extension passes its ctx, the headless
 *  refresher an adapter over still-valid stored access tokens. */
export interface UsageContext {
  model?: { id?: string; provider?: string } | undefined;
  modelRegistry: {
    getProviderAuth(provider: string): Promise<{ auth: { apiKey?: string; baseUrl?: string } } | undefined>;
    getProvider(provider: string): { baseUrl?: string } | undefined;
  };
}

/** No credential from any configured source. An Error, so the extension's
 *  handling is unchanged; the headless refresher reports it as skipped. */
export class NoUsageCredential extends Error {}

export interface UsageDisplay {
  value: string;
  /** Multi-line body for the /command notification; defaults to `value`. */
  commandText?: string;
  /** Meter reset (ms epoch); lets the footer pace-color budget chips against
   *  the real billing cycle instead of assuming a calendar month. */
  resetMs?: number;
  /** Calendar date only: do not imply a precise midnight reset. */
  resetDate?: string;
  /** Copilot only: the same numbers `value` formats, as data. */
  quota?: CopilotQuotaMeta;
  /** The windows `value` formats, as data, for usage-snapshot (absent: not published). */
  windows?: UsageWindowSnapshot[];
  /** Codex only: an announced extra reset. `resetMs` and `windows` stay the true ones. */
  scheduledReset?: ScheduledReset;
  /** Codex only: resets saved on the account, used by hand in Codex. */
  savedResets?: SavedResets;
}

/** The detail block with what depends on the time it is read: the announced reset and the saved ones, while they count. */
export function usageDetail(display: UsageDisplay, nowMs = Date.now()): string {
  const note = display.scheduledReset && announcementsEnabled() ? scheduledResetNote(display, nowMs) : undefined;
  return [display.commandText ?? display.value, note, savedResetsNote(display.savedResets, nowMs)]
    .filter((line) => line !== undefined)
    .join("\n");
}


/** True for 429 / rate_limit_error bodies, whose raw JSON must never reach
 *  the log. Callers throw a short
 *  friendly message instead, and refreshDriver backs off. */
export function isRateLimitError(err: Error): boolean {
  return err.message.includes("(429)") || err.message.includes("rate_limit") || err.message.includes("Rate limited");
}

/** A window's short name from its span: "5h", "week", "12h", "30d". */
export function usageSpanLabel(spanSeconds: number | undefined): string {
  if (!spanSeconds || !Number.isFinite(spanSeconds)) return "window";
  if (spanSeconds === FIVE_HOURS_SECONDS) return "5h";
  if (spanSeconds === SEVEN_DAYS_SECONDS) return "week";
  if (spanSeconds < 86_400) return `${Math.round(spanSeconds / 3_600)}h`;
  return `${Math.round(spanSeconds / 86_400)}d`;
}

/** A paced UsageWindow as snapshot data; undefined without a percent. */
export function usageWindowSnapshot(label: string, window: UsageWindow, nowMs = Date.now()): UsageWindowSnapshot | undefined {
  if (typeof window.used_percent !== "number" || !Number.isFinite(window.used_percent)) return undefined;
  const reset = resetAtMs(window, nowMs);
  return {
    label,
    percent: Math.round(Math.max(0, Math.min(100, window.used_percent))),
    ...(reset !== undefined ? { resets_at: new Date(reset).toISOString() } : {}),
  };
}

/** A Claude meter's detail label as the phone's short one. */
export function claudeShortLabel(label: string): string {
  if (label === "5h session") return "5h";
  if (label === "Weekly (all models)") return "week";
  const family = /^Weekly (\w+)$/.exec(label);
  if (family) return `${family[1]!.toLowerCase()} week`;
  return label.toLowerCase().slice(0, 24);
}

export async function fetchJson(
  url: string,
  headers: Record<string, string>,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<unknown> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      headers: { accept: "application/json", ...headers },
      signal: controller.signal,
    });
    if (!response.ok) {
      // Log only the status: some APIs echo part of the key in their error body.
      await response.body?.cancel().catch(() => {});
      throw new Error(`usage request failed (${response.status})`);
    }
    return await response.json();
  } finally {
    clearTimeout(timeout);
  }
}

export async function providerApiKey(
  ctx: UsageContext,
  provider: string,
): Promise<string | undefined> {
  try {
    const resolved = await ctx.modelRegistry.getProviderAuth(provider);
    const key = resolved?.auth?.apiKey;
    if (typeof key === "string" && key) return key;
  } catch {
    // No stored auth; caller falls back.
  }
  return undefined;
}

/** Plain-text GET (fetchJson's HTML sibling). Returns the final URL after
 *  redirects so callers can detect auth redirects (e.g. → /signin). */
async function fetchText(
  url: string,
  headers: Record<string, string>,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<{ text: string; finalUrl: string }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      headers,
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`usage request failed (${response.status})`);
    }
    return { text: await response.text(), finalUrl: response.url };
  } finally {
    clearTimeout(timeout);
  }
}


export function formatNumber(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

export function agentDirectory(): string {
  return usageDirectory();
}

// ---------- codex ----------

const USAGE_URL_CODEX = "https://chatgpt.com/backend-api/wham/usage";

interface UsageWindow {
  used_percent?: number;
  reset_at?: number;
  reset_after_seconds?: number;
  limit_window_seconds?: number;
  window_minutes?: number;
}

interface CodexUsageResponse {
  rate_limit?: {
    primary_window?: UsageWindow | null;
    secondary_window?: UsageWindow | null;
  };
}

function accountIdFromJwt(token: string): string | undefined {
  try {
    const payloadPart = token.split(".")[1];
    if (!payloadPart) return undefined;

    const payload = JSON.parse(
      Buffer.from(payloadPart, "base64url").toString("utf8"),
    ) as Record<string, unknown>;
    const auth = payload["https://api.openai.com/auth"];
    if (!auth || typeof auth !== "object") return undefined;

    const accountId = (auth as Record<string, unknown>).chatgpt_account_id;
    return typeof accountId === "string" ? accountId : undefined;
  } catch {
    return undefined;
  }
}

function windowSeconds(window: UsageWindow): number | undefined {
  if (
    typeof window.limit_window_seconds === "number" &&
    Number.isFinite(window.limit_window_seconds) &&
    window.limit_window_seconds > 0
  ) {
    return window.limit_window_seconds;
  }

  if (
    typeof window.window_minutes === "number" &&
    Number.isFinite(window.window_minutes) &&
    window.window_minutes > 0
  ) {
    return window.window_minutes * 60;
  }

  return undefined;
}

function resetAtMs(window: UsageWindow, nowMs = Date.now()): number | undefined {
  if (typeof window.reset_at === "number" && Number.isFinite(window.reset_at)) {
    return window.reset_at > 10_000_000_000
      ? window.reset_at
      : window.reset_at * 1000;
  }

  if (
    typeof window.reset_after_seconds === "number" &&
    Number.isFinite(window.reset_after_seconds)
  ) {
    return nowMs + window.reset_after_seconds * 1000;
  }

  return undefined;
}

function windowLabel(window: UsageWindow): string | undefined {
  const totalSeconds = windowSeconds(window);
  if (totalSeconds === undefined) return undefined;

  return totalSeconds >= 86_400
    ? `${formatNumber(totalSeconds / 86_400)}D`
    : `${formatNumber(totalSeconds / 3_600)}H`;
}

export function formatReset(window: UsageWindow, nowMs = Date.now()): string | undefined {
  const label = windowLabel(window);
  const reset = resetAtMs(window, nowMs);
  if (!label || reset === undefined) return undefined;

  const formatted = new Intl.DateTimeFormat(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(new Date(reset));
  return `${label} ${formatted}`;
}

export function formatCodexWindow(window: UsageWindow, nowMs = Date.now()): string | undefined {
  const totalSeconds = windowSeconds(window);
  const usedPercent = window.used_percent;
  if (totalSeconds === undefined || typeof usedPercent !== "number") return undefined;

  const reset = resetAtMs(window, nowMs);
  if (reset === undefined) return undefined;
  const remainingSeconds = (reset - nowMs) / 1000;

  const elapsedSeconds = Math.max(
    0,
    Math.min(totalSeconds, totalSeconds - remainingSeconds),
  );
  const percent = Math.max(0, Math.min(100, usedPercent));
  // 100% is not actionable; the reset is. Footer colors ↻ red.
  const usage =
    formatNumber(percent) === "100"
      ? `↻${formatResetClock(reset, nowMs)}`
      : `${formatNumber(percent)}%`;

  if (totalSeconds >= 86_400) {
    const elapsedDays = elapsedSeconds / 86_400;
    const totalDays = totalSeconds / 86_400;
    return `${formatNumber(elapsedDays)}/${formatNumber(totalDays)}D: ${usage}`;
  }

  const elapsedHours = elapsedSeconds / 3_600;
  const totalHours = totalSeconds / 3_600;
  return `${formatNumber(elapsedHours)}/${formatNumber(totalHours)}H: ${usage}`;
}

const codexAccounts = new WeakMap<UsageDisplay, string>();
const codexOwnerFile = () => join(usageDirectory(), 'usage-codex-owner.json');
const accountScope = (id?: string) => id ? createHash('sha256').update(id).digest('hex').slice(0, 16) : undefined;

export async function codexScope(ctx: UsageContext) {
  const access = (await ctx.modelRegistry.getProviderAuth('openai-codex'))?.auth.apiKey;
  return access ? accountScope(accountIdFromJwt(access)) : undefined;
}

export function codexStamp(scope: string, entry: UsageDisplay & { fetchedAt: number }) {
  return createHash('sha256').update(JSON.stringify([scope, entry])).digest('hex');
}

export function matchesCodex(scope: string | undefined, entry: UsageDisplay & { fetchedAt: number }) {
  try { return !!scope && readMap<string>(codexOwnerFile()).stamp === codexStamp(scope, entry); }
  catch { return false; }
}

export function cacheDisplays(lease: Lease, displays: Record<string, UsageDisplay>, fetchedAt: number) {
  const entries = Object.fromEntries(Object.entries(displays).map(([key, display]) => [key, { ...display, fetchedAt }]));
  const codex = displays['codex-window'];
  if (codex) {
    const scope = codexAccounts.get(codex);
    lease.merge({ stamp: scope ? codexStamp(scope, entries['codex-window']!) : null }, codexOwnerFile());
  }
  lease.merge(entries);
}

export async function fetchCodex(ctx: UsageContext, defer?: (task: () => Promise<unknown>) => void): Promise<UsageDisplay> {
  const resolved = await ctx.modelRegistry.getProviderAuth("openai-codex");
  const accessToken = resolved?.auth.apiKey;
  if (!accessToken) throw new Error("OpenAI Codex authentication is unavailable");

  const accountId = accountIdFromJwt(accessToken);
  const headers = {
    authorization: `Bearer ${accessToken}`,
    ...(accountId ? { "chatgpt-account-id": accountId } : {}),
    "user-agent": "pi-codex-window/1.0",
  };
  const usage = await fetchJson(USAGE_URL_CODEX, headers) as CodexUsageResponse;
  const fetchedAt = Date.now();
  const count = savedResetCount(usage);
  const scope = accountScope(accountId);
  const display = codexDisplay(usage, fetchedAt);
  if (scope) codexAccounts.set(display, scope);
  try { display.scheduledReset = announcedCodexReset(display, scope, fetchedAt); } catch {}
  defer?.(refreshAnnouncement);
  try {
    display.savedResets = savedCodexResets(count, scope, fetchedAt, defer, (url, timeout) => fetchJson(url, headers, timeout));
  } catch { if (count) display.savedResets = { count }; }
  return display;
}

/** The soonest window reset: what a chip paces against, and what the shared
 *  cache publishes as `resetMs` (failover waits for it). */
function soonestReset(resets: readonly (number | undefined)[]): number | undefined {
  const known = resets.filter((at): at is number => at !== undefined && Number.isFinite(at));
  return known.length > 0 ? Math.min(...known) : undefined;
}

/** One `/usage` response as the chip value, the /command detail and the same
 *  windows as data (the shared cache's `windows`/`resetMs`). Exported for the
 *  parse tests: the failover extension reads the cache, not pi. */
export function codexDisplay(usage: CodexUsageResponse, nowMs = Date.now()): UsageDisplay {
  const windows = [
    usage.rate_limit?.primary_window,
    usage.rate_limit?.secondary_window,
  ]
    .filter((window): window is UsageWindow => {
      return (
        window != null &&
        typeof window.used_percent === "number" &&
        windowSeconds(window) !== undefined
      );
    })
    // Shortest first: the ~5h cap gates sooner than the 7-day quota.
    .sort(
      (left, right) => (windowSeconds(left) ?? 0) - (windowSeconds(right) ?? 0),
    );

  const value = windows
    .map((window) => formatCodexWindow(window, nowMs))
    .filter((formatted): formatted is string => formatted !== undefined)
    .join(" ");
  if (!value) throw new Error("no timed usage window was returned");

  const resetSummary = windows
    .map((window) => formatReset(window, nowMs))
    .filter((formatted): formatted is string => formatted !== undefined)
    .join(" ");
  const snapshots = windows
    .map((window) => usageWindowSnapshot(usageSpanLabel(windowSeconds(window)), window, nowMs))
    .filter((entry): entry is UsageWindowSnapshot => entry !== undefined);
  const resetMs = soonestReset(windows.map((window) => resetAtMs(window, nowMs)));
  return {
    value,
    commandText: `${value}\nResets: ${resetSummary}`,
    ...(resetMs !== undefined ? { resetMs } : {}),
    windows: snapshots,
  };
}

// ---------- claude ----------

const USAGE_URL_CLAUDE = "https://api.anthropic.com/api/oauth/usage";
// pi's own Anthropic login refreshes on the 2-minute poll. fetchedAt is
// stamped when the response lands, so a TTL of exactly POLL_INTERVAL_MS would
// still read as cached on the next tick (120s minus the request latency) and
// slip to every other tick; 110s leaves room for the 10s request timeout.
export const CLAUDE_WINDOW_CACHE_TTL_MS = 110_000;
const FIVE_HOURS_SECONDS = 5 * 3_600;
const SEVEN_DAYS_SECONDS = 7 * 86_400;

interface ClaudeUsageWindow {
  utilization?: number;
  resets_at?: string | null;
}

/** One meter in `/api/oauth/usage`'s `limits[]`: the same numbers as the
 *  per-family windows, plus an explicit span and which meter is being enforced.
 *
 *  `is_active` is NOT "has usage": Anthropic reports `weekly_all` with
 *  `is_active: false` while it still carries 33% of used quota, alongside an
 *  active `session` meter. It flags the window currently being enforced, so it
 *  must never gate rendering — only a missing reset does that. */
interface ClaudeLimit {
  kind?: string;
  group?: string;
  percent?: number;
  severity?: string;
  resets_at?: string | null;
  scope?: string | null;
  is_active?: boolean;
}

export interface ClaudeUsageResponse {
  five_hour?: ClaudeUsageWindow | null;
  seven_day?: ClaudeUsageWindow | null;
  seven_day_opus?: ClaudeUsageWindow | null;
  seven_day_sonnet?: ClaudeUsageWindow | null;
  limits?: ClaudeLimit[] | null;
  extra_usage?: {
    is_enabled?: boolean;
    monthly_limit?: number | null;
    used_credits?: number | null;
    utilization?: number | null;
  } | null;
}

/** Map an /api/oauth/usage window onto the generic UsageWindow shape so the
 *  codex formatters (pace warnings, ↻-at-limit, elapsed/total labels) apply
 *  unchanged: both scales are 0–100 with an ISO reset and a fixed span.
 *
 *  Anthropic nulls `resets_at` for an idle window (`five_hour` at 0%, which
 *  happens until you use Claude in a session). Without a reset there is no
 *  elapsed/total or reset to show, so the window is dropped here: the 5h chip
 *  is absent until you use Claude again, not missing from the response. */
function claudeWindowToUsageWindow(
  window: ClaudeUsageWindow | null | undefined,
  limitSeconds: number,
): UsageWindow | undefined {
  if (typeof window?.utilization !== "number" || !window.resets_at) return undefined;
  const resetMs = Date.parse(window.resets_at);
  if (!Number.isFinite(resetMs)) return undefined;
  return {
    used_percent: window.utilization,
    reset_at: Math.floor(resetMs / 1000),
    limit_window_seconds: limitSeconds,
  };
}

/** A paced window plus the name the detail block gives it. */
interface ClaudeWindow {
  window: UsageWindow;
  label: string;
  severity?: string;
}

const CLAUDE_LIMIT_KINDS: Record<string, { spanSeconds: number; label: string }> = {
  session: { spanSeconds: FIVE_HOURS_SECONDS, label: "5h session" },
  weekly_all: { spanSeconds: SEVEN_DAYS_SECONDS, label: "Weekly (all models)" },
  weekly_opus: { spanSeconds: SEVEN_DAYS_SECONDS, label: "Weekly Opus" },
  weekly_sonnet: { spanSeconds: SEVEN_DAYS_SECONDS, label: "Weekly Sonnet" },
};

/** Span and label for a limit, falling back to its group for kinds we have not
 *  seen yet (Anthropic adds meters without notice: `seven_day_cowork`, etc.). */
function claudeLimitSpan(limit: ClaudeLimit): { spanSeconds: number; label: string } {
  const known = CLAUDE_LIMIT_KINDS[limit.kind ?? ""];
  if (known) return known;
  const spanSeconds = limit.group === "weekly" ? SEVEN_DAYS_SECONDS : FIVE_HOURS_SECONDS;
  const name = (limit.kind ?? limit.scope ?? "limit").replace(/_/g, " ");
  return { spanSeconds, label: limit.scope && limit.kind ? `${name} (${limit.scope})` : name };
}

/** The `limits[]` meters as paced windows. A meter with no reset cannot be
 *  paced (nothing to show elapsed/total against), which is the only reason one
 *  is skipped: an unused meter reports `percent: 0` with `resets_at: null`. */
export function claudeLimitWindows(limits: readonly ClaudeLimit[]): ClaudeWindow[] {
  const windows: ClaudeWindow[] = [];
  for (const limit of limits) {
    if (typeof limit.percent !== "number" || !limit.resets_at) continue;
    const resetMs = Date.parse(limit.resets_at);
    if (!Number.isFinite(resetMs)) continue;
    const { spanSeconds, label } = claudeLimitSpan(limit);
    windows.push({
      label,
      ...(limit.severity !== undefined && limit.severity !== "normal" ? { severity: limit.severity } : {}),
      window: {
        used_percent: limit.percent,
        reset_at: Math.floor(resetMs / 1000),
        limit_window_seconds: spanSeconds,
      },
    });
  }
  return windows;
}

/** The model family of an Anthropic model id, for the chip's weekly window. */
export function claudeModelFamily(modelId: string | undefined): string | undefined {
  const id = modelId?.toLowerCase();
  if (!id) return undefined;
  for (const family of ["opus", "sonnet", "haiku"] as const) {
    if (id.includes(family)) return family;
  }
  return undefined;
}

/** The chip's windows for the model in use: the 5h session plus the weekly
 *  meter of that model's family. Without a family meter in the response —
 *  Pro's single weekly_all, or the family's window idle (no reset) — every
 *  meter stays. The /command detail always lists them all. */
export function claudeWindowsForFamily(
  windows: readonly ClaudeWindow[],
  family: string | undefined,
): ClaudeWindow[] {
  if (!family) return [...windows];
  const isFamilyWeekly = (entry: ClaudeWindow) =>
    entry.window.limit_window_seconds === SEVEN_DAYS_SECONDS &&
    new RegExp(`\\b${family}\\b`, "i").test(entry.label);
  if (!windows.some(isFamilyWeekly)) return [...windows];
  return windows.filter(
    (entry) => entry.window.limit_window_seconds !== SEVEN_DAYS_SECONDS || isFamilyWeekly(entry),
  );
}

/** Responses from before `limits[]` existed: the same shape from the per-family
 *  windows, so a payload without limits still renders. */
function claudeLegacyWindows(usage: ClaudeUsageResponse): ClaudeWindow[] {
  const rows: Array<[string, ClaudeUsageWindow | null | undefined, number]> = [
    ["5h session", usage.five_hour, FIVE_HOURS_SECONDS],
    ["Weekly (all models)", usage.seven_day, SEVEN_DAYS_SECONDS],
    ["Weekly Opus", usage.seven_day_opus, SEVEN_DAYS_SECONDS],
    ["Weekly Sonnet", usage.seven_day_sonnet, SEVEN_DAYS_SECONDS],
  ];
  const windows: ClaudeWindow[] = [];
  for (const [label, raw, seconds] of rows) {
    const window = claudeWindowToUsageWindow(raw, seconds);
    if (window) windows.push({ label, window });
  }
  return windows;
}

/** The detail block: every meter, including the idle ones the chip leaves out. */
function claudeDetail(usage: ClaudeUsageResponse, nowMs: number): string {
  const lines: string[] = [];
  for (const limit of usage.limits ?? []) {
    if (typeof limit.percent !== "number") continue;
    const resetMs = limit.resets_at ? Date.parse(limit.resets_at) : NaN;
    const notes = [
      Number.isFinite(resetMs) ? `resets ${formatResetClock(resetMs, nowMs)}` : undefined,
      limit.severity !== undefined && limit.severity !== "normal" ? limit.severity : undefined,
    ].filter((note): note is string => note !== undefined);
    const suffix = notes.length > 0 ? ` — ${notes.join(", ")}` : "";
    lines.push(`${claudeLimitSpan(limit).label}: ${formatNumber(limit.percent)}%${suffix}`);
  }
  if (lines.length === 0) {
    for (const { label, window } of claudeLegacyWindows(usage)) {
      const reset = typeof window.reset_at === "number" ? ` — resets ${formatResetClock(window.reset_at * 1000, nowMs)}` : "";
      lines.push(`${label}: ${formatNumber(toNumber(window.used_percent))}%${reset}`);
    }
  }
  const extra = usage.extra_usage;
  if (extra?.is_enabled) {
    lines.push(
      `Extra usage: ${formatDollars(toNumber(extra.used_credits))} of ` +
        `${formatDollars(toNumber(extra.monthly_limit))} (${formatNumber(extra.utilization ?? 0)}%)`,
    );
  }
  return lines.join("\n");
}

/** pi's own Anthropic subscription login (`/login` → Anthropic → OAuth). pi
 *  refreshes the access token itself, so a 401 means the login is gone. */
export async function fetchClaudeSubscription(ctx: UsageContext): Promise<UsageDisplay> {
  const token = await providerApiKey(ctx, "anthropic");
  if (!token) throw new Error("no Anthropic OAuth login in pi — run /login");
  return fetchClaudeUsage(
    token,
    "Anthropic OAuth token rejected — run /login again",
    claudeModelFamily(ctx.model?.id),
  );
}

/** pi-claude-subscription-connector loads without its usage-status.ts (it
 *  polled the same endpoint as claude-window), so its billing alarm lives
 *  here: Anthropic reports per response whether the request drew from extra
 *  usage instead of the plan. */
const CLAUDE_OVERAGE_HEADER = "anthropic-ratelimit-unified-overage-in-use";
export const CLAUDE_BILLING_STATUS = "claude-billing";

/** The footer's statuses-row text for one Anthropic OAuth response, or
 *  undefined when it was billed to the plan. */
export function claudeBillingAlarm(status: number, headers: Record<string, string | undefined>): string | undefined {
  if (headers[CLAUDE_OVERAGE_HEADER] === "true") return "⚠ Claude extra usage";
  // The "out of extra usage" failure: the payload didn't pass as a plan request.
  if (status === 400) return "⚠ Claude HTTP 400";
  return undefined;
}

async function fetchClaudeUsage(token: string, expiredMessage: string, family?: string): Promise<UsageDisplay> {
  return claudeUsageDisplay(await requestClaudeUsage(token, expiredMessage), family);
}

/** One /api/oauth/usage request; every family's display derives from it. */
export async function requestClaudeUsage(token: string, expiredMessage: string): Promise<ClaudeUsageResponse> {
  let usage: ClaudeUsageResponse;
  try {
    usage = (await fetchJson(USAGE_URL_CLAUDE, {
      authorization: `Bearer ${token}`,
      "anthropic-beta": "oauth-2025-04-20",
      "content-type": "application/json",
      // Required: non-claude-code agents get the hostile rate-limit bucket.
      "user-agent": "claude-code/2.1.257",
    })) as ClaudeUsageResponse;
  } catch (err) {
    if (err instanceof Error && err.message.includes("(401)")) {
      throw new Error(expiredMessage);
    }
    if (err instanceof Error && isRateLimitError(err)) {
      throw new Error(
        "Claude usage rate-limited (429) — backing off, will retry automatically",
      );
    }
    throw err;
  }
  return usage;
}

export function claudeUsageDisplay(usage: ClaudeUsageResponse, family?: string): UsageDisplay {
  // `limits[]` is authoritative: it names each meter and its reset. Prefer it
  // over inferring spans from the per-family windows.
  const nowMs = Date.now();
  const everyWindow =
    usage.limits && usage.limits.length > 0 ? claudeLimitWindows(usage.limits) : claudeLegacyWindows(usage);
  // The chip shows the meters of the model in use; the detail shows every one.
  const windows = claudeWindowsForFamily(everyWindow, family);

  const value = windows
    .map((entry) => formatCodexWindow(entry.window, nowMs))
    .filter((formatted): formatted is string => formatted !== undefined)
    .join(" ");
  const detail = claudeDetail(usage, nowMs);
  // Every meter idle is a normal state (nothing used yet this session), not a
  // failed fetch: say so instead of throwing and retrying on a backoff.
  // Every meter with a reset, not just the chip's family pick: the phone's line and its 90%
  // pushes want the all-models week too.
  const snapshots = everyWindow
    .map((entry) => usageWindowSnapshot(claudeShortLabel(entry.label), entry.window, nowMs))
    .filter((entry): entry is UsageWindowSnapshot => entry !== undefined);
  if (!value) return { value: "idle", commandText: detail.length > 0 ? detail : "idle", windows: snapshots };

  const resetSummary = windows
    .map((entry) => formatReset(entry.window, nowMs))
    .filter((formatted): formatted is string => formatted !== undefined)
    .join(" ");
  const commandText = detail.length > 0 ? detail : value;
  return { value, commandText: resetSummary ? `${commandText}\nResets: ${resetSummary}` : commandText, windows: snapshots };
}

// ---------- copilot ----------

interface QuotaSnapshot {
  entitlement?: number;
  remaining?: number;
  percent_remaining?: number;
  unlimited?: boolean;
  reset_date?: string;
}

interface CopilotUser {
  quota_reset_date?: string;
  quota_snapshots?: {
    premium_interactions?: QuotaSnapshot;
  };
}

interface StoredCopilotCredential {
  type?: "oauth" | "api_key";
  refresh?: string;
  enterpriseUrl?: string;
}

async function readStoredCopilotCredential(): Promise<StoredCopilotCredential | undefined> {
  try {
    const raw = await readFile(join(agentDirectory(), "auth.json"), "utf8");
    const auth = JSON.parse(raw) as Record<string, unknown>;
    const credential = auth["github-copilot"];
    return credential && typeof credential === "object"
      ? (credential as StoredCopilotCredential)
      : undefined;
  } catch (err) {
    // A missing auth.json just means Copilot isn't configured. Anything else
    // (corrupt JSON, bad permissions) should surface through fetch's error path
    // instead of masquerading as "not configured".
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
    return undefined;
  }
}

function normalizeHostname(value?: string): string | undefined {
  if (!value) return undefined;
  try {
    const url = value.includes("://") ? new URL(value) : new URL(`https://${value}`);
    return url.hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

export function copilotUsageEndpoint(enterpriseUrl?: string, copilotBaseUrl?: string): string {
  const enterpriseHost = normalizeHostname(enterpriseUrl);
  if (enterpriseHost && enterpriseHost !== "github.com") {
    return `https://api.${enterpriseHost}/copilot_internal/user`;
  }

  const copilotHost = normalizeHostname(copilotBaseUrl);
  if (copilotHost?.startsWith("copilot-api.")) {
    return `https://api.${copilotHost.slice("copilot-api.".length)}/copilot_internal/user`;
  }

  // Individual, business, and enterprise-cloud Copilot proxy hosts all use
  // api.github.com for the user quota endpoint.
  return "https://api.github.com/copilot_internal/user";
}

function previousMonthlyReset(reset: Date): Date {
  const year = reset.getUTCFullYear();
  const month = reset.getUTCMonth();
  const day = reset.getUTCDate();
  const lastDayOfPreviousMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();

  return new Date(
    Date.UTC(
      year,
      month - 1,
      Math.min(day, lastDayOfPreviousMonth),
      reset.getUTCHours(),
      reset.getUTCMinutes(),
      reset.getUTCSeconds(),
    ),
  );
}

export function parseResetDate(value?: string): Date | undefined {
  if (!value) return undefined;
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
  const date = new Date(dateOnly ? `${value}T00:00:00Z` : value);
  if (!Number.isFinite(date.getTime())) return undefined;
  // Date can roll an invalid calendar day forward (e.g. February 30).
  if (dateOnly && date.toISOString().slice(0, 10) !== value) return undefined;
  return date;
}

function copilotUsedPercent(quota: QuotaSnapshot): number | undefined {
  if (
    typeof quota.percent_remaining === "number" &&
    Number.isFinite(quota.percent_remaining)
  ) {
    return Math.max(0, Math.min(100, 100 - quota.percent_remaining));
  }

  if (
    typeof quota.entitlement === "number" &&
    quota.entitlement > 0 &&
    typeof quota.remaining === "number"
  ) {
    return Math.max(
      0,
      Math.min(100, ((quota.entitlement - quota.remaining) / quota.entitlement) * 100),
    );
  }

  return undefined;
}

/**
 * Local Mon–Fri days between two instants, each day weighted by how much of
 * it falls inside [fromMs, toMs). Local midnights, so DST days still count 1.
 */
export function workdaysBetween(fromMs: number, toMs: number): number {
  if (!(toMs > fromMs)) return 0;
  let total = 0;
  const from = new Date(fromMs);
  let day = new Date(from.getFullYear(), from.getMonth(), from.getDate());
  while (day.getTime() < toMs) {
    const next = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1);
    const weekday = day.getDay();
    if (weekday !== 0 && weekday !== 6) {
      const overlap = Math.min(next.getTime(), toMs) - Math.max(day.getTime(), fromMs);
      if (overlap > 0) total += overlap / (next.getTime() - day.getTime());
    }
    day = next;
  }
  return total;
}

function startOfLocalDay(ms: number): number {
  const date = new Date(ms);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/**
 * Workday-aware Copilot window: "11.5/21W: 59% 3.9%/d". W counts Mon–Fri
 * days in the cycle minus `oooDays` (workdays off still ahead), so the footer's
 * pace color ignores weekends. ↓ is the share left per workday from today on
 * (today counts whole), what to spend daily to land on the reset.
 */
interface CopilotWindow {
  percent: number;
  reset: Date;
  /** Workdays Mon–Fri used so far in the cycle. */
  elapsed: number;
  /** Workdays in the whole cycle (elapsed + what's ahead, minus OOO). */
  total: number;
  /** Workdays from today to the reset, minus OOO: what the rest must cover. */
  allowanceDays: number;
}

function copilotWindow(
  quota: QuotaSnapshot,
  resetDateValue?: string,
  nowMs = Date.now(),
  oooDays = 0,
): CopilotWindow | undefined {
  const percent = copilotUsedPercent(quota);
  const reset = parseResetDate(quota.reset_date ?? resetDateValue);
  if (percent === undefined || !reset) return undefined;

  const start = previousMonthlyReset(reset);
  const resetMs = reset.getTime();
  if (resetMs - start.getTime() <= 0) return undefined;

  const now = Math.max(start.getTime(), Math.min(resetMs, nowMs));
  const ooo = Math.max(0, oooDays);
  const elapsed = workdaysBetween(start.getTime(), now);
  const ahead = Math.max(0, workdaysBetween(now, resetMs) - ooo);
  const total = elapsed + ahead;
  if (!(total > 0)) return undefined;
  const allowanceDays = workdaysBetween(Math.max(start.getTime(), startOfLocalDay(now)), resetMs) - ooo;
  return { percent, reset, elapsed, total, allowanceDays };
}

function formatCopilotQuota(
  quota: QuotaSnapshot,
  resetDateValue?: string,
  nowMs = Date.now(),
  oooDays = 0,
): string | undefined {
  if (quota.unlimited) return "unlimited";

  const window = copilotWindow(quota, resetDateValue, nowMs, oooDays);
  if (!window) return undefined;

  // 100% is not actionable; the reset is. Footer colors ↻ red.
  if (formatNumber(window.percent) === "100") {
    const resetValue = quota.reset_date ?? resetDateValue;
    const when = /^\d{4}-\d{2}-\d{2}$/.test(resetValue ?? "")
      ? resetValue
      : formatResetClock(window.reset.getTime(), nowMs);
    return `${formatNumber(window.elapsed)}/${formatNumber(window.total)}W: ↻${when}`;
  }
  const allowance =
    window.allowanceDays > 0 ? ` ${formatNumber((100 - window.percent) / window.allowanceDays)}%/d` : "";
  return `${formatNumber(window.elapsed)}/${formatNumber(window.total)}W: ${formatNumber(window.percent)}%${allowance}`;
}

/** What the Copilot chip says, as numbers: no parsing "%/d" out of the text. */
export interface CopilotQuotaMeta {
  unlimited?: boolean;
  /** Premium interactions in the cycle (GitHub's own count, not tokens). */
  entitlement?: number;
  remaining?: number;
  /** 0–100; a rising number means less left. */
  usedPercent?: number;
  remainingPercent?: number;
  /** Percent of the allowance to spend per workday from today to the reset. */
  perDayPercent?: number;
  workdaysElapsed?: number;
  workdaysTotal?: number;
  allowanceWorkdays?: number;
  /** The billing-cycle reset, as GitHub reports it (usually a date). */
  resetDate?: string;
}

export function copilotQuotaMeta(
  quota: QuotaSnapshot,
  resetDateValue?: string,
  nowMs = Date.now(),
  oooDays = 0,
): CopilotQuotaMeta {
  const resetValue = quota.reset_date ?? resetDateValue;
  const meta: CopilotQuotaMeta = {
    ...(quota.unlimited ? { unlimited: true } : {}),
    ...(typeof quota.entitlement === "number" ? { entitlement: quota.entitlement } : {}),
    ...(typeof quota.remaining === "number" ? { remaining: quota.remaining } : {}),
    ...(resetValue ? { resetDate: resetValue } : {}),
  };
  if (quota.unlimited) return meta;

  const window = copilotWindow(quota, resetDateValue, nowMs, oooDays);
  if (!window) return meta;
  return {
    ...meta,
    usedPercent: window.percent,
    remainingPercent: 100 - window.percent,
    ...(window.allowanceDays > 0
      ? { perDayPercent: (100 - window.percent) / window.allowanceDays }
      : {}),
    workdaysElapsed: window.elapsed,
    workdaysTotal: window.total,
    allowanceWorkdays: window.allowanceDays,
  };
}

/** Footer's /footer OOO row: { days, setAt }; days set before this cycle began no longer count. */
export interface CopilotOoo {
  days: number;
  setAt?: string;
}

/** OOO days that still apply to the cycle ending at `reset`. */
export function effectiveOooDays(ooo: CopilotOoo | undefined, reset: Date | undefined): number {
  if (!ooo || !(ooo.days > 0)) return 0;
  if (!reset) return ooo.days;
  const setAt = ooo.setAt ? Date.parse(ooo.setAt) : Number.NaN;
  // No stamp (hand-edited file): trust it. A stamp from an earlier cycle: expired.
  if (Number.isFinite(setAt) && setAt < previousMonthlyReset(reset).getTime()) return 0;
  return ooo.days;
}

/** The OOO row from footer.json; a live /footer change overrides it via an event. */
async function readCopilotOoo(): Promise<CopilotOoo | undefined> {
  try {
    const parsed = JSON.parse(await readFile(join(agentDirectory(), "footer.json"), "utf8")) as {
      copilotOoo?: unknown;
      copilotOooSetAt?: unknown;
    };
    const days = Number(parsed.copilotOoo);
    if (!Number.isFinite(days) || days <= 0) return undefined;
    return { days, ...(typeof parsed.copilotOooSetAt === "string" ? { setAt: parsed.copilotOooSetAt } : {}) };
  } catch {
    return undefined;
  }
}

/** Set from footer's FOOTER_COPILOT_OOO_EVENT so unsaved /footer edits apply in this session. */
let copilotOooOverride: CopilotOoo | undefined;
export function setCopilotOooOverride(ooo: CopilotOoo | undefined): void {
  copilotOooOverride = ooo;
}

export const FOOTER_COPILOT_OOO_EVENT = "footer:copilot-ooo";

export function copilotUsageDisplay(
  quota: QuotaSnapshot,
  resetDateValue?: string,
  nowMs = Date.now(),
  oooDays = 0,
): UsageDisplay | undefined {
  const value = formatCopilotQuota(quota, resetDateValue, nowMs, oooDays);
  if (!value) return undefined;
  const meta = copilotQuotaMeta(quota, resetDateValue, nowMs, oooDays);
  if (quota.unlimited) return { value, quota: meta };
  const resetValue = quota.reset_date ?? resetDateValue;
  const reset = parseResetDate(resetValue);
  if (!reset) return undefined;
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(resetValue ?? "");
  const used = meta.usedPercent;
  const windows: UsageWindowSnapshot[] = typeof used === "number" && Number.isFinite(used)
    ? [{ label: "premium", percent: Math.round(Math.max(0, Math.min(100, used))),
        resets_at: dateOnly ? (resetValue as string) : reset.toISOString() }]
    : [];
  return dateOnly
    ? { value, resetDate: resetValue, quota: meta, windows }
    : { value, resetMs: reset.getTime(), quota: meta, windows };
}

export async function fetchCopilot(ctx: UsageContext): Promise<UsageDisplay> {
  const [resolved, stored] = await Promise.all([
    ctx.modelRegistry.getProviderAuth("github-copilot"),
    readStoredCopilotCredential(),
  ]);

  // Standard Pi Copilot OAuth stores the long-lived GitHub token as `refresh`.
  // Command-backed or direct API-key setups use Pi's securely resolved key.
  const token =
    stored?.type === "oauth" && stored.refresh
      ? stored.refresh
      : resolved?.auth.apiKey;
  if (!token) throw new Error("GitHub Copilot authentication is unavailable");

  const providerBaseUrl =
    resolved?.auth.baseUrl ?? ctx.modelRegistry.getProvider("github-copilot")?.baseUrl;
  const endpoint = copilotUsageEndpoint(stored?.enterpriseUrl, providerBaseUrl);
  return fetchCopilotQuota(token, endpoint);
}

/** The quota call itself: the GitHub token and the endpoint for its host. */
export async function fetchCopilotQuota(token: string, endpoint: string): Promise<UsageDisplay> {
  const usage = (await fetchJson(endpoint, {
    authorization: `Bearer ${token}`,
    accept: "application/vnd.github+json",
    "user-agent": "pi-copilot-window/1.0",
    "copilot-integration-id": "copilot-developer-cli",
  })) as CopilotUser;

  const quota = usage.quota_snapshots?.premium_interactions;
  if (!quota) throw new Error("premium interaction quota was not returned");

  const reset = parseResetDate(quota.reset_date ?? usage.quota_reset_date);
  const ooo = effectiveOooDays(copilotOooOverride ?? (await readCopilotOoo()), reset);
  const display = copilotUsageDisplay(quota, usage.quota_reset_date, Date.now(), ooo);
  if (!display) throw new Error("quota window could not be calculated");
  return display;
}

// ---------- grok ----------

const CREDITS_URL_GROK = "https://cli-chat-proxy.grok.com/v1/billing?format=credits";
const MONTHLY_URL_GROK = "https://cli-chat-proxy.grok.com/v1/billing";

interface GrokUsageWindow {
  used_percent: number;
  reset_at: number;
  limit_window_seconds: number;
}

interface WeeklyParse {
  window: GrokUsageWindow;
  inferred: boolean;
  unified: boolean;
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function money(value: unknown): number | undefined {
  const direct = asNumber(value);
  if (direct !== undefined) return direct;
  return asNumber(asRecord(value)?.val);
}

function parseIsoMs(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function parseWeekly(payload: unknown): WeeklyParse | undefined {
  const config = asRecord(asRecord(payload)?.config);
  if (!config) return undefined;

  const period = asRecord(config.currentPeriod);
  if (!period) return undefined;

  const type = typeof period.type === "string" ? period.type : "";
  if (type && !type.toUpperCase().includes("WEEK")) return undefined;

  const startMs = parseIsoMs(period.start);
  const endMs = parseIsoMs(period.end);
  if (startMs === undefined || endMs === undefined || endMs <= startMs) return undefined;

  const inferred = config.creditUsagePercent == null;
  const usedPercent = inferred
    ? endMs > Date.now() ? 0 : undefined
    : asNumber(config.creditUsagePercent);
  if (usedPercent === undefined) return undefined;

  return {
    inferred,
    unified: config.isUnifiedBillingUser === true,
    window: {
      used_percent: usedPercent,
      reset_at: endMs / 1000,
      limit_window_seconds: (endMs - startMs) / 1000,
    },
  };
}

function parseMonthly(payload: unknown): GrokUsageWindow | undefined {
  const config = asRecord(asRecord(payload)?.config);
  if (!config) return undefined;

  const startMs = parseIsoMs(config.billingPeriodStart);
  const endMs = parseIsoMs(config.billingPeriodEnd);
  const limit = money(config.monthlyLimit);
  const used = money(config.used);
  if (
    startMs === undefined ||
    endMs === undefined ||
    endMs <= startMs ||
    limit === undefined ||
    limit <= 0 ||
    used === undefined
  ) {
    return undefined;
  }

  return {
    used_percent: Math.max(0, Math.min(100, (used / limit) * 100)),
    reset_at: endMs / 1000,
    limit_window_seconds: (endMs - startMs) / 1000,
  };
}

function formatGrokWindow(window: GrokUsageWindow, nowMs = Date.now()): string | undefined {
  const totalSeconds = window.limit_window_seconds;
  if (!(totalSeconds > 0)) return undefined;

  const remainingSeconds = window.reset_at - nowMs / 1000;
  const elapsedSeconds = Math.max(0, Math.min(totalSeconds, totalSeconds - remainingSeconds));
  const percent = Math.max(0, Math.min(100, window.used_percent));
  // 100% is not actionable; the reset is. Footer colors ↻ red.
  const usage =
    formatNumber(percent) === "100"
      ? `↻${formatResetClock(window.reset_at * 1000, nowMs)}`
      : `${formatNumber(percent)}%`;

  if (totalSeconds >= 86_400) {
    const elapsedDays = elapsedSeconds / 86_400;
    const totalDays = totalSeconds / 86_400;
    return `${formatNumber(elapsedDays)}/${formatNumber(totalDays)}D: ${usage}`;
  }

  const elapsedHours = elapsedSeconds / 3_600;
  const totalHours = totalSeconds / 3_600;
  return `${formatNumber(elapsedHours)}/${formatNumber(totalHours)}H: ${usage}`;
}

export function grokUsageDisplay(window: GrokUsageWindow, nowMs = Date.now()): UsageDisplay | undefined {
  const value = formatGrokWindow(window, nowMs);
  if (!value) return undefined;
  const snap = usageWindowSnapshot(usageSpanLabel(window.limit_window_seconds), window, nowMs);
  return { value, resetMs: window.reset_at * 1000, windows: snap ? [snap] : [] };
}

export async function fetchGrok(ctx: UsageContext): Promise<UsageDisplay> {
  const resolved = await ctx.modelRegistry.getProviderAuth("xai");
  const accessToken = resolved?.auth.apiKey;
  if (!accessToken) throw new Error("xAI subscription authentication is unavailable");
  // Paid API keys are a different product and must never hit this endpoint.
  if (accessToken.startsWith("xai-")) {
    throw new Error("xAI API keys are not SuperGrok");
  }

  const grokHeaders = {
    authorization: `Bearer ${accessToken}`,
    "x-xai-token-auth": "xai-grok-cli",
    "user-agent": "pi-grok-window/1.0",
  };

  const credits = await fetchJson(CREDITS_URL_GROK, grokHeaders);
  const weekly = parseWeekly(credits);
  const shouldProbeMonthly = !weekly || (weekly.inferred && weekly.unified);

  let monthly: GrokUsageWindow | undefined;
  if (shouldProbeMonthly) {
    try {
      monthly = parseMonthly(await fetchJson(MONTHLY_URL_GROK, grokHeaders));
    } catch (err) {
      // A real weekly percent can still stand alone if the monthly probe fails.
      if (!weekly || weekly.inferred) throw err;
    }
  }

  const window = weekly && !(weekly.inferred && monthly) ? weekly.window : monthly;
  const display = window ? grokUsageDisplay(window) : undefined;
  if (!display) throw new Error("no SuperGrok usage window was returned");
  return display;
}

// ---------- cerebras ----------

/**
 * Cerebras exposes no usage/billing endpoint — rate limits arrive as
 * x-ratelimit-* response headers on every inference request. The probe is a
 * minimal non-streaming chat completion (max_tokens: 1, roughly a dozen
 * tokens total) whose cost is negligible next to a daily quota, parsed for
 * the daily request/token pairs archive/bin/cerebras-usage read.
 * Because the probe spends quota, the driver caches for the scrape TTL
 * instead of refetching on every settle like the free usage endpoints do.
 *
 * Daily windows reset at UTC midnight. Finer-grained remainders (minute/hour)
 * feed only the /command detail: token-bucket replenishment is continuous,
 * so fixed-window pace math would mislead on the chip.
 */
const CHAT_URL_CEREBRAS = "https://api.cerebras.ai/v1/chat/completions";
const CEREBRAS_PROBE_MODEL_FALLBACK = "qwen-3.8-27b";

function cerebrasHeader(
  headers: Headers,
  name: string,
  allowZero: boolean,
): number | undefined {
  const raw = headers.get(name)?.replace(/,/g, "").trim();
  if (!raw) return undefined;
  const parsed = Number.parseFloat(raw);
  if (!Number.isFinite(parsed)) return undefined;
  if (parsed < 0 || (!allowZero && parsed <= 0)) return undefined;
  return parsed;
}

/** Start of tomorrow in UTC — the daily quota's reset. */
function nextUtcMidnightMs(nowMs = Date.now()): number {
  const now = new Date(nowMs);
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
}

function cerebrasDayWindow(
  limit: number | undefined,
  remaining: number | undefined,
  resetMs: number,
): UsageWindow | undefined {
  if (limit === undefined || limit <= 0 || remaining === undefined) return undefined;
  return {
    used_percent: Math.max(0, Math.min(100, ((limit - remaining) / limit) * 100)),
    reset_at: resetMs / 1000,
    limit_window_seconds: 86_400,
  };
}

export async function fetchCerebras(ctx: UsageContext): Promise<UsageDisplay> {
  const apiKey =
    (await providerApiKey(ctx, "cerebras")) ?? process.env.CEREBRAS_API_KEY;
  if (!apiKey) {
    throw new Error("no Cerebras credential (pi auth or CEREBRAS_API_KEY)");
  }

  // Rate limits vary by model, so probe with the active one when it is ours.
  const probeModel =
    ctx.model?.provider === "cerebras" && ctx.model.id
      ? ctx.model.id
      : CEREBRAS_PROBE_MODEL_FALLBACK;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let headers: Headers;
  try {
    const response = await fetch(CHAT_URL_CEREBRAS, {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
        "user-agent": "pi-cerebras-window/1.0",
      },
      body: JSON.stringify({
        model: probeModel,
        messages: [{ role: "user", content: "hi" }],
        max_tokens: 1,
        stream: false,
      }),
      signal: controller.signal,
    });
    if (!response.ok) {
      const body = (await response.text().catch(() => "")).trim().slice(0, 200);
      const suffix = body ? `: ${body}` : "";
      if (response.status === 401) {
        throw new Error(`Cerebras authentication failed (401)${suffix}`);
      }
      if (response.status === 429) {
        throw new Error(`Cerebras rate limit exceeded (429)${suffix}`);
      }
      throw new Error(`usage probe failed (${response.status})${suffix}`);
    }
    headers = response.headers;
    // Drain the body so the socket can be reused; the probe's content is useless.
    await response.text().catch(() => {});
  } finally {
    clearTimeout(timeout);
  }

  const nowMs = Date.now();
  const resetMs = nextUtcMidnightMs(nowMs);

  const pairs: Array<{
    label: string;
    limit: number | undefined;
    remaining: number | undefined;
  }> = [
    {
      label: "requests",
      limit: cerebrasHeader(headers, "x-ratelimit-limit-requests-day", false),
      remaining: cerebrasHeader(headers, "x-ratelimit-remaining-requests-day", true),
    },
    {
      label: "tokens",
      limit: cerebrasHeader(headers, "x-ratelimit-limit-tokens-day", false),
      remaining: cerebrasHeader(headers, "x-ratelimit-remaining-tokens-day", true),
    },
  ];

  const windows = pairs.flatMap((pair) => {
    const window = cerebrasDayWindow(pair.limit, pair.remaining, resetMs);
    return window && pair.limit !== undefined && pair.remaining !== undefined
      ? [{ ...pair, limit: pair.limit, remaining: pair.remaining, window }]
      : [];
  });
  if (windows.length === 0) {
    throw new Error("probe returned no daily rate-limit headers");
  }

  const value = windows
    .map((entry) => formatCodexWindow(entry.window, nowMs))
    .filter((formatted): formatted is string => formatted !== undefined)
    .join(" ");
  if (!value) throw new Error("no Cerebras usage window was returned");

  const fmtInt = (n: number): string => Math.round(n).toLocaleString("en-US");
  const detail = windows.map((entry) => {
    const used = entry.limit - entry.remaining;
    return (
      `Daily ${entry.label}: ${fmtInt(used)} / ${fmtInt(entry.limit)}` +
      ` (${formatNumber(entry.window.used_percent ?? 0)}% used)`
    );
  });

  const finer: Array<[string, string]> = [
    ["req/min", headers.get("x-ratelimit-remaining-requests-minute") ?? ""],
    ["req/hr", headers.get("x-ratelimit-remaining-requests-hour") ?? ""],
    ["tok/min", headers.get("x-ratelimit-remaining-tokens-minute") ?? ""],
    ["tok/hr", headers.get("x-ratelimit-remaining-tokens-hour") ?? ""],
  ];
  const remainingBits = finer
    .filter(([, raw]) => raw.trim() !== "")
    .map(([label, raw]) => `${fmtInt(toNumber(raw.replace(/,/g, "")))} ${label}`);
  if (remainingBits.length > 0) {
    detail.push(`Remaining: ${remainingBits.join(", ")}`);
  }

  const resetSummary = windows
    .map((entry) => formatReset(entry.window, nowMs))
    .filter((formatted): formatted is string => formatted !== undefined)
    .join(" ");
  return {
    value,
    commandText: resetSummary ? `${detail.join("\n")}\nResets: ${resetSummary}` : detail.join("\n"),
  };
}

// ---------- ollama ----------

/**
 * Ollama has no usage API (ollama/ollama#12532) — the only source is the
 * server-rendered https://ollama.com/settings page, gated by the browser's
 * __Secure-session cookie (inference API keys don't work here). Cookie
 * candidates are tried freshest-first until one authenticates: an explicit
 * $OLLAMA_SESSION_COOKIE override, the live Safari cookie store (slides
 * forward on every ollama.com visit; needs Full Disk Access on the host
 * terminal and is silently skipped otherwise), then the secret command (lib/secrets.ts)
 * snapshot.
 *
 * The page (as of 2026-09) renders an "Included usage" monthly dollar meter
 * ("$0.09 of $60 used", per-model segments), an "Extra usage" balance, and a
 * request-history table whose per-request data-time/cost rows must never be
 * confused with the meter's numbers.
 */
const SETTINGS_URL_OLLAMA = "https://ollama.com/settings";
const COOKIE_ENV_OLLAMA = "OLLAMA_SESSION_COOKIE";
/** Safari's per-profile default cookie store; TCC-protected (Full Disk Access). */
const SAFARI_COOKIES_FILE =
  "Library/Containers/com.apple.Safari/Data/Library/Cookies/Cookies.binarycookies";

const OLLAMA_PLAN_RE = />\s*(pro|free|max|team)\s*</i;
const OLLAMA_SPENT_RE = /\$([\d.,]+) of \$([\d.,]+) used/;
const OLLAMA_RESET_RE = /data-time="([^"]+)"/g;
const OLLAMA_BALANCE_RE = /Balance remaining[\s\S]{0,400}?\$([\d.,]+)/;
const OLLAMA_SEGMENT_RE = /<button[^>]*data-usage-segment[^>]*>[\s\S]*?<\/button>/g;
const OLLAMA_SEGMENT_WIDTH_RE = /width:\s*([\d.]+)%/;
const OLLAMA_MODEL_RE = /data-model="([^"]+)"/;
const OLLAMA_REQUESTS_RE = /data-requests="(\d+)"/;

interface OllamaModelUsage {
  model: string;
  requests: number;
  dollars: number;
}

interface OllamaUsage {
  plan: string;
  spent: number;
  limit: number;
  resetMs?: number;
  extraBalance?: number;
  models: OllamaModelUsage[];
}

function parseOllamaSettings(html: string, nowMs: number): OllamaUsage {
  const spentMatch = OLLAMA_SPENT_RE.exec(html);
  if (!spentMatch) {
    throw new Error("settings page had no usage meter (signed out or page changed)");
  }
  const spent = toNumber(spentMatch[1]);
  const limit = toNumber(spentMatch[2]);

  // The plan badge renders before the meter; capitalized CSS handles display.
  const plan = OLLAMA_PLAN_RE.exec(html)?.[1]?.toLowerCase() ?? "unknown";

  // The meter's reset is the only future-dated data-time on the page — every
  // request-history row is in the past.
  let resetMs: number | undefined;
  for (const match of html.matchAll(OLLAMA_RESET_RE)) {
    const parsed = Date.parse(match[1] ?? "");
    if (Number.isFinite(parsed) && parsed > nowMs) {
      resetMs = parsed;
      break;
    }
  }

  // The extra-usage balance renders after the "Extra usage" heading.
  const extraIdx = html.indexOf("Extra usage");
  const extraBalance =
    extraIdx === -1
      ? undefined
      : toNumber(OLLAMA_BALANCE_RE.exec(html.slice(extraIdx))?.[1]);

  // Segment widths are relative to the filled bar, so a model's dollar share
  // of the meter is spent × width%.
  const models: OllamaModelUsage[] = [];
  for (const match of html.matchAll(OLLAMA_SEGMENT_RE)) {
    const button = match[0];
    const model = OLLAMA_MODEL_RE.exec(button)?.[1];
    if (!model) continue;
    const requests = OLLAMA_REQUESTS_RE.exec(button)?.[1];
    const width = Number.parseFloat(
      OLLAMA_SEGMENT_WIDTH_RE.exec(button)?.[1] ?? "0",
    );
    models.push({
      model,
      requests: requests !== undefined ? Number.parseInt(requests, 10) : 0,
      dollars: Math.round(spent * width) / 100,
    });
  }

  return { plan, spent, limit, resetMs, extraBalance, models };
}

/** Safari keeps cookies in a sandboxed binarycookies file; readable only with
 *  Full Disk Access granted to the host terminal (pi inherits it). The layout
 *  has drifted across macOS versions, so instead of pinning page/record
 *  offsets, locate the NUL-delimited run that identifies each cookie —
 *  "…<domain>\0<name>\0<path>\0<value>\0" — and validate the value's shape.
 *  Only the named cookies on the domain are read (the first valid record per
 *  name); every other cookie in the file is never interpreted or retained.
 *  Exported for the synthetic-blob tests. */
export function safariCookiesFrom(
  data: Buffer,
  domainSuffix: string,
  names: readonly string[],
  valid: (value: string, name: string) => boolean,
): Map<string, string> {
  const found = new Map<string, string>();
  for (const name of names) {
    const needle = `\0${name}\0`;
    let pos = data.indexOf(needle);
    while (pos !== -1) {
      // The domain string ends right before the name; path and value follow.
      const nameEnd = pos + needle.length;
      const pathEnd = data.indexOf(0, nameEnd);
      const valueEnd = pathEnd === -1 ? -1 : data.indexOf(0, pathEnd + 1);
      if (valueEnd !== -1) {
        const value = data.toString("latin1", pathEnd + 1, valueEnd);
        const domainStart = data.lastIndexOf(0, pos - 1) + 1;
        const domain = data.toString("latin1", domainStart, pos);
        if (domain.endsWith(domainSuffix) && valid(value, name)) {
          found.set(name, value);
          break;
        }
      }
      pos = data.indexOf(needle, pos + 1);
    }
  }
  return found;
}

/** safariCookiesFrom over the live store; empty when it is unreadable. */
async function safariCookies(
  domainSuffix: string,
  names: readonly string[],
  valid: (value: string, name: string) => boolean,
): Promise<Map<string, string>> {
  try {
    const data = await readFile(join(homedir(), SAFARI_COOKIES_FILE));
    return safariCookiesFrom(data, domainSuffix, names, valid);
  } catch {
    return new Map(); // no Full Disk Access, no Safari, or no cookie yet
  }
}

async function safariOllamaSessionCookie(): Promise<string | undefined> {
  // The session is an age-encrypted base64url blob (~412 chars).
  const cookies = await safariCookies("ollama.com", ["__Secure-session"], (value) =>
    /^[A-Za-z0-9_=\-]{100,2000}$/.test(value),
  );
  return cookies.get("__Secure-session");
}

/** Cookie candidates, freshest first: an explicit env override, the live
 *  Safari store, then the secret command. */
async function ollamaSessionCookies(): Promise<Array<{ source: string; value: string }>> {
  const candidates: Array<{ source: string; value: string }> = [];
  const fromEnv = process.env[COOKIE_ENV_OLLAMA]?.trim();
  if (fromEnv) candidates.push({ source: `$${COOKIE_ENV_OLLAMA}`, value: fromEnv });
  const fromSafari = await safariOllamaSessionCookie();
  if (fromSafari) candidates.push({ source: "safari", value: fromSafari });
  const fromSecret = await readSecret(COOKIE_ENV_OLLAMA);
  if (fromSecret) candidates.push({ source: secretSourceLabel(), value: fromSecret });
  // Dedupe (Safari and the secret store usually agree) so one stale round trip is skipped.
  return candidates.filter(
    (candidate, index) =>
      candidates.findIndex((other) => other.value === candidate.value) === index,
  );
}

export async function fetchOllama(_ctx: UsageContext): Promise<UsageDisplay> {
  const candidates = await ollamaSessionCookies();
  if (candidates.length === 0) {
    throw new NoUsageCredential(
      `no Ollama session cookie (${COOKIE_ENV_OLLAMA} env, ${secretSourceLabel()}, or readable Safari store)`,
    );
  }

  let lastError = new Error("no Ollama session cookie resolved");
  for (const { source, value } of candidates) {
    try {
      return await fetchOllamaWithCookie(value, source);
    } catch (err) {
      // Only a rejected/expired cookie justifies trying the next source;
      // network failures shouldn't be re-attempted against every source.
      if (err instanceof Error && err.message.includes("invalid or expired")) {
        lastError = err;
        continue;
      }
      throw err;
    }
  }
  throw lastError;
}

async function fetchOllamaWithCookie(
  cookie: string,
  source: string,
): Promise<UsageDisplay> {
  const { text, finalUrl } = await fetchText(SETTINGS_URL_OLLAMA, {
    accept: "text/html",
    // aid is ollama.com's device cookie; the scrape wants it present (even
    // empty) alongside the session.
    cookie: `__Secure-session=${cookie}; aid=`,
    "user-agent": "pi-ollama-usage/1.0",
  });
  if (finalUrl.includes("signin")) {
    throw new Error(`Ollama session cookie from ${source} is invalid or expired`);
  }

  const nowMs = Date.now();
  const usage = parseOllamaSettings(text, nowMs);
  if (usage.limit <= 0) throw new Error("usage meter had no limit");

  const percent = Math.round((usage.spent / usage.limit) * 100);
  const value = `${formatDollars(usage.spent)} / ${formatDollars(usage.limit)} (${percent}%)`;

  const detail = [
    `Included (${usage.plan}): ${formatDollars(usage.spent)} of ${formatDollars(usage.limit)}` +
      (usage.resetMs !== undefined
        ? ` — resets ${formatResetClock(usage.resetMs, nowMs)}`
        : ""),
  ];
  if (usage.extraBalance !== undefined) {
    detail.push(`Extra usage balance: ${formatDollars(usage.extraBalance)}`);
  }
  const top = [...usage.models]
    .sort((left, right) => right.dollars - left.dollars)
    .slice(0, 5);
  if (top.length > 0) {
    detail.push("Top models:");
    for (const entry of top) {
      detail.push(`  ${entry.model}: ${entry.requests} req (${formatDollars(entry.dollars)})`);
    }
  }

  return {
    value,
    commandText: detail.join("\n"),
    ...(usage.resetMs !== undefined ? { resetMs: usage.resetMs } : {}),
  };
}

// ---------- opencode-go ----------

/**
 * OpenCode Go usage. The key-authenticated usage API is the primary path.
 * Session cookies expire, and a stale `$OPENCODE_SESSION_COOKIE` used to
 * fail the whole chip before any other credential was tried:
 *
 *   GET https://opencode.ai/zen/go/v1/usage
 *   Authorization: Bearer <opencode-go API key>
 *   -> { usage: {
 *          rolling:  { status, percent, resetsAt },
 *          weekly:   { status, percent, resetsAt },
 *          monthly:  { status, percent, resetsAt } } }
 *
 * `percent` is already 0–100. This endpoint has no dollar figures, so the
 * chip is percent + reset only.
 *
 * The console JSON API remains a fallback when no API key is configured:
 *
 *   GET https://opencode.ai/console/api/go/status   (x-org-id: wrk_…)
 *   -> { access: { endsAt, meters: {
 *          fiveHour: { resetsAt, limitMicroCents, usedMicroCents },
 *          week:     { resetsAt, limitMicroCents, usedMicroCents },
 *          month:    { limitMicroCents, usedMicroCents } } } }
 *
 * It needs a workspace id and a `__Host-console_session` cookie
 * (`$OPENCODE_SESSION_COOKIE`, then Safari, then the secret command). Money fields are microcents
 * (1e8 per dollar) and arrive as JSON strings. The month meter has no
 * rolling window of its own, so its reset is the paid period end.
 * Both paths render through the shared codex window formatter.
 */
const COOKIE_ENV_OPENCODE_GO = "OPENCODE_SESSION_COOKIE";
const WORKSPACE_ENV_OPENCODE_GO = "OPENCODE_WORKSPACE_ID";
const WORKSPACE_CACHE_FILE = "opencode-workspace-id";
const MICROCENTS_PER_DOLLAR = 100_000_000;
const OPENCODE_GO_STATUS_URL = "https://opencode.ai/console/api/go/status";
const OPENCODE_GO_USAGE_URL = "https://opencode.ai/zen/go/v1/usage";
/** Console session cookie; the older `auth` cookie still gates the web app. */
const OPENCODE_GO_COOKIE_NAMES = ["__Host-console_session", "auth"] as const;
const OPENCODE_GO_WINDOWS = [
  { key: "fiveHour", seconds: 5 * 3_600, label: "5h rolling", fallbackToPeriodEnd: false },
  { key: "week", seconds: 7 * 86_400, label: "Weekly", fallbackToPeriodEnd: false },
  { key: "month", seconds: 30 * 86_400, label: "Monthly", fallbackToPeriodEnd: true },
] as const;
/** Key usage API windows. Lengths are the plan windows; the payload has no
 *  window size of its own, only `resetsAt`. */
const OPENCODE_GO_USAGE_WINDOWS = [
  { key: "rolling", seconds: 5 * 3_600, label: "5h rolling" },
  { key: "weekly", seconds: 7 * 86_400, label: "Weekly" },
  { key: "monthly", seconds: 30 * 86_400, label: "Monthly" },
] as const;

interface OpencodeGoMeter {
  label: string;
  seconds: number;
  /** Microcents from the console API. Absent on the key usage API. */
  usage: number | undefined;
  limit: number | undefined;
  percent: number;
  /** Epoch ms of rollover; undefined when the window has no reset. */
  resetMs: number | undefined;
}

function opencodeGoRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

function opencodeGoMicrocents(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

/** Session cookies for opencode.ai from Safari's cookie store. The console
 *  session is what the API accepts; the old `auth` cookie is read as a
 *  fallback candidate so a not-yet-refreshed Safari session fails with
 *  "invalid or expired" instead of "no cookie". */
async function safariOpencodeGoHeaders(): Promise<Array<{ source: string; header: string }>> {
  let data: Buffer;
  try {
    data = await readFile(join(homedir(), SAFARI_COOKIES_FILE));
  } catch {
    return []; // no Full Disk Access, no Safari, or no cookie yet
  }

  const headers: Array<{ source: string; header: string }> = [];
  for (const name of OPENCODE_GO_COOKIE_NAMES) {
    const needle = `${name}\0`;
    let pos = data.indexOf(needle);
    while (pos !== -1) {
      const pathEnd = data.indexOf(0, pos + needle.length);
      const valueEnd = pathEnd === -1 ? -1 : data.indexOf(0, pathEnd + 1);
      if (valueEnd !== -1) {
        const value = data.toString("latin1", pathEnd + 1, valueEnd);
        const domainStart = data.lastIndexOf(0, pos - 2) + 1;
        const domain = data.toString("latin1", domainStart, pos - 1);
        // Opaque session token: long, with no cookie metacharacters.
        if (domain.includes("opencode.ai") && /^[^\s;,\0]{20,4000}$/.test(value)) {
          headers.push({ source: `safari (${name})`, header: `${name}=${value}` });
          break; // one record per name is enough
        }
      }
      pos = data.indexOf(needle, pos + needle.length);
    }
  }
  return headers;
}

/** A bare value gets the console cookie name; a `name=value` pair for a
 *  known cookie name passes through untouched. Matching on the known names
 *  (not just any `token=`) keeps a bare base64 value ending in `=` from
 *  being misread as a pair. Exported for the parse tests. */
export function opencodeGoCookieHeader(value: string): string {
  const trimmed = value.trim().replace(/;+$/, "").trim();
  return /^(?:__Host-console_session|__Host-auth|auth)=/.test(trimmed)
    ? trimmed
    : `${OPENCODE_GO_COOKIE_NAMES[0]}=${trimmed}`;
}

/** Cookie candidates, freshest first: an explicit env override, the live
 *  Safari store (slides forward on every opencode.ai visit), then the
 *  secret command. */
async function opencodeGoCookieCandidates(): Promise<Array<{ source: string; header: string }>> {
  const candidates: Array<{ source: string; header: string }> = [];
  const fromEnv = process.env[COOKIE_ENV_OPENCODE_GO]?.trim();
  if (fromEnv) {
    candidates.push({ source: `$${COOKIE_ENV_OPENCODE_GO}`, header: opencodeGoCookieHeader(fromEnv) });
  }
  candidates.push(...(await safariOpencodeGoHeaders()));
  const fromSecret = await readSecret(COOKIE_ENV_OPENCODE_GO);
  if (fromSecret) candidates.push({ source: secretSourceLabel(), header: opencodeGoCookieHeader(fromSecret) });
  // Dedupe so one stale round trip is skipped when the stores agree.
  return candidates.filter(
    (candidate, index) =>
      candidates.findIndex((other) => other.header === candidate.header) === index,
  );
}

/** The wrk_… id from the console URL: env first, then the cache file the
 *  driver writes on its first success, so the env var is one-time setup. */
async function opencodeGoWorkspaceId(): Promise<string> {
  const fromEnv = process.env[WORKSPACE_ENV_OPENCODE_GO]?.trim();
  if (fromEnv) return fromEnv;
  try {
    const cached = (await readFile(join(agentDirectory(), WORKSPACE_CACHE_FILE), "utf8")).trim();
    if (/^wrk_[A-Za-z0-9]+$/.test(cached)) return cached;
  } catch {
    // No cached id yet; the error below explains the one-time setup.
  }
  throw new NoUsageCredential(
    `no OpenCode workspace id (set $${WORKSPACE_ENV_OPENCODE_GO} to the wrk_… id in your opencode.ai console URL)`,
  );
}

export function parseOpencodeGoStatus(payload: unknown): OpencodeGoMeter[] {
  const access = opencodeGoRecord(opencodeGoRecord(payload)?.access);
  const meters = opencodeGoRecord(access?.meters);
  if (!access || !meters) return [];
  const periodEndMs =
    typeof access.endsAt === "string" ? Date.parse(access.endsAt) : undefined;

  const parsed: OpencodeGoMeter[] = [];
  for (const window of OPENCODE_GO_WINDOWS) {
    const meter = opencodeGoRecord(meters[window.key]);
    if (!meter) continue;
    const usage = opencodeGoMicrocents(meter.usedMicroCents);
    const limit = opencodeGoMicrocents(meter.limitMicroCents);
    if (usage === undefined || limit === undefined) continue;
    const ownResetMs =
      typeof meter.resetsAt === "string" ? Date.parse(meter.resetsAt) : undefined;
    const resetMs =
      ownResetMs !== undefined && Number.isFinite(ownResetMs)
        ? ownResetMs
        : window.fallbackToPeriodEnd
          ? periodEndMs
          : undefined;
    parsed.push({
      label: window.label,
      seconds: window.seconds,
      usage,
      limit,
      percent: limit > 0 ? Math.round((usage / limit) * 1000) / 10 : 0,
      resetMs: resetMs !== undefined && Number.isFinite(resetMs) ? resetMs : undefined,
    });
  }
  return parsed;
}

/** Key usage API: `percent` is already 0–100 and `resetsAt` is ISO-8601.
 *  Exported for the parse tests. */
export function parseOpencodeGoUsage(payload: unknown): OpencodeGoMeter[] {
  const usage = opencodeGoRecord(opencodeGoRecord(payload)?.usage);
  if (!usage) return [];

  const parsed: OpencodeGoMeter[] = [];
  for (const window of OPENCODE_GO_USAGE_WINDOWS) {
    const meter = opencodeGoRecord(usage[window.key]);
    if (!meter) continue;
    const percent = opencodeGoMicrocents(meter.percent);
    if (percent === undefined) continue;
    const resetMs =
      typeof meter.resetsAt === "string" ? Date.parse(meter.resetsAt) : undefined;
    parsed.push({
      label: window.label,
      seconds: window.seconds,
      usage: undefined,
      limit: undefined,
      percent: Math.round(percent * 10) / 10,
      resetMs: resetMs !== undefined && Number.isFinite(resetMs) ? resetMs : undefined,
    });
  }
  return parsed;
}

function opencodeGoDollars(microcents: number): string {
  return formatDollars(microcents / MICROCENTS_PER_DOLLAR);
}

function opencodeGoAuthFailed(err: unknown): err is Error {
  return err instanceof Error && err.message.includes("invalid or expired");
}

/** The meters as cache data (the shared cache's `windows`): short label,
 *  rounded percent, ISO reset. Failover decides whether this provider is used
 *  up from these, so they must be written. */
function opencodeGoSnapshots(meters: readonly OpencodeGoMeter[]): UsageWindowSnapshot[] {
  return meters.map((meter) => ({
    label: usageSpanLabel(meter.seconds),
    percent: Math.round(Math.max(0, Math.min(100, meter.percent))),
    ...(meter.resetMs !== undefined ? { resets_at: new Date(meter.resetMs).toISOString() } : {}),
  }));
}

/** The chip value, the /command detail, and the same meters as data. Exported
 *  for the tests: the shared cache entry is this display plus `fetchedAt`. */
export function opencodeGoDisplay(meters: OpencodeGoMeter[]): UsageDisplay {
  const nowMs = Date.now();
  const groups = meters.map((meter) => ({
    meter,
    formatted: formatCodexWindow(
      {
        used_percent: meter.percent,
        reset_at: meter.resetMs !== undefined ? meter.resetMs / 1000 : undefined,
        limit_window_seconds: meter.seconds,
      },
      nowMs,
    ),
  }));
  const value = groups
    .map((group) => group.formatted)
    .filter((formatted): formatted is string => formatted !== undefined)
    .join(" ");
  if (!value) throw new Error("no OpenCode Go usage window was returned");

  const detail = groups.map((group) => {
    const percent = `${formatNumber(group.meter.percent)}%`;
    const reset =
      group.meter.resetMs !== undefined
        ? ` — resets ${formatResetClock(group.meter.resetMs, nowMs)}`
        : "";
    const money =
      group.meter.usage !== undefined && group.meter.limit !== undefined
        ? `${opencodeGoDollars(group.meter.usage)} of ${opencodeGoDollars(group.meter.limit)} (${percent})`
        : percent;
    return `${group.meter.label}: ${money}${reset}`;
  });
  const resetMs = soonestReset(meters.map((meter) => meter.resetMs));
  return {
    value,
    commandText: detail.join("\n"),
    ...(resetMs !== undefined ? { resetMs } : {}),
    windows: opencodeGoSnapshots(meters),
  };
}

/** pi auth first, then the env names other OpenCode clients use. */
async function fetchOpencodeGoWithKey(ctx: UsageContext): Promise<UsageDisplay | undefined> {
  const apiKey =
    (await providerApiKey(ctx, "opencode-go")) ??
    process.env.OPENCODE_API_KEY?.trim() ??
    process.env.OPENCODE_GO_API_KEY?.trim();
  if (!apiKey) return undefined;

  let payload: unknown;
  try {
    payload = await fetchJson(OPENCODE_GO_USAGE_URL, {
      authorization: `Bearer ${apiKey}`,
      "user-agent": "pi-opencode-go-window/1.0",
    });
  } catch (err) {
    if (err instanceof Error && /\((401|403)\)/.test(err.message)) {
      throw new Error("OpenCode Go API key is invalid or expired");
    }
    throw err;
  }

  const meters = parseOpencodeGoUsage(payload);
  if (meters.length === 0) {
    throw new Error("OpenCode Go usage API returned no windows (the API changed)");
  }
  return opencodeGoDisplay(meters);
}

async function fetchOpencodeGoWithCookie(
  workspaceId: string,
  header: string,
  source: string,
): Promise<UsageDisplay> {
  let payload: unknown;
  try {
    payload = await fetchJson(OPENCODE_GO_STATUS_URL, {
      // The console scopes every request to a workspace with this header.
      "x-org-id": workspaceId,
      cookie: header,
      "user-agent": "pi-opencode-go-window/1.0",
    });
  } catch (err) {
    if (err instanceof Error && /\((401|403)\)/.test(err.message)) {
      throw new Error(`OpenCode session cookie from ${source} is invalid or expired`);
    }
    throw err;
  }

  const meters = parseOpencodeGoStatus(payload);
  if (meters.length === 0) {
    throw new Error(
      "console API returned no Go meter windows (no Go plan on this workspace, or the API changed)",
    );
  }
  return opencodeGoDisplay(meters);
}

async function fetchOpencodeGoFromCookies(): Promise<UsageDisplay> {
  const workspaceId = await opencodeGoWorkspaceId();
  const candidates = await opencodeGoCookieCandidates();
  if (candidates.length === 0) {
    throw new NoUsageCredential(
      `no OpenCode session cookie ($${COOKIE_ENV_OPENCODE_GO} env, ${secretSourceLabel()}, or readable Safari store — log in to opencode.ai in Safari)`,
    );
  }

  let lastError = new Error("no OpenCode session cookie resolved");
  for (const { source, header } of candidates) {
    try {
      const display = await fetchOpencodeGoWithCookie(workspaceId, header, source);
      // Remember the id so the env var is one-time setup.
      await writeFile(join(agentDirectory(), WORKSPACE_CACHE_FILE), `${workspaceId}\n`).catch(() => {});
      return display;
    } catch (err) {
      // Only a rejected/expired cookie justifies trying the next source; a
      // bad workspace id or a changed API fails identically for every cookie.
      if (err instanceof Error && err.message.includes("invalid or expired")) {
        lastError = err;
        continue;
      }
      throw err;
    }
  }
  throw lastError;
}

export async function fetchOpencodeGo(ctx: UsageContext): Promise<UsageDisplay> {
  let keyAuthError: Error | undefined;
  try {
    const fromKey = await fetchOpencodeGoWithKey(ctx);
    if (fromKey) return fromKey;
  } catch (err) {
    // A rejected key should not hide a working console session, but a
    // transport or shape error must not be masked by a stale cookie.
    if (!opencodeGoAuthFailed(err)) throw err;
    keyAuthError = err;
  }

  try {
    return await fetchOpencodeGoFromCookies();
  } catch (err) {
    // $OPENCODE_SESSION_COOKIE going stale used to be the only error the
    // chip showed. Prefer the key failure when the cookie path cannot auth.
    if (
      keyAuthError &&
      (opencodeGoAuthFailed(err) ||
        (err instanceof Error && /no OpenCode (session cookie|workspace id)/.test(err.message)))
    ) {
      throw keyAuthError;
    }
    throw err;
  }
}

// ---------- fireworks-nexus ----------

/**
 * Fireworks Nexus plan meter, read with the Nexus inference API key: no
 * browser session. The key is `$FIREWORKS_NEXUS_API_KEY`, else the secret
 * command. The key's user (`accounts/{a}/users/{u}`) is looked up once
 * (GET /verifyApiKey for the account and developer email, then ListUsers by
 * that email) and cached in `nexus-user.json` in the usage dir; the file
 * holds the resource name only. Then GET …/nexusPlanUsage: `rollingWindow`
 * is the 5h session, `monthly` the month, `usedPercent` a percent, `endTime`
 * the reset. The key never reaches an error, the log or the disk.
 */
const NEXUS_KEY_ENV = "FIREWORKS_NEXUS_API_KEY";
const NEXUS_GATEWAY_ENV = "NEXUS_GATEWAY_URL";
const NEXUS_GATEWAY = "https://api.fireworks.ai";
const NEXUS_USER_FILE = "nexus-user.json";
const NEXUS_REJECTED = "Nexus API key rejected";
const NEXUS_MAX_BODY_BYTES = 1024 * 1024;
const NEXUS_USER_RE = /^accounts\/([^/\s]{1,256})\/users\/([^/\s]{1,256})$/;
/** Scrape-polite drivers poll in the background no more often than this. */
export const SCRAPE_BACKGROUND_MIN_INTERVAL_MS = 15 * 60 * 1000;

/** A key this process saw rejected, and until when it is not retried. Memory only. */
let nexusRejected: { key: string; until: number } | undefined;

/** `$NEXUS_GATEWAY_URL` (https, or http on loopback: the Nexus CLI's override), else the public API. */
function nexusGatewayBase(): string {
  const raw = process.env[NEXUS_GATEWAY_ENV]?.trim();
  if (!raw) return NEXUS_GATEWAY;
  try {
    const url = new URL(raw);
    const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
    if (url.protocol === "https:" || (url.protocol === "http:" && loopback)) return raw.replace(/\/+$/, "");
  } catch {
    // An unparseable override falls back to the public API.
  }
  return NEXUS_GATEWAY;
}

/** A thrown fetch error as a class of failure, never echoing the request. */
function nexusRequestError(err: unknown): Error {
  const e = err as { name?: string; code?: unknown; cause?: { name?: string; code?: unknown } } | undefined;
  if (e?.name === "TimeoutError" || e?.name === "AbortError" || e?.cause?.name === "TimeoutError") {
    return new Error(`Nexus request timed out after ${REQUEST_TIMEOUT_MS / 1000}s`);
  }
  const raw = e?.cause?.code ?? e?.code;
  const code = typeof raw === "string" && /^[A-Z0-9_]{1,64}$/.test(raw) ? raw : (e?.cause?.name ?? e?.name ?? "error");
  return new Error(`Nexus request failed: network ${/^[A-Za-z0-9_]{1,64}$/.test(code) ? code : "error"}`);
}

/** GET with the key as a Bearer token: never a cookie, never a followed redirect. */
function nexusGet(url: string, key: string): Promise<Response> {
  return fetch(url, {
    headers: {
      authorization: `Bearer ${key}`,
      accept: "application/json",
      "user-agent": "pi-fireworks-nexus-window/1.0",
    },
    redirect: "error",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  }).catch((err) => {
    throw nexusRequestError(err);
  });
}

async function nexusJson(response: Response): Promise<unknown> {
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > NEXUS_MAX_BODY_BYTES) {
    await response.body?.cancel().catch(() => {});
    throw new Error("invalid Nexus response");
  }
  let text = "";
  if (response.body) {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read().catch((err) => {
          throw nexusRequestError(err);
        });
        if (done) break;
        total += value.byteLength;
        if (total > NEXUS_MAX_BODY_BYTES) {
          await reader.cancel().catch(() => {});
          throw new Error("invalid Nexus response");
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    text = Buffer.concat(chunks).toString("utf8");
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("invalid Nexus response");
  }
}

/** Remember a rejected key for one background interval, then say so. */
function nexusReject(key: string): Error {
  nexusRejected = { key, until: Date.now() + SCRAPE_BACKGROUND_MIN_INTERVAL_MS };
  return new Error(NEXUS_REJECTED);
}

async function readNexusUser(): Promise<string | undefined> {
  try {
    const parsed = JSON.parse(await readFile(join(agentDirectory(), NEXUS_USER_FILE), "utf8")) as { name?: unknown };
    return typeof parsed?.name === "string" && NEXUS_USER_RE.test(parsed.name) ? parsed.name : undefined;
  } catch {
    return undefined;
  }
}

async function writeNexusUser(name: string | undefined): Promise<void> {
  const dir = agentDirectory();
  const file = join(dir, NEXUS_USER_FILE);
  if (name === undefined) {
    await rm(file, { force: true }).catch(() => {});
    return;
  }
  const tmp = join(dir, `${NEXUS_USER_FILE}.${process.pid}.${Date.now()}.tmp`);
  try {
    await writeFile(tmp, `${JSON.stringify({ name })}\n`, { mode: 0o600 });
    await rename(tmp, file);
  } catch {
    await rm(tmp, { force: true }).catch(() => {});
  }
}

/** The key's user resource name, from /verifyApiKey then ListUsers by email. */
async function lookupNexusUser(base: string, key: string): Promise<string> {
  const verified = await nexusGet(`${base}/verifyApiKey`, key);
  if (verified.status === 401 || verified.status === 403) throw nexusReject(key);
  if (!verified.ok) throw new Error(`Nexus request failed (verify ${verified.status})`);
  await verified.body?.cancel().catch(() => {});
  const account = (verified.headers.get("x-fireworks-account-id") ?? "").trim().replace(/^accounts\//, "");
  const email = (verified.headers.get("x-fireworks-developer-email") ?? "").trim();
  if (!account || !email || /["\\\s/]/.test(account) || /["\\\s]/.test(email)) {
    throw new Error("Nexus API key has no developer user (a service-account key?)");
  }
  const query = new URLSearchParams({ filter: `email="${email}"`, pageSize: "2" });
  const listed = await nexusGet(`${base}/v1/accounts/${encodeURIComponent(account)}/users?${query}`, key);
  if (listed.status === 401 || listed.status === 403) throw nexusReject(key);
  if (!listed.ok) throw new Error(`Nexus request failed (users ${listed.status})`);
  const body = (await nexusJson(listed)) as { users?: Array<{ name?: unknown }> } | null;
  const users = Array.isArray(body?.users) ? body.users : [];
  const name = users
    .map((user) => user?.name)
    .find((n): n is string => typeof n === "string" && NEXUS_USER_RE.exec(n)?.[1] === account);
  if (!name) throw new Error("Nexus API key's user was not found on its account");
  await writeNexusUser(name);
  return name;
}

export async function fetchNexus(_ctx: UsageContext): Promise<UsageDisplay> {
  const key = await envOrSecret(NEXUS_KEY_ENV);
  // No key at all is "signed out": the background gate skips it silently.
  if (!key) throw new MissingBillingCredential(`no Nexus API key ($${NEXUS_KEY_ENV} env or ${secretSourceLabel()})`);
  if (!/^[\x21-\x7e]{1,4096}$/.test(key)) throw new Error("Nexus API key is malformed");
  // A rejected key is not retried every turn: once per background interval.
  if (nexusRejected?.key === key && nexusRejected.until > Date.now()) throw new Error(NEXUS_REJECTED);
  nexusRejected = undefined;
  const base = nexusGatewayBase();
  let name = await readNexusUser();
  let fromCache = name !== undefined;
  for (;;) {
    name ??= await lookupNexusUser(base, key);
    const [, account = "", user = ""] = NEXUS_USER_RE.exec(name) ?? [];
    const response = await nexusGet(
      `${base}/v1/accounts/${encodeURIComponent(account)}/users/${encodeURIComponent(user)}/nexusPlanUsage`,
      key,
    );
    // A cached user from another key (or a since-removed one): look it up again, once.
    if (fromCache && (response.status === 403 || response.status === 404)) {
      await response.body?.cancel().catch(() => {});
      await writeNexusUser(undefined);
      name = undefined;
      fromCache = false;
      continue;
    }
    if (response.status === 401 || response.status === 403) throw nexusReject(key);
    if (response.status === 404) throw new Error("Nexus plan usage not found for this API key's user (404)");
    if (!response.ok) throw new Error(`Nexus request failed (${response.status})`);
    return nexusDisplay((await nexusJson(response)) as NexusPlanUsage);
  }
}

