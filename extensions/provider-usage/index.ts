/**
 * All usage/quota chips in one extension: codex, copilot, grok, claude (pi's
 * Anthropic OAuth), cerebras, opencode-go, fireworks-nexus (status-line
 * windows) and baseten,
 * openrouter, ollama, openai-api, anthropic-api, fireworks (cost-slot chips).
 *
 * Each provider is a Driver: a provider gate, a fetch, and a display mode.
 * The display mode decides where the value lands:
 *   - statusKey  → ctx.ui.setStatus, painted by footer's INLINE_STATUS_KEYS
 *                  with per-window pace coloring
 *   - stashKey   → globalThis stash read by footer for the cost slot, plus an
 *                  update event so the footer repaints immediately
 *
 * Consolidated from five near-identical extensions. The scaffolding (generation
 * guard, stale-value paint, warn-once failure logging, lifecycle handlers,
 * command registration) lives here once; only gates and fetches differ.
 *
 * Fire-and-forget refresh: pi awaits session_start/model_select handlers, so
 * awaiting the usage round-trip there blocks TUI startup and the model picker.
 * Per-driver generation guards discard stale responses instead.
 *
 * `provider_usage` reads this cache and refetches one named driver only when
 * asked. No prompt snippet: the tool schema is the whole boot cost.
 */

import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { appendFile, mkdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { settingsFor } from "../../lib/config.ts";
import { envOrSecret, readSecret, secretSourceLabel } from "../../lib/secrets.ts";
import { activateToolSearch } from "../../lib/tool-search.ts";
import { latestUsage, publishUsage, type ProviderUsageSnapshot, type UsageWindowSnapshot } from "../../lib/usage-snapshot.ts";
import { nexusDisplay } from "./nexus.ts";

const REQUEST_TIMEOUT_MS = 10_000;
const SLOW_BILLING_TIMEOUT_MS = 30_000;
// Baseten's usage summary can exceed 30s under load, even for a single page.
const BASETEN_TIMEOUT_MS = 90_000;
// Providers that update billing data hourly; no point polling faster.
const HOURLY_CACHE_TTL_MS = 5 * 60 * 1000;
// HTML scrapes: a full page render per poll, so stay polite.
const SCRAPE_CACHE_TTL_MS = 60_000;
// A failed fetch must not retry on every settle: without backoff a 429 keeps
// the token in the hostile bucket (and console.error interleaves with the
// footer TUI, looking "broke"). Minimum quiet period after any failure.
const FAILURE_COOLDOWN_MS = 30_000;
// 429s back off to the community-safe cadence even when there is no cached
// value to serve (the success-path TTL alone doesn't cover that case).
const RATE_LIMIT_COOLDOWN_MS = 180_000;
// Mid-run refresh: agent_settled never fires during a long run, so a timer
// covers the 11-minute-stuck case. TTLs still gate actual API fetches.
const POLL_INTERVAL_MS = 2 * 60 * 1000;
// A session with no turn for this long stops fetching on poll ticks (every
// provider): an idle pi left open on a subscription model would otherwise hit
// the usage APIs around the clock. It still adopts what active sessions write
// to the shared cache file, and its next turn refreshes right away.
export const IDLE_POLL_MS = 10 * 60 * 1000;

/** Whether a poll tick may call provider APIs: mid-run, or a turn ended within IDLE_POLL_MS. */
export function pollFetches(running: boolean, lastTurnMs: number | undefined, nowMs: number): boolean {
  return running || (lastTurnMs !== undefined && nowMs - lastTurnMs < IDLE_POLL_MS);
}
// Shared on-disk cache so N concurrent agents do 1 API fetch, not N.
// File reads are cheap; API fetches (and the cerebras quota-spending probe)
// are serialized on the lock dir. Inactive sessions adopt the file value.
const SHARED_CACHE_FILE = "usage-cache.json";
const SHARED_CACHE_LOCK = "usage-cache.lock";
/** A lock older than this is a crashed fetcher; steal it. Fetch timeouts top out at 30s. */
const SHARED_LOCK_STALE_MS = 60_000;

interface CachedEntry {
  value: string;
  commandText?: string;
  resetMs?: number;
  resetDate?: string;
  /** The numbers behind `value`, so tools (botsun's budget) needn't parse it. */
  quota?: CopilotQuotaMeta;
  /** The windows behind `value`, as data (usage-snapshot: botsun's phone line and pushes). */
  windows?: UsageWindowSnapshot[];
  fetchedAt: number;
}

function cacheFilePath(): string {
  return join(agentDirectory(), SHARED_CACHE_FILE);
}

function cacheLockPath(): string {
  return join(agentDirectory(), SHARED_CACHE_LOCK);
}

/** File TTL: drivers without a memory TTL (window chips) share for one poll interval. */
function fileTtlFor(driver: Driver): number {
  return driver.cacheTtlMs ?? POLL_INTERVAL_MS;
}

async function readSharedCache(): Promise<Record<string, CachedEntry>> {
  try {
    const parsed: unknown = JSON.parse(await readFile(cacheFilePath(), "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as Record<string, CachedEntry>;
  } catch {
    return {};
  }
}

async function writeSharedEntry(driverId: string, display: UsageDisplay, fetchedAt: number): Promise<void> {
  try {
    const file = cacheFilePath();
    const current = await readSharedCache();
    current[driverId] = {
      value: display.value,
      ...(display.commandText !== undefined ? { commandText: display.commandText } : {}),
      ...(display.resetMs !== undefined ? { resetMs: display.resetMs } : {}),
      ...(display.resetDate !== undefined ? { resetDate: display.resetDate } : {}),
      ...(display.quota !== undefined ? { quota: display.quota } : {}),
      ...(display.windows !== undefined ? { windows: display.windows } : {}),
      fetchedAt,
    };
    // Atomic write: tmp + rename so concurrent readers never see half a JSON doc.
    const tmp = `${file}.tmp.${process.pid}`;
    await writeFile(tmp, JSON.stringify(current));
    await rename(tmp, file);
  } catch {
    // Cache is best-effort; the in-memory value already painted.
  }
}

/** mkdir-based lock: true when we won the fetch. Stale locks get stolen. */
async function tryAcquireCacheLock(): Promise<boolean> {
  const lock = cacheLockPath();
  try {
    await mkdir(lock);
    return true;
  } catch {
    // EEXIST: someone else is fetching (or crashed mid-fetch).
  }
  try {
    const info = await stat(lock);
    if (Date.now() - info.mtimeMs < SHARED_LOCK_STALE_MS) return false;
    await rm(lock, { recursive: true, force: true });
    await mkdir(lock);
    return true;
  } catch {
    return false;
  }
}

async function releaseCacheLock(lock = cacheLockPath()): Promise<void> {
  try {
    await rm(lock, { recursive: true, force: true });
  } catch {
    // Best-effort; staleness handling steals it next time.
  }
}

/** Marks the lock fresh again (its mtime), so a long-running holder isn't taken for a crashed one. */
async function touchCacheLock(lock: string): Promise<void> {
  try {
    const now = new Date();
    await utimes(lock, now, now);
  } catch {
    // Gone or unreadable: the next acquire sorts it out.
  }
}
const STASH_KEY_BASETEN = "__piBasetenUsage";
const STASH_KEY_OPENROUTER = "__piOpenRouterUsage";
const STASH_KEY_OLLAMA = "__piOllamaUsage";
const EVENT_BASETEN = "baseten-usage:updated";
const EVENT_OPENROUTER = "openrouter-usage:updated";
const EVENT_OLLAMA = "ollama-usage:updated";
const BUDGET_ENV_BASETEN = "BASETEN_MONTHLY_BUDGET";
const BUDGET_ENV_OPENROUTER = "OPENROUTER_MONTHLY_BUDGET";

interface UsageDisplay {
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
}

interface Driver {
  /** Log prefix, e.g. "[codex-window] usage fetch failed". */
  id: string;
  provider: string;
  /** Shared-cache variant when the chip's value varies by model (claude
   *  filters its weekly meters to the model's family): sessions on different
   *  variants must not adopt each other's entries. */
  cacheVariant?: (ctx: ExtensionContext) => string | undefined;
  statusKey?: string;
  stashKey?: string;
  updateEvent?: string;
  /** Undefined = refetch on every settle (the window chips' old behavior). */
  cacheTtlMs?: number;
  /** Per-request timeout; defaults to 10s. Baseten's billing API has slow
   *  stretches (observed 9s responses), so it gets a looser leash. */
  timeoutMs?: number;
  command: { name: string; description: string; scopeNote: string };
  /** Background polls require OAuth unless the fetch resolves its own credentials (billing, ownCredential). */
  background?: boolean;
  billing?: boolean;
  /** Resolves its own credential (a cookie); throws MissingBillingCredential when there is none. */
  ownCredential?: boolean;
  /** Minimum background interval; defaults to hourly for billing, else 5 minutes. */
  backgroundFloorMs?: number;
  isActive(ctx: ExtensionContext): boolean;
  fetch(ctx: ExtensionContext): Promise<UsageDisplay>;
}

interface DriverState {
  generation: number;
  last: UsageDisplay | undefined;
  /** Which cache variant `last` is from, so a variant switch (claude family)
   *  retires the in-memory value instead of serving the old family's windows. */
  lastCacheKey?: string;
  lastFetchMs: number;
  lastFailureMs: number;
  rateLimited: boolean;
  warned: boolean;
}

const states = new Map<string, DriverState>();

function stateFor(driver: Driver): DriverState {
  let state = states.get(driver.id);
  if (!state) {
    state = { generation: 0, last: undefined, lastFetchMs: 0, lastFailureMs: 0, rateLimited: false, warned: false };
    states.set(driver.id, state);
  }
  return state;
}

/** The shared-cache key: the driver id, plus a variant when the chip varies by
 *  model (claude's family filter), so a session never adopts another family's
 *  weekly windows. */
function cacheKeyFor(driver: Driver, ctx: ExtensionContext): string {
  try {
    const variant = driver.cacheVariant?.(ctx);
    return variant ? `${driver.id}:${variant}` : driver.id;
  } catch (err) {
    if (isStaleCtxError(err)) throw err;
    return driver.id;
  }
}

// ---------- shared helpers ----------

function isProvider(ctx: ExtensionContext, provider: string): boolean {
  return ctx.model?.provider === provider;
}

/** True for 429 / rate_limit_error bodies, whose raw JSON must never reach
 *  the log. Callers throw a short
 *  friendly message instead, and refreshDriver backs off. */
function isRateLimitError(err: Error): boolean {
  return err.message.includes("(429)") || err.message.includes("rate_limit") || err.message.includes("Rate limited");
}

/** One line to provider-usage.log in the agent dir, best effort. Not
 *  console.error: that interleaves with the footer TUI. Never rejects; callers
 *  that report an outcome await it, so the line is on disk once they return
 *  (appendFile creates the file before it writes, so an empty log otherwise
 *  reads as "nothing logged"). */
function logLine(message: string): Promise<void> {
  const line = `${new Date().toISOString()} ${message}\n`;
  return appendFile(join(agentDirectory(), "provider-usage.log"), line).catch(() => {});
}

/** For the .catch of a background refresh nothing awaits: a rethrow there is an
 *  unhandled rejection, which ends pi. A stale ctx is the session going away;
 *  anything else is logged and dropped, and the next poll tries again. */
function dropBackgroundError(driverId: string): (err: unknown) => void {
  return (err) => {
    if (isStaleCtxError(err)) return;
    void logLine(`[${driverId}] background refresh failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  };
}

/** A captured ctx used after newSession/fork/switchSession/reload throws this.
 *  Background ticks must treat it as "session gone" and bail, not log it. */
function isStaleCtxError(err: unknown): boolean {
  return err instanceof Error && err.message.includes("ctx is stale");
}

/** driver.isActive that bails to undefined instead of throwing on a stale ctx. */
function safeIsActive(driver: Driver, ctx: ExtensionContext): boolean | undefined {
  try {
    return driver.isActive(ctx);
  } catch (err) {
    if (isStaleCtxError(err)) return undefined;
    throw err;
  }
}

/** ctx.ui.setStatus that reports false instead of throwing on a stale ctx. */
function safeSetStatus(ctx: ExtensionContext, key: string, value: string | undefined): boolean {
  try {
    ctx.ui.setStatus(key, value);
    return true;
  } catch (err) {
    if (isStaleCtxError(err)) return false;
    throw err;
  }
}

// ---------- usage snapshot (structured windows for botsun-owner) ----------

/** Window providers by display name; the others publish nothing. */
const USAGE_PROVIDER_NAMES: Record<string, string> = {
  anthropic: "Claude",
  "github-copilot": "Copilot",
  "openai-codex": "Codex",
  xai: "Grok",
};
/** Numbers older than this read as stale on the phone (an idle session stops fetching). */
export const USAGE_STALE_MS = 15 * 60 * 1000;
/** Claude's overage alarm (after_provider_response): requests billed to extra usage. */
let claudeExtraUsage = false;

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

/** What usage-snapshot gets for one driver's display, or null when it has no windows. */
export function usageSnapshotFor(
  provider: string,
  display: UsageDisplay | undefined,
  opts: { fetchedAt: number; failed?: boolean; extraUsage?: boolean; nowMs?: number },
): ProviderUsageSnapshot | null {
  const name = USAGE_PROVIDER_NAMES[provider];
  if (!name || !display?.windows) return null;
  const nowMs = opts.nowMs ?? Date.now();
  const stale = opts.failed === true || !Number.isFinite(opts.fetchedAt) || nowMs - opts.fetchedAt > USAGE_STALE_MS;
  return {
    provider: name,
    windows: display.windows,
    ...(opts.extraUsage ? { extra_usage: true } : {}),
    ...(stale ? { stale: true } : {}),
  };
}

/** Publish a painted window chip's numbers; a driver without windows clears its own. */
function publishUsageFor(driver: Driver, display: UsageDisplay, fetchedAt: number): void {
  const state = stateFor(driver);
  const snap = usageSnapshotFor(driver.provider, display, {
    fetchedAt,
    failed: state.lastFailureMs > state.lastFetchMs,
    extraUsage: driver.provider === "anthropic" && claudeExtraUsage,
  });
  if (snap) publishUsage(snap);
  else clearUsageFor(driver);
}

/** Clear the snapshot when it is this driver's (another provider's stays). */
function clearUsageFor(driver: Driver): void {
  const name = USAGE_PROVIDER_NAMES[driver.provider];
  if (name && latestUsage()?.provider === name) publishUsage(null);
}

/** pi.events.emit that swallows stale-pi errors after session replacement. */
function safeEmit(pi: ExtensionAPI, event: string): void {
  try {
    pi.events.emit(event, undefined);
  } catch (err) {
    if (!isStaleCtxError(err)) throw err;
  }
}

async function fetchJson(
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
      // Include the body so API validation errors (e.g. Baseten's date-range
      // rules) explain themselves instead of a bare status code.
      const body = (await response.text().catch(() => "")).trim().slice(0, 200);
      throw new Error(
        `usage request failed (${response.status})${body ? `: ${body}` : ""}`,
      );
    }
    return await response.json();
  } finally {
    clearTimeout(timeout);
  }
}

async function providerApiKey(
  ctx: ExtensionContext,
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


function toNumber(value: number | string | null | undefined): number {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (typeof value === "string") {
    const parsed = Number.parseFloat(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function formatDollars(value: number): string {
  return `$${value.toFixed(2)}`;
}

function formatNumber(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

/** Compact local reset time: 3:45p, Sat 3:45p, Apr 1 3:45p. */
function formatResetClock(resetMs: number, nowMs = Date.now()): string {
  const reset = new Date(resetMs);
  const now = new Date(nowMs);
  const hours24 = reset.getHours();
  const minutes = String(reset.getMinutes()).padStart(2, "0");
  const time = `${hours24 % 12 || 12}:${minutes}${hours24 >= 12 ? "p" : "a"}`;

  if (
    reset.getFullYear() === now.getFullYear() &&
    reset.getMonth() === now.getMonth() &&
    reset.getDate() === now.getDate()
  ) {
    return time;
  }

  const startOfReset = new Date(reset.getFullYear(), reset.getMonth(), reset.getDate()).getTime();
  const startOfNow = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const daysAway = Math.round((startOfReset - startOfNow) / 86_400_000);
  if (daysAway > 0 && daysAway < 7) {
    const weekday = new Intl.DateTimeFormat(undefined, { weekday: "short" }).format(reset);
    return `${weekday} ${time}`;
  }

  const date = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(reset);
  return `${date} ${time}`;
}

function agentDirectory(): string {
  return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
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

function formatReset(window: UsageWindow, nowMs = Date.now()): string | undefined {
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

function formatCodexWindow(window: UsageWindow, nowMs = Date.now()): string | undefined {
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

async function fetchCodex(ctx: ExtensionContext): Promise<UsageDisplay> {
  const resolved = await ctx.modelRegistry.getProviderAuth("openai-codex");
  const accessToken = resolved?.auth.apiKey;
  if (!accessToken) throw new Error("OpenAI Codex authentication is unavailable");

  const accountId = accountIdFromJwt(accessToken);
  const usage = (await fetchJson(USAGE_URL_CODEX, {
    authorization: `Bearer ${accessToken}`,
    ...(accountId ? { "chatgpt-account-id": accountId } : {}),
    "user-agent": "pi-codex-window/1.0",
  })) as CodexUsageResponse;
  return codexDisplay(usage);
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
const CLAUDE_WINDOW_CACHE_TTL_MS = 110_000;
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

interface ClaudeUsageResponse {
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
async function fetchClaudeSubscription(ctx: ExtensionContext): Promise<UsageDisplay> {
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

function copilotUsageEndpoint(enterpriseUrl?: string, copilotBaseUrl?: string): string {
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

function parseResetDate(value?: string): Date | undefined {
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

async function fetchCopilot(ctx: ExtensionContext): Promise<UsageDisplay> {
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

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asNumber(value: unknown): number | undefined {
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

async function fetchGrok(ctx: ExtensionContext): Promise<UsageDisplay> {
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

async function fetchCerebras(ctx: ExtensionContext): Promise<UsageDisplay> {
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

async function fetchOllama(_ctx: ExtensionContext): Promise<UsageDisplay> {
  const candidates = await ollamaSessionCookies();
  if (candidates.length === 0) {
    throw new Error(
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
  throw new Error(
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
async function fetchOpencodeGoWithKey(ctx: ExtensionContext): Promise<UsageDisplay | undefined> {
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
    throw new Error(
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

async function fetchOpencodeGo(ctx: ExtensionContext): Promise<UsageDisplay> {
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

// ---------- baseten ----------

const USAGE_URL_BASETEN = "https://api.baseten.co/v1/billing/usage_summary";

interface UsageSection {
  subtotal?: number | string;
  credits_used?: number | string;
  total?: number | string;
}

interface BasetenUsageResponse {
  dedicated_usage?: UsageSection | null;
  training_usage?: UsageSection | null;
  model_apis_usage?: UsageSection & {
    breakdown?: Array<{
      model_name?: string;
      subtotal?: number | string;
      input_tokens?: number | string;
      output_tokens?: number | string;
    }>;
  };
}

/** Start of the current calendar month in UTC (Baseten budgets are monthly). */
function monthStartUtc(now = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

/** The UTC day after `date`. */
function dayAfterUtc(date: Date): Date {
  const next = new Date(date);
  next.setUTCDate(next.getUTCDate() + 1);
  return next;
}

/** YYYY-MM-DD in UTC. */
function isoDateUtc(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function positiveEnvNumber(name: string): number | undefined {
  const raw = process.env[name];
  if (!raw) return undefined;
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function budgetPart(total: number, envVar: string, fallback = 0): string {
  const budgetAmount = positiveEnvNumber(envVar) ?? fallback;
  return budgetAmount > 0
    ? ` / ${formatDollars(budgetAmount)} (${Math.round((total / budgetAmount) * 100)}%)`
    : "";
}

class MissingBillingCredential extends Error {}

async function billingCredential(name: string): Promise<string> {
  const value = await envOrSecret(name);
  if (!value) throw new MissingBillingCredential(`${name} is not set`);
  return value;
}

// Never surface response bodies, URLs or header validation errors in logs: a
// billing endpoint may echo an admin key or account identifier.
async function billingJson<T>(url: string, headers: Record<string, string>, timeoutMs = SLOW_BILLING_TIMEOUT_MS): Promise<T> {
  const response = await fetch(url, {
    headers: { accept: "application/json", ...headers },
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  }).catch((err) => {
    if (err?.name === "TimeoutError") throw new Error(`billing request timed out after ${timeoutMs / 1000}s`);
    throw new Error("billing request failed");
  });
  if (!response.ok) throw new Error(`billing request failed (${response.status})`);
  return response.json().catch(() => { throw new Error("invalid billing response"); });
}

async function fetchBaseten(ctx: ExtensionContext): Promise<UsageDisplay> {
  const apiKey = await billingCredential("BASETEN_API_KEY");

  // Dates are normalized to midnight UTC and end must be strictly after
  // start, so end_date is tomorrow (exclusive). A calendar month spans at
  // most 31 days, which is the API's max range.
  const now = new Date();
  const url =
    `${USAGE_URL_BASETEN}` +
    `?start_date=${isoDateUtc(monthStartUtc(now))}` +
    `&end_date=${isoDateUtc(dayAfterUtc(now))}`;

  const usage = await billingJson<BasetenUsageResponse>(url, {
    authorization: `Bearer ${apiKey}`,
    "user-agent": "pi-baseten-usage/1.0",
  }, BASETEN_TIMEOUT_MS);

  const sections: Array<[string, UsageSection | null | undefined]> = [
    ["Dedicated", usage.dedicated_usage],
    ["Model APIs", usage.model_apis_usage],
    ["Training", usage.training_usage],
  ];

  let grandTotal = 0;
  let grandCredits = 0;
  const lines: string[] = [];
  for (const [label, section] of sections) {
    if (!section) continue;
    const subtotal = toNumber(section.subtotal);
    const credits = toNumber(section.credits_used);
    const total = toNumber(section.total);
    if (subtotal === 0 && credits === 0 && total === 0) continue;
    grandTotal += total;
    grandCredits += credits;
    lines.push(`${label}: ${formatDollars(total)} (credits -${formatDollars(credits)})`);
  }

  const value = `${formatDollars(grandTotal)}${budgetPart(grandTotal, BUDGET_ENV_BASETEN)}`;

  const detail = [`MTD total: ${formatDollars(grandTotal)} (net of ${formatDollars(grandCredits)} credits)`];
  detail.push(...(lines.length > 0 ? lines : ["No usage this month."]));

  const breakdown = usage.model_apis_usage?.breakdown;
  if (breakdown && breakdown.length > 0) {
    const top = [...breakdown]
      .sort((left, right) => toNumber(right.subtotal) - toNumber(left.subtotal))
      .slice(0, 5);
    detail.push("Top models:");
    for (const entry of top) {
      detail.push(`  ${entry.model_name ?? "unknown"}: ${formatDollars(toNumber(entry.subtotal))}`);
    }
  }

  return { value, commandText: detail.join("\n") };
}

// ---------- organization and account billing ----------

interface CostPage<T> {
  data: { results: { amount: T }[] }[];
  has_more?: boolean;
  next_page?: string;
}

async function organizationCosts<T>(url: URL, headers: Record<string, string>, dollars: (amount: T) => number) {
  url.searchParams.set("bucket_width", "1d");
  url.searchParams.set("limit", "31");
  const seen = new Set<string>();
  let total = 0;
  for (;;) {
    const page = await billingJson<CostPage<T>>(url.href, headers);
    for (const bucket of page.data) {
      for (const result of bucket.results) total += dollars(result.amount);
    }
    if (!page.has_more) return total;
    const cursor = page.next_page;
    if (!cursor || seen.has(cursor)) throw new Error("invalid billing page cursor");
    seen.add(cursor);
    url.searchParams.set("page", cursor);
  }
}

function billingDisplay(total: number, budgetEnv: string, limit?: number): UsageDisplay {
  if (!Number.isFinite(total)) throw new Error("invalid billing total");
  const value = formatDollars(total) + budgetPart(total, budgetEnv, limit);
  return { value, commandText: `MTD (UTC month): ${value}\nDaily figures may lag by a UTC day or more.` };
}

async function fetchOpenAiApi(): Promise<UsageDisplay> {
  const headers = { authorization: `Bearer ${await billingCredential("OPENAI_ADMIN_KEY")}` };
  const base = "https://api.openai.com/v1/organization";
  const url = new URL(`${base}/costs`);
  url.searchParams.set("start_time", String(monthStartUtc().getTime() / 1000));
  const total = await organizationCosts<{ value: number }>(url, headers, amount => amount.value);
  const budget = "OPENAI_MONTHLY_BUDGET";
  // The limit is optional: a denied or unavailable endpoint must not hide spend.
  const limit = positiveEnvNumber(budget) ? undefined : await billingJson<{ threshold_amount: number }>(
    `${base}/spend_limit`, headers,
  ).catch(() => undefined);
  return billingDisplay(total, budget, toNumber(limit?.threshold_amount) / 100);
}

async function fetchAnthropicApi(): Promise<UsageDisplay> {
  const headers = { "x-api-key": await billingCredential("ANTHROPIC_ADMIN_KEY"), "anthropic-version": "2023-06-01" };
  const now = new Date();
  const url = new URL("https://api.anthropic.com/v1/organizations/cost_report");
  url.searchParams.set("starting_at", monthStartUtc(now).toISOString());
  url.searchParams.set("ending_at", `${isoDateUtc(dayAfterUtc(now))}T00:00:00Z`);
  const total = await organizationCosts<string>(url, headers, cents => Number(cents) / 100);
  return billingDisplay(total, "ANTHROPIC_API_MONTHLY_BUDGET");
}

interface FireworksSummary {
  lineItems?: { totalCost: { units?: string; nanos?: number } }[];
}

async function fetchFireworks(): Promise<UsageDisplay> {
  const headers = { authorization: `Bearer ${await billingCredential("FIREWORKS_API_KEY")}` };
  const account = await billingCredential("FIREWORKS_ACCOUNT_ID");
  const base = `https://api.fireworks.ai/v1/accounts/${encodeURIComponent(account)}`;
  const now = new Date();
  const url = new URL(`${base}/billing/summary`);
  url.searchParams.set("startTime", monthStartUtc(now).toISOString());
  url.searchParams.set("endTime", `${isoDateUtc(dayAfterUtc(now))}T00:00:00Z`);
  const summary = await billingJson<FireworksSummary>(url.href, headers);
  let total = 0;
  for (const { totalCost } of summary.lineItems ?? []) {
    total += Number(totalCost.units ?? 0) + (totalCost.nanos ?? 0) / 1e9;
  }
  const budget = "FIREWORKS_MONTHLY_BUDGET";
  const quota = positiveEnvNumber(budget) ? undefined : await billingJson<{ value: number }>(
    `${base}/quotas/monthly-spend-usd`, headers,
  ).catch(() => undefined);
  // Fireworks reports an effectively unlimited quota as 9,999,999 USD.
  const limit = toNumber(quota?.value);
  return billingDisplay(total, budget, limit >= 1_000_000 ? undefined : limit);
}

// ---------- openrouter ----------

const KEY_URL_OPENROUTER = "https://openrouter.ai/api/v1/key";

/**
 * GET /api/v1/key describes the API key the request authenticated with.
 * `usage_monthly` is spend over the current UTC month — the same MTD window
 * the Baseten chip uses. BYOK usage is billed separately (5%) and reported
 * alongside.
 */
interface OpenRouterKeyData {
  usage?: number;
  usage_daily?: number;
  usage_weekly?: number;
  usage_monthly?: number;
  byok_usage?: number;
  byok_usage_monthly?: number;
  limit?: number | null;
  limit_remaining?: number | null;
}

interface OpenRouterKeyResponse {
  data?: OpenRouterKeyData;
}

async function fetchOpenRouter(ctx: ExtensionContext): Promise<UsageDisplay> {
  const apiKey =
    (await providerApiKey(ctx, "openrouter")) ?? process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    throw new Error("no OpenRouter credential (pi auth or OPENROUTER_API_KEY)");
  }

  const { data } = (await fetchJson(KEY_URL_OPENROUTER, {
    authorization: `Bearer ${apiKey}`,
    "user-agent": "pi-openrouter-usage/1.0",
  })) as OpenRouterKeyResponse;
  if (!data) throw new Error("key response had no data");

  const mtd = toNumber(data.usage_monthly);
  const byokMtd = toNumber(data.byok_usage_monthly);

  const value = `${formatDollars(mtd)}${budgetPart(mtd, BUDGET_ENV_OPENROUTER)}`;

  const detail = [`MTD (UTC month): ${formatDollars(mtd)}`];
  if (byokMtd > 0) detail.push(`BYOK MTD: ${formatDollars(byokMtd)}`);
  detail.push(`Today: ${formatDollars(toNumber(data.usage_daily))}`);
  detail.push(`All-time on this key: ${formatDollars(toNumber(data.usage))}`);
  if (data.limit != null) {
    detail.push(
      `Key limit: ${formatDollars(toNumber(data.limit_remaining))} left of ${formatDollars(toNumber(data.limit))}`,
    );
  }

  return { value, commandText: detail.join("\n") };
}

// ---------- fireworks-nexus ----------

/**
 * Fireworks Nexus plan meter. The page's RSC payload (`GET /` with `RSC: 1`)
 * carries `planUsage` (session and monthly `usedPercent`, a percent, not a
 * fraction) beside the plan labels; nexusDisplay formats it. Auth is the
 * browser session: `$NEXUS_COOKIE` (a whole Cookie header), else Safari's
 * nexus.fireworks.ai cookies, else the secret command. A refreshed auth_v2_*
 * Set-Cookie is kept in this process's memory only; nothing is written to
 * disk, and cookie values never reach an error or the log.
 */
const NEXUS_URL = "https://nexus.fireworks.ai/";
const COOKIE_ENV_NEXUS = "NEXUS_COOKIE";
const NEXUS_DOMAIN = "nexus.fireworks.ai";
const NEXUS_COOKIE_NAMES = [
  "auth_v2_access_token",
  "auth_v2_refresh_token",
  "auth_v2_refresh_client",
  "auth_v2_id_token",
  "auth_v2_user_context",
  "auth_v2_just_logged_in",
  "nexus_returning",
  "__stripe_mid",
] as const;
const NEXUS_EXPIRED = "Nexus session expired: open nexus.fireworks.ai in Safari";
/** Scrape drivers poll in the background no more often than this. */
const SCRAPE_BACKGROUND_MIN_INTERVAL_MS = 15 * 60 * 1000;

/** Refreshed auth_v2_* cookies, this process only. `base` is the source value
 *  the refresh replaced: once the source changes (a new Safari login), the
 *  refresh is dropped. `value` undefined means the server cleared it. */
const nexusJar = new Map<string, { base: string | undefined; value: string | undefined }>();

/** Cookie-header text as an ordered name→value map. */
function parseCookieHeader(header: string): Map<string, string> {
  const cookies = new Map<string, string>();
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    if (name) cookies.set(name, part.slice(eq + 1).trim());
  }
  return cookies;
}

/** Env, then Safari, then the secret command: the first that has cookies. */
async function nexusSourceCookies(): Promise<Map<string, string> | undefined> {
  const fromEnv = process.env[COOKIE_ENV_NEXUS]?.trim();
  if (fromEnv) return parseCookieHeader(fromEnv);
  const fromSafari = await safariCookies(NEXUS_DOMAIN, NEXUS_COOKIE_NAMES, (value) =>
    /^[^\s;\x00-\x1f\x7f-\xff]{1,8192}$/.test(value),
  );
  if (fromSafari.size > 0) return fromSafari;
  const fromSecret = await readSecret(COOKIE_ENV_NEXUS);
  return fromSecret ? parseCookieHeader(fromSecret) : undefined;
}

/** The source cookies with this process's still-current refreshes applied. */
function nexusCookieHeader(source: Map<string, string>): string {
  const cookies = new Map(source);
  for (const [name, refresh] of nexusJar) {
    if (refresh.base !== source.get(name)) {
      nexusJar.delete(name);
      continue;
    }
    if (refresh.value === undefined) cookies.delete(name);
    else cookies.set(name, refresh.value);
  }
  return [...cookies].map(([name, value]) => `${name}=${value}`).join("; ");
}

/** Record auth_v2_* Set-Cookie headers in the in-memory jar. */
function applyNexusSetCookies(response: Response, source: Map<string, string>, nowMs = Date.now()): void {
  for (const line of response.headers.getSetCookie?.() ?? []) {
    const [pair = "", ...attributes] = line.split(";");
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    if (!name.startsWith("auth_v2_")) continue;
    const value = pair.slice(eq + 1).trim();
    let expired = value === "";
    for (const attribute of attributes) {
      const [key = "", raw = ""] = attribute.split("=").map((piece) => piece.trim());
      if (/^max-age$/i.test(key) && Number(raw) <= 0) expired = true;
      if (/^expires$/i.test(key) && Date.parse(raw) <= nowMs) expired = true;
    }
    if (!expired && !/^[^\s;\x00-\x1f\x7f-\xff]{1,8192}$/.test(value)) continue;
    nexusJar.set(name, { base: source.get(name), value: expired ? undefined : value });
  }
}

async function fetchNexus(_ctx: ExtensionContext): Promise<UsageDisplay> {
  const source = await nexusSourceCookies();
  // No cookie at all is "signed out": the background gate skips it silently.
  if (!source || source.size === 0) {
    throw new MissingBillingCredential(
      `no Nexus session cookie ($${COOKIE_ENV_NEXUS} env, readable Safari store, or ${secretSourceLabel()})`,
    );
  }
  const response = await fetch(NEXUS_URL, {
    headers: {
      cookie: nexusCookieHeader(source),
      RSC: "1",
      "user-agent": "pi-fireworks-nexus-window/1.0",
    },
    redirect: "manual",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  }).catch((err) => {
    // Never echo the request (its headers carry the session).
    if (err?.name === "TimeoutError") throw new Error(`Nexus request timed out after ${REQUEST_TIMEOUT_MS / 1000}s`);
    throw new Error("Nexus request failed");
  });
  applyNexusSetCookies(response, source);
  if ((response.status >= 300 && response.status < 400) || response.status === 401 || response.status === 403) {
    throw new Error(NEXUS_EXPIRED);
  }
  if (!response.ok) throw new Error(`Nexus request failed (${response.status})`);
  const text = await response.text();
  try {
    return nexusDisplay(text);
  } catch {
    throw new Error(NEXUS_EXPIRED);
  }
}

// ---------- drivers ----------

const DRIVERS: Driver[] = [
  {
    id: "codex-window",
    provider: "openai-codex",
    statusKey: "codex-window",
    command: {
      name: "codex-window",
      description: "Refresh the compact Codex usage window",
      scopeNote: "Codex usage is only shown for openai-codex models",
    },
    background: true,
    isActive: (ctx) => isProvider(ctx, "openai-codex"),
    fetch: fetchCodex,
  },
  {
    id: "claude-window",
    provider: "anthropic",
    statusKey: "claude-window",
    cacheTtlMs: CLAUDE_WINDOW_CACHE_TTL_MS,
    command: {
      name: "claude-window",
      description: "Refresh the compact Claude subscription usage window",
      scopeNote: "Claude usage is only shown for Anthropic subscription (OAuth) models",
    },
    // Subscription OAuth only: an Anthropic API key is pay-per-token.
    isActive: (ctx) =>
      ctx.model?.provider === "anthropic" && ctx.modelRegistry.isUsingOAuth(ctx.model),
    // Variant-keyed cache: sessions on Opus and Sonnet keep separate entries.
    cacheVariant: (ctx) => claudeModelFamily(ctx.model?.id),
    fetch: fetchClaudeSubscription,
  },
  {
    id: "copilot-window",
    provider: "github-copilot",
    statusKey: "copilot-window",
    command: {
      name: "copilot-window",
      description: "Refresh the compact GitHub Copilot premium quota window",
      scopeNote: "Copilot usage is only shown for github-copilot models",
    },
    background: true,
    isActive: (ctx) => isProvider(ctx, "github-copilot"),
    fetch: fetchCopilot,
  },
  {
    id: "grok-window",
    provider: "xai",
    statusKey: "grok-window",
    command: {
      name: "grok-window",
      description: "Refresh the compact SuperGrok usage window",
      scopeNote: "SuperGrok usage is only shown for xAI subscription models",
    },
    background: true,
    // SuperGrok OAuth only: paid API keys are a different product.
    isActive: (ctx) =>
      ctx.model?.provider === "xai" && ctx.modelRegistry.isUsingOAuth(ctx.model),
    fetch: fetchGrok,
  },
  {
    id: "cerebras-window",
    provider: "cerebras",
    statusKey: "cerebras-window",
    // The probe spends quota (one minimal completion), so cache it instead of
    // refetching on every settle like the free usage endpoints.
    cacheTtlMs: SCRAPE_CACHE_TTL_MS,
    command: {
      name: "cerebras-window",
      description: "Refresh the compact Cerebras daily rate-limit window",
      scopeNote: "Cerebras usage is only shown for cerebras models",
    },
    isActive: (ctx) => isProvider(ctx, "cerebras"),
    fetch: fetchCerebras,
  },
  {
    id: "ollama-usage",
    provider: "ollama",
    stashKey: STASH_KEY_OLLAMA,
    updateEvent: EVENT_OLLAMA,
    cacheTtlMs: SCRAPE_CACHE_TTL_MS,
    command: {
      name: "ollama-usage",
      description: "Show Ollama monthly included usage",
      scopeNote: "Ollama usage is only shown for ollama models",
    },
    isActive: (ctx) => isProvider(ctx, "ollama"),
    fetch: fetchOllama,
  },
  {
    id: "opencode-go-window",
    provider: "opencode-go",
    statusKey: "opencode-go-window",
    // A small JSON GET per poll; the scrape TTL keeps it polite.
    cacheTtlMs: SCRAPE_CACHE_TTL_MS,
    command: {
      name: "opencode-go-window",
      description: "Refresh the compact OpenCode Go subscription windows",
      scopeNote: "OpenCode Go usage is only shown for opencode-go models",
    },
    isActive: (ctx) => isProvider(ctx, "opencode-go"),
    fetch: fetchOpencodeGo,
  },
  {
    id: "fireworks-nexus-window",
    provider: "fireworks-nexus",
    statusKey: "fireworks-nexus-window",
    background: true,
    ownCredential: true,
    backgroundFloorMs: SCRAPE_BACKGROUND_MIN_INTERVAL_MS,
    // A full page render per poll: scrape-polite.
    cacheTtlMs: SCRAPE_CACHE_TTL_MS,
    command: {
      name: "fireworks-nexus-window",
      description: "Refresh the compact Fireworks Nexus plan windows",
      scopeNote: "Fireworks Nexus usage is only shown for fireworks-nexus models",
    },
    isActive: (ctx) => isProvider(ctx, "fireworks-nexus"),
    fetch: fetchNexus,
  },
  {
    id: "baseten-usage",
    provider: "baseten",
    background: true,
    billing: true,
    stashKey: STASH_KEY_BASETEN,
    updateEvent: EVENT_BASETEN,
    cacheTtlMs: HOURLY_CACHE_TTL_MS,
    timeoutMs: BASETEN_TIMEOUT_MS,
    command: {
      name: "baseten-usage",
      description: "Show Baseten month-to-date billing usage",
      scopeNote: "Baseten usage is only shown for baseten models",
    },
    isActive: (ctx) => isProvider(ctx, "baseten"),
    fetch: fetchBaseten,
  },
  {
    id: "openai-api-usage",
    provider: "openai-api",
    stashKey: "__piOpenAiApiUsage",
    updateEvent: "openai-api-usage:updated",
    background: true,
    billing: true,
    cacheTtlMs: HOURLY_CACHE_TTL_MS,
    timeoutMs: SLOW_BILLING_TIMEOUT_MS,
    command: {
      name: "openai-api-usage",
      description: "Show OpenAI organization month-to-date API costs",
      scopeNote: "OpenAI API costs are only shown for openai models",
    },
    isActive: ctx => isProvider(ctx, "openai"),
    fetch: fetchOpenAiApi,
  },
  {
    id: "anthropic-api-usage",
    provider: "anthropic-api",
    stashKey: "__piAnthropicApiUsage",
    updateEvent: "anthropic-api-usage:updated",
    background: true,
    billing: true,
    cacheTtlMs: HOURLY_CACHE_TTL_MS,
    timeoutMs: SLOW_BILLING_TIMEOUT_MS,
    command: {
      name: "anthropic-api-usage",
      description: "Show Anthropic organization month-to-date API costs",
      scopeNote: "Anthropic API costs are only shown for non-OAuth anthropic models",
    },
    isActive: ctx => ctx.model?.provider === "anthropic" && !ctx.modelRegistry.isUsingOAuth(ctx.model),
    fetch: fetchAnthropicApi,
  },
  {
    id: "fireworks-usage",
    provider: "fireworks",
    stashKey: "__piFireworksUsage",
    updateEvent: "fireworks-usage:updated",
    background: true,
    billing: true,
    cacheTtlMs: HOURLY_CACHE_TTL_MS,
    timeoutMs: SLOW_BILLING_TIMEOUT_MS,
    command: {
      name: "fireworks-usage",
      description: "Show Fireworks month-to-date rated account costs",
      scopeNote: "Fireworks costs are only shown for fireworks models",
    },
    isActive: ctx => isProvider(ctx, "fireworks"),
    fetch: fetchFireworks,
  },
  {
    id: "openrouter-usage",
    provider: "openrouter",
    stashKey: STASH_KEY_OPENROUTER,
    updateEvent: EVENT_OPENROUTER,
    cacheTtlMs: HOURLY_CACHE_TTL_MS,
    command: {
      name: "openrouter-usage",
      description: "Show OpenRouter month-to-date key usage",
      scopeNote: "OpenRouter usage is only shown for openrouter models",
    },
    isActive: (ctx) => isProvider(ctx, "openrouter"),
    fetch: fetchOpenRouter,
  },
];

function writeStash(driver: Driver, display: UsageDisplay): void {
  (globalThis as Record<string, unknown>)[driver.stashKey as string] = {
    value: display.value,
    ...(display.resetMs !== undefined ? { resetMs: display.resetMs } : {}),
    fetchedAt: Date.now(),
  };
}

async function refreshDriver(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  driver: Driver,
  options: { force?: boolean; allowInactive?: boolean; surfaceError?: boolean; cacheOnly?: boolean } = {},
): Promise<UsageDisplay | undefined> {
  const state = stateFor(driver);
  const generation = ++state.generation;

  const active = safeIsActive(driver, ctx);
  if (active === undefined) {
    if (options.surfaceError) throw new Error("session context is stale");
    return undefined;
  }
  // Polls clear an inactive chip. An explicit refresh must not: the footer
  // paints every status key, so lighting grok while on another model is wrong.
  if (!active && !options.allowInactive) {
    if (driver.statusKey && !safeSetStatus(ctx, driver.statusKey, undefined)) return undefined;
    clearUsageFor(driver);
    return undefined;
  }

  const ttl = driver.cacheTtlMs ?? 0;
  const now = Date.now();
  const cacheKey = cacheKeyFor(driver, ctx);
  const cached =
    state.last && ttl > 0 && now - state.lastFetchMs < ttl && state.lastCacheKey === cacheKey;

  // Idle poll tick, or our own copy is still fresh: adopt anything newer
  // another session wrote to the shared file (a cheap read; no TTL, since
  // nobody may be fetching), and never call the API. Without this, a settle
  // inside the memory TTL kept painting the older value.
  if ((options.cacheOnly || cached) && !options.force) {
    const entry = (await readSharedCache())[cacheKey];
    if (!entry || typeof entry.value !== "string" || !Number.isFinite(entry.fetchedAt) ||
        (state.last && entry.fetchedAt <= state.lastFetchMs)) {
      // Nothing newer: the same numbers, but an idle session's grow stale.
      if (state.last && state.lastCacheKey === cacheKey) publishUsageFor(driver, state.last, state.lastFetchMs);
      return state.last;
    }
    if (generation !== state.generation) return undefined;
    const stillActive = safeIsActive(driver, ctx);
    if (stillActive === undefined || !stillActive) return undefined;
    const display = displayFromEntry(entry);
    state.last = display;
    state.lastCacheKey = cacheKey;
    state.lastFetchMs = entry.fetchedAt;
    if (driver.stashKey) writeStash(driver, display);
    if (driver.statusKey && !safeSetStatus(ctx, driver.statusKey, display.value)) return undefined;
    publishUsageFor(driver, display, state.lastFetchMs);
    if (driver.updateEvent) safeEmit(pi, driver.updateEvent);
    return state.last;
  }

  // Shared file first: another of the N concurrent agents may have fetched
  // fresher data. Cheap read, no API cost, keeps inactive sessions current.
  if (!options.force) {
    const shared = await readSharedCache();
    const entry = shared[cacheKey];
    if (entry && typeof entry.value === "string" && Number.isFinite(entry.fetchedAt)) {
      const fileTtl = fileTtlFor(driver);
      if (now - entry.fetchedAt < fileTtl) {
        const alreadyHave =
          state.last?.value === entry.value && state.lastFetchMs === entry.fetchedAt;
        if (!alreadyHave) {
          if (generation !== state.generation) return undefined;
          const stillActive = safeIsActive(driver, ctx);
          if (stillActive === undefined) return undefined;
          if (!stillActive) return undefined;
          const display = displayFromEntry(entry);
          state.last = display;
          state.lastCacheKey = cacheKey;
          state.lastFetchMs = entry.fetchedAt;
          if (driver.stashKey) writeStash(driver, display);
          if (driver.statusKey && !safeSetStatus(ctx, driver.statusKey, display.value)) return undefined;
          publishUsageFor(driver, display, state.lastFetchMs);
          if (driver.updateEvent) safeEmit(pi, driver.updateEvent);
        }
        return state.last;
      }
    }
  }

  // Failure backoff: without a cached value the TTL above doesn't apply, so
  // every agent_settled would retry immediately and hold a 429'd token in
  // the hostile bucket. Quiet-period after the last failure instead.
  if (!options.force && state.lastFailureMs > state.lastFetchMs) {
    const cooldown = state.rateLimited ? RATE_LIMIT_COOLDOWN_MS : FAILURE_COOLDOWN_MS;
    if (Date.now() - state.lastFailureMs < cooldown) return state.last;
  }

  // Serialize API fetches across agents: only the lock winner hits the API
  // (and spends cerebras quota). Losers keep painting stale until the file lands.
  // Manual /command refreshes bypass the lock — the user explicitly asked.
  let locked = false;
  if (!options.force) {
    locked = await tryAcquireCacheLock();
    if (!locked) return state.last;
    // Lost the race while awaiting the lock: re-check the file once before fetching.
    const raced = await readSharedCache();
    const entry = raced[cacheKey];
    if (entry && typeof entry.value === "string" && Number.isFinite(entry.fetchedAt)) {
      if (Date.now() - entry.fetchedAt < fileTtlFor(driver)) {
        await releaseCacheLock();
        locked = false;
        if (generation !== state.generation) return undefined;
        const stillActive = safeIsActive(driver, ctx);
        if (stillActive === undefined || !stillActive) return undefined;
        const display = displayFromEntry(entry);
        state.last = display;
        state.lastCacheKey = cacheKey;
        state.lastFetchMs = entry.fetchedAt;
        if (driver.stashKey) writeStash(driver, display);
        if (driver.statusKey && !safeSetStatus(ctx, driver.statusKey, display.value)) return undefined;
        publishUsageFor(driver, display, state.lastFetchMs);
        if (driver.updateEvent) safeEmit(pi, driver.updateEvent);
        return state.last;
      }
    }
    if (generation !== state.generation) {
      await releaseCacheLock();
      return undefined;
    }
    {
      const stillActive = safeIsActive(driver, ctx);
      if (stillActive === undefined || !stillActive) {
        await releaseCacheLock();
        return undefined;
      }
    }
  }

  // Paint the stale value so a slow round trip doesn't blank the chip.
  if (active && driver.statusKey && state.last) {
    if (!safeSetStatus(ctx, driver.statusKey, state.last.value)) return undefined;
  }

  try {
    const display = await driver.fetch(ctx);
    if (generation !== state.generation) {
      if (locked) await releaseCacheLock();
      return undefined;
    }
    const stillActive = safeIsActive(driver, ctx);
    if (stillActive === undefined || (!stillActive && !options.allowInactive)) {
      if (locked) await releaseCacheLock();
      return undefined;
    }
    const fetchedAt = Date.now();
    state.last = display;
    state.lastCacheKey = cacheKey;
    state.lastFetchMs = fetchedAt;
    state.lastFailureMs = 0;
    state.rateLimited = false;
    if (driver.stashKey) writeStash(driver, display);
    // Inactive refresh updates the cache only. setStatus would show that
    // provider's window on whatever model is current.
    if (stillActive && driver.statusKey && !safeSetStatus(ctx, driver.statusKey, display.value)) {
      if (locked) await releaseCacheLock();
      return undefined;
    }
    if (stillActive) publishUsageFor(driver, display, fetchedAt);
    if (options.allowInactive) {
      await writeSharedEntry(cacheKey, display, fetchedAt);
      if (locked) await releaseCacheLock();
    } else {
      void writeSharedEntry(cacheKey, display, fetchedAt).finally(() => {
        if (locked) void releaseCacheLock();
      });
    }
    if (state.warned) {
      state.warned = false;
      void logLine(`[${driver.id}] usage fetch recovered`);
    }
    // The footer reads stashes during renders; poke it so a new cost-slot chip
    // paints immediately instead of waiting for the next render event.
    if (driver.updateEvent) safeEmit(pi, driver.updateEvent);
    return display;
  } catch (err) {
    if (locked) await releaseCacheLock();
    // Session went away mid-fetch (reload/switch): bail silently, no backoff.
    if (isStaleCtxError(err)) {
      if (options.surfaceError) throw new Error("session context is stale");
      return undefined;
    }
    state.lastFailureMs = Date.now();
    if (err instanceof MissingBillingCredential && !options.surfaceError) return undefined;
    state.rateLimited = err instanceof Error && isRateLimitError(err);
    if (driver.statusKey && !state.last && !options.allowInactive) {
      safeSetStatus(ctx, driver.statusKey, undefined);
      clearUsageFor(driver);
    }
    // Still painting the last value: the phone says it is stale.
    if (state.last && !options.allowInactive && safeIsActive(driver, ctx)) {
      publishUsageFor(driver, state.last, state.lastFetchMs);
    }
    // Log only the first failure of a streak (and the recovery) so a dead
    // token doesn't spam the console on every settle.
    if (!state.warned) {
      state.warned = true;
      void logLine(`[${driver.id}] usage fetch failed: ${err instanceof Error ? err.message : err}`);
    }
    if (options.surfaceError) throw err;
    return undefined;
  }
}

// ---------- background polls ----------
//
// A chip refreshes only while a session uses its provider, so a subscription
// nobody is on goes stale in the cache (pi-usage, botsun) and its OAuth token
// expires unrefreshed. backgroundPollMinutes polls such a provider anyway,
// through getProviderAuth so pi refreshes the token itself. One pi on the
// machine fetches per interval: the shared cache entry's age and a stamp of
// the last attempt (written under the cache lock, success or not) gate it.

/** `provider-usage` settings in boehsline.json. Minutes; 0 turns one off. */
export const PROVIDER_USAGE_DEFAULTS = {
  backgroundPollMinutes: { xai: 30, "openai-api": 60, "anthropic-api": 60, fireworks: 60, baseten: 60, "fireworks-nexus": 15 },
};
/** Floor for a configured interval: background polls must never spam an API. */
const BACKGROUND_MIN_INTERVAL_MS = 5 * 60 * 1000;
/** How often a pi checks whether a background poll is due (a file read). */
const BACKGROUND_TICK_MAX_MS = 5 * 60 * 1000;
/** First check after session start, off pi's startup path. */
const BACKGROUND_FIRST_TICK_MS = 15_000;
const BACKGROUND_STAMP_FILE = "usage-background.json";
/** Cap on how long one background poll waits on its fetch (auth refresh included); the fetch itself runs on. */
export const BACKGROUND_FETCH_TIMEOUT_MS = 45_000;
/** How often a background poll marks the cache lock fresh while its fetch runs (well inside the stale window). */
export const BACKGROUND_LOCK_TOUCH_MS = 15_000;
/**
 * The longest a background poll keeps the cache lock fresh for a fetch that never settles. Past it
 * the lock goes stale and another pi may take it, so this one no longer releases it.
 */
export const BACKGROUND_LOCK_HOLD_MAX_MS = 10 * 60 * 1000;
/**
 * Background-poll timers scheduled and not yet cleared by stopBackgroundPolls, across every
 * instance (a fired one-shot first tick still counts until then), for tests and shutdown checks.
 */
let scheduledBackgroundTimers = 0;
export function backgroundTimerCount(): number {
  return scheduledBackgroundTimers;
}

export interface BackgroundPoll {
  driver: Driver;
  intervalMs: number;
}

/** Background polls from the settings block: keys are provider names or aliases. */
export function backgroundPollPlan(settings: unknown): BackgroundPoll[] {
  const minutes = asRecord(asRecord(settings)?.backgroundPollMinutes) ?? {};
  const plan = new Map<string, BackgroundPoll>();
  for (const [name, value] of Object.entries(minutes)) {
    const driver = resolveUsageDriver(name);
    if (!driver?.background) continue;
    const n = asNumber(value);
    if (n === undefined) continue;
    // A user-supplied alias follows the canonical name in merged defaults.
    if (n <= 0) {
      plan.delete(driver.id);
      continue;
    }
    const floor = driver.backgroundFloorMs ?? (driver.billing ? 60 * 60_000 : BACKGROUND_MIN_INTERVAL_MS);
    plan.set(driver.id, { driver, intervalMs: Math.max(floor, n * 60_000) });
  }
  return [...plan.values()];
}

function backgroundStampPath(): string {
  return join(agentDirectory(), BACKGROUND_STAMP_FILE);
}

async function readBackgroundStamps(): Promise<Record<string, number>> {
  try {
    const parsed = asRecord(JSON.parse(await readFile(backgroundStampPath(), "utf8")));
    return (parsed ?? {}) as Record<string, number>;
  } catch {
    return {};
  }
}

async function writeBackgroundStamp(driverId: string, attemptedAt: number): Promise<void> {
  try {
    const stamps = await readBackgroundStamps();
    stamps[driverId] = attemptedAt;
    const tmp = `${backgroundStampPath()}.tmp.${process.pid}`;
    await writeFile(tmp, JSON.stringify(stamps));
    await rename(tmp, backgroundStampPath());
  } catch {
    // Best effort: without the stamp a failure retries next interval per pi.
  }
}

/** Due when neither a fetch (any session's) nor a background attempt happened within the interval. */
async function backgroundDue(driver: Driver, intervalMs: number): Promise<boolean> {
  const now = Date.now();
  const entry = (await readSharedCache())[driver.id];
  if (entry && Number.isFinite(entry.fetchedAt) && now - entry.fetchedAt < intervalMs) return false;
  const attempted = asNumber((await readBackgroundStamps())[driver.id]);
  return attempted === undefined || now - attempted >= intervalMs;
}

/** Signed in with pi's OAuth (not an API key, not signed out). Reads no secret. */
function oauthSignedIn(ctx: ExtensionContext, provider: string): boolean {
  try {
    type AnyModel = Parameters<ExtensionContext["modelRegistry"]["isUsingOAuth"]>[0];
    return ctx.modelRegistry.isUsingOAuth({ provider } as unknown as AnyModel) === true;
  } catch {
    return false;
  }
}

const backgroundWarned = new Set<string>();

export type BackgroundPollResult = "signed-out" | "fresh" | "locked" | "fetched" | "failed";

/**
 * One background poll if due. Quiet by design: no UI, failures go to the log
 * once per streak, and the attempt stamp holds every pi off until the next
 * interval, so a dead sign-in is tried once per interval machine-wide.
 */
export async function backgroundPollOnce(
  ctx: ExtensionContext,
  driver: Driver,
  intervalMs: number,
  fetchTimeoutMs = Math.max(BACKGROUND_FETCH_TIMEOUT_MS, (driver.timeoutMs ?? 0) + 15_000),
  lockTouchMs = BACKGROUND_LOCK_TOUCH_MS,
  lockHoldMaxMs = BACKGROUND_LOCK_HOLD_MAX_MS,
): Promise<BackgroundPollResult> {
  // Billing and cookie fetches resolve their credentials once, only when due and under the shared lock.
  if (!driver.background || (!driver.billing && !driver.ownCredential && !oauthSignedIn(ctx, driver.provider))) {
    return "signed-out";
  }
  if (!(await backgroundDue(driver, intervalMs))) return "fresh";
  if (!(await tryAcquireCacheLock())) return "locked";
  // Its path now: the fetch may outlive this call, and the agent dir is read from the environment.
  const lock = cacheLockPath();
  // Set once the fetch is under way: the lock is released when it settles, not when we stop waiting.
  let fetching: Promise<void> | undefined;
  let held = true;
  let timedOut = false;
  try {
    // Another pi may have fetched while we took the lock.
    if (!(await backgroundDue(driver, intervalMs))) return "fresh";
    await writeBackgroundStamp(driver.id, Date.now());
    // We stop waiting after fetchTimeoutMs, but the fetch (and the OAuth refresh in it) can't be
    // cancelled: the lock stays ours, kept fresh, until it settles, so no other pi refreshes the
    // same sign-in alongside it (a provider that rotates refresh tokens would sign the user out).
    const work = driver.fetch(ctx);
    const startedAt = Date.now();
    const touch = setInterval(() => {
      if (Date.now() - startedAt >= lockHoldMaxMs) {
        // Hung past the cap: let the lock go stale for another pi; it's no longer ours to release.
        held = false;
        clearInterval(touch);
        return;
      }
      void touchCacheLock(lock);
    }, lockTouchMs);
    touch.unref?.();
    fetching = work.then(() => {}, () => {}).finally(() => clearInterval(touch));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(new Error(`timed out after ${Math.round(fetchTimeoutMs / 1000)}s`));
      }, fetchTimeoutMs);
    });
    let display: UsageDisplay;
    try {
      display = await Promise.race([work, timeout]);
    } finally {
      clearTimeout(timer);
    }
    await writeSharedEntry(driver.id, display, Date.now());
    if (backgroundWarned.delete(driver.id)) await logLine(`[${driver.id}] background poll recovered`);
    return "fetched";
  } catch (err) {
    if (err instanceof MissingBillingCredential) return "signed-out";
    if (!isStaleCtxError(err) && !backgroundWarned.has(driver.id)) {
      backgroundWarned.add(driver.id);
      await logLine(`[${driver.id}] background poll failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    return "failed";
  } finally {
    if (!fetching) await releaseCacheLock(lock);
    else {
      // Released once the fetch settles (now, unless we stopped waiting on it), unless it hung past the hold cap.
      const release = fetching.then(() => (held ? releaseCacheLock(lock) : undefined));
      if (timedOut) void release;
      else await release;
    }
  }
}

export interface UsageCacheRow {
  id: string;
  provider: string;
  status: "fresh" | "stale" | "missing";
  ageMs?: number;
  value?: string;
  commandText?: string;
  resetMs?: number;
  resetDate?: string;
  fetchedAt?: number;
}

/** A shared-cache entry as a display (what an adopting session paints and publishes). */
function displayFromEntry(entry: CachedEntry): UsageDisplay {
  return {
    value: entry.value,
    ...(entry.commandText !== undefined ? { commandText: entry.commandText } : {}),
    ...(entry.resetMs !== undefined ? { resetMs: entry.resetMs } : {}),
    ...(entry.resetDate !== undefined ? { resetDate: entry.resetDate } : {}),
    ...(Array.isArray(entry.windows) ? { windows: entry.windows } : {}),
  };
}

function cachedEntry(raw: unknown): CachedEntry | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const entry = raw as Partial<CachedEntry>;
  if (typeof entry.value !== "string" || entry.value.length === 0) return undefined;
  if (typeof entry.fetchedAt !== "number" || !Number.isFinite(entry.fetchedAt)) return undefined;
  return {
    value: entry.value,
    ...(typeof entry.commandText === "string" ? { commandText: entry.commandText } : {}),
    ...(typeof entry.resetMs === "number" && Number.isFinite(entry.resetMs) ? { resetMs: entry.resetMs } : {}),
    ...(typeof entry.resetDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(entry.resetDate) && parseResetDate(entry.resetDate)
      ? { resetDate: entry.resetDate } : {}),
    fetchedAt: entry.fetchedAt,
  };
}

/** A driver's cache entry: its plain key, or — when the chip varies by model —
 *  the freshest of its variant keys (claude-window:opus, claude-window:sonnet;
 *  the plain key is what older sessions and other tools wrote). */
function cachedEntryFor(cache: Record<string, unknown>, driver: Driver): CachedEntry | undefined {
  const base = cachedEntry(cache[driver.id]);
  if (!driver.cacheVariant) return base;
  let best = base;
  for (const key of Object.keys(cache)) {
    if (!key.startsWith(`${driver.id}:`)) continue;
    const entry = cachedEntry(cache[key]);
    if (entry && (!best || entry.fetchedAt > best.fetchedAt)) best = entry;
  }
  return best;
}

/** One row per driver. Missing means no usable cache entry, not zero usage. */
export function summarizeUsageCache(
  cache: Record<string, unknown>,
  nowMs: number,
): UsageCacheRow[] {
  return DRIVERS.map((driver) => {
    const entry = cachedEntryFor(cache, driver);
    if (!entry) return { id: driver.id, provider: driver.provider, status: "missing" };
    const ageMs = nowMs - entry.fetchedAt;
    const fresh = ageMs >= 0 && ageMs < fileTtlFor(driver);
    return {
      id: driver.id,
      provider: driver.provider,
      status: fresh ? "fresh" : "stale",
      ...(ageMs >= 0 ? { ageMs } : {}),
      value: entry.value,
      ...(entry.commandText !== undefined ? { commandText: entry.commandText } : {}),
      ...(entry.resetMs !== undefined ? { resetMs: entry.resetMs } : {}),
      ...(entry.resetDate !== undefined ? { resetDate: entry.resetDate } : {}),
      fetchedAt: entry.fetchedAt,
    };
  });
}

export function formatUsageAge(ageMs: number): string {
  const seconds = Math.max(0, Math.floor(ageMs / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

/** Model-facing text. `commandText` is the slash-command body; otherwise `value`. */
export function formatUsageCacheReport(rows: UsageCacheRow[]): string {
  return rows.map((row) => {
    const age = row.ageMs === undefined ? "" : ` ${formatUsageAge(row.ageMs)}`;
    const head = `${row.provider} ${row.status}${age}`;
    const body = row.commandText ?? row.value;
    // Window chips omit the reset until exhausted. Preserve Copilot's
    // date-only precision; only timestamp-bearing responses get a UTC time.
    const showReset = row.id === "grok-window" || row.id === "copilot-window";
    const reset = showReset && row.resetMs !== undefined ? new Date(row.resetMs) : undefined;
    const resetText = row.id === "copilot-window" && row.resetDate
      ? `\nResets: ${row.resetDate} (date only)`
      : reset && Number.isFinite(reset.getTime())
        ? `\nResets: ${reset.toISOString()}`
        : "";
    return body ? `${head}\n${body}${resetText}` : head;
  }).join("\n");
}

/** Friendly names the model will pass. Kept here, not in the tool description. */
const USAGE_PROVIDER_ALIASES: Record<string, string> = {
  openai: "openai-codex",
  codex: "openai-codex",
  claude: "anthropic",
  "claude-api": "anthropic-api",
  copilot: "github-copilot",
  grok: "xai",
  supergrok: "xai",
  opencode: "opencode-go",
  nexus: "fireworks-nexus",
};

export function resolveUsageDriver(name: string): Driver | undefined {
  const key = name.trim().toLowerCase();
  if (!key) return undefined;
  const provider = USAGE_PROVIDER_ALIASES[key] ?? key;
  return DRIVERS.find((driver) => driver.id === key || driver.provider === key || driver.provider === provider);
}

function usageToolResult(text: string, rows: UsageCacheRow[]) {
  return {
    content: [{ type: "text" as const, text }],
    details: { rows },
  };
}

export default function providerUsage(pi: ExtensionAPI): void {
  let latestCtx: ExtensionContext | undefined;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let backgroundTimers: ReturnType<typeof setTimeout>[] = [];
  // Turn activity for the idle gate (pollFetches): set at agent_start,
  // cleared at agent_settled, which also stamps the last turn.
  let running = false;
  let lastTurnMs: number | undefined;

  function refreshAll(ctx: ExtensionContext): void {
    latestCtx = ctx;
    for (const driver of DRIVERS) {
      void refreshDriver(pi, ctx, driver).catch(dropBackgroundError(driver.id));
    }
  }

  function startPoll(): void {
    if (pollTimer) return;
    // Mid-run + inactive-session refresh: agent_settled never fires during an
    // 11-minute run, and idle sessions would otherwise never re-read the file.
    // TTLs + the file lock gate actual API fetches, so this is a cheap file
    // poll for 11 of the 12 agents. The ctx is captured per-tick and goes
    // stale after reload/switch — refreshDriver bails on stale, and shutdown
    // clears the timer so the old instance stops entirely.
    pollTimer = setInterval(() => {
      const ctx = latestCtx;
      if (!ctx) return;
      const cacheOnly = !pollFetches(running, lastTurnMs, Date.now());
      for (const driver of DRIVERS) {
        void refreshDriver(pi, ctx, driver, { cacheOnly }).catch(dropBackgroundError(driver.id));
      }
    }, POLL_INTERVAL_MS);
    pollTimer.unref?.();
  }

  function stopPoll(): void {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = undefined;
    stopBackgroundPolls();
    latestCtx = undefined;
  }

  // Background polls for providers no session may be using (backgroundPollMinutes).
  // Long-lived modes only: a -p or json run exits before a tick matters.
  function startBackgroundPolls(ctx: ExtensionContext): void {
    stopBackgroundPolls();
    let plan: BackgroundPoll[];
    try {
      if (ctx.mode === "print" || ctx.mode === "json") return;
      plan = backgroundPollPlan(settingsFor("provider-usage", PROVIDER_USAGE_DEFAULTS));
    } catch {
      return;
    }
    if (!plan.length) return;
    // Run sequentially: all drivers compete for the same machine-wide lock.
    const tick = async () => {
      for (const { driver, intervalMs } of plan) {
        if (!latestCtx || !backgroundTimers.includes(first)) return;
        await backgroundPollOnce(latestCtx, driver, intervalMs).catch(dropBackgroundError(driver.id));
      }
    };
    const first = setTimeout(tick, BACKGROUND_FIRST_TICK_MS);
    const every = setInterval(tick, BACKGROUND_TICK_MAX_MS);
    first.unref?.();
    every.unref?.();
    backgroundTimers.push(first, every);
    scheduledBackgroundTimers += 2;
  }

  function stopBackgroundPolls(): void {
    for (const timer of backgroundTimers) clearTimeout(timer);
    scheduledBackgroundTimers -= backgroundTimers.length;
    backgroundTimers = [];
  }

  pi.on("session_start", (_event, ctx) => {
    startPoll();
    refreshAll(ctx);
    startBackgroundPolls(ctx);
  });

  pi.on("model_select", (_event, ctx) => {
    refreshAll(ctx);
  });

  // /footer changed the OOO days: recompute the allowance now, unsaved edits included.
  pi.events.on(FOOTER_COPILOT_OOO_EVENT, (payload: unknown) => {
    const ooo = payload as Partial<CopilotOoo> | undefined;
    copilotOooOverride = {
      days: typeof ooo?.days === "number" && Number.isFinite(ooo.days) ? ooo.days : 0,
      ...(typeof ooo?.setAt === "string" ? { setAt: ooo.setAt } : {}),
    };
    const ctx = latestCtx;
    const driver = DRIVERS.find((candidate) => candidate.id === "copilot-window");
    if (!ctx || !driver) return;
    void refreshDriver(pi, ctx, driver, { force: true }).catch(dropBackgroundError(driver.id));
  });

  pi.on("agent_start", (_event, ctx) => {
    // Back from idle: the chips may be one stale shared-file value, so
    // refresh now rather than at the next poll tick or the settle.
    const wasIdle = !pollFetches(running, lastTurnMs, Date.now());
    running = true;
    if (wasIdle) refreshAll(ctx);
  });

  pi.on("agent_settled", (_event, ctx) => {
    running = false;
    lastTurnMs = Date.now();
    // Fire-and-forget, unlike the original extensions: a slow billing API
    // (Baseten has 9s stretches) must never hold the settle open. Stale chips
    // keep painting, and stash writes ping the footer via update events.
    refreshAll(ctx);
  });

  let claudeAlarm: string | undefined;
  pi.on("after_provider_response", (event, ctx) => {
    if (!ctx.hasUI || ctx.model?.provider !== "anthropic" || !ctx.modelRegistry.isUsingOAuth(ctx.model)) return;
    const alarm = claudeBillingAlarm(event.status, event.headers);
    if (alarm === claudeAlarm) return;
    if (alarm) {
      ctx.ui.notify(
        alarm.includes("extra usage")
          ? "Claude request was billed to EXTRA USAGE, not your subscription — the connector's payload normalization may be broken."
          : "Claude request failed (HTTP 400). If this repeats, subscription billing may be broken.",
        alarm.includes("extra usage") ? "warning" : "error",
      );
    }
    claudeAlarm = alarm;
    claudeExtraUsage = alarm?.includes("extra usage") === true;
    const claudeDriver = DRIVERS.find((candidate) => candidate.id === "claude-window");
    const claudeLast = claudeDriver ? stateFor(claudeDriver).last : undefined;
    if (claudeDriver && claudeLast) publishUsageFor(claudeDriver, claudeLast, stateFor(claudeDriver).lastFetchMs);
    safeSetStatus(ctx, CLAUDE_BILLING_STATUS, alarm ? `\x1b[31m${alarm}\x1b[39m` : undefined);
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    // Old instance must stop: its timer's captured ctx is stale after
    // replacement/reload, and the new instance starts its own timer.
    stopPoll();
    running = false;
    lastTurnMs = undefined;
    if (claudeAlarm && ctx.hasUI) safeSetStatus(ctx, CLAUDE_BILLING_STATUS, undefined);
    claudeAlarm = undefined;
    claudeExtraUsage = false;
    for (const driver of DRIVERS) {
      const state = stateFor(driver);
      state.generation += 1;
      try {
        if (driver.statusKey && ctx.hasUI) {
          ctx.ui.setStatus(driver.statusKey, undefined);
        }
        clearUsageFor(driver);
      } catch (err) {
        if (!isStaleCtxError(err)) throw err;
      }
    }
  });

  for (const driver of DRIVERS) {
    pi.registerCommand(driver.command.name, {
      description: driver.command.description,
      handler: async (_args, ctx) => {
        if (!driver.isActive(ctx)) {
          ctx.ui.notify(driver.command.scopeNote, "info");
          return;
        }

        const display = await refreshDriver(pi, ctx, driver, { force: true });
        const text = display ? (display.commandText ?? display.value) : null;
        ctx.ui.notify(text ?? "Usage is unavailable", text ? "info" : "error");
      },
    });
  }

  // No promptSnippet or promptGuidelines: those duplicate this schema in the
  // system prompt. Aliases live in resolveUsageDriver, not in the description.
  activateToolSearch(pi); // provider_usage is deferred
  pi.registerTool({
    name: "provider_usage",
    label: "Provider usage",
    // Deferred: rarely needed, so it waits behind tool_search instead of costing
    // context in every session. The footer chips don't use it.
    exposure: "deferred",
    description:
      "Read cached provider usage; optionally refresh one named provider.",
    parameters: Type.Object({
      provider: Type.Optional(Type.String({ description: "Provider name or id" })),
      refresh: Type.Optional(Type.Boolean({ description: "Refetch named provider" })),
    }),
    executionMode: "sequential",
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const requested = params.provider?.trim();
      if (params.refresh && !requested) {
        return usageToolResult("Error: refresh needs a provider.", []);
      }
      const driver = requested ? resolveUsageDriver(requested) : undefined;
      if (requested && !driver) {
        return usageToolResult(`Error: unknown provider "${requested}".`, []);
      }
      if (params.refresh && driver) {
        try {
          const display = await refreshDriver(pi, ctx, driver, {
            force: true,
            allowInactive: true,
            surfaceError: true,
          });
          if (!display) return usageToolResult(`Error: ${driver.provider} refresh returned nothing.`, []);
          const row: UsageCacheRow = {
            id: driver.id,
            provider: driver.provider,
            status: "fresh",
            ageMs: 0,
            value: display.value,
            ...(display.commandText !== undefined ? { commandText: display.commandText } : {}),
            ...(display.resetMs !== undefined ? { resetMs: display.resetMs } : {}),
            ...(display.resetDate !== undefined ? { resetDate: display.resetDate } : {}),
            fetchedAt: Date.now(),
          };
          return usageToolResult(formatUsageCacheReport([row]), [row]);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return usageToolResult(`Error: ${driver.provider} refresh failed: ${message}`, []);
        }
      }
      const rows = summarizeUsageCache(await readSharedCache(), Date.now());
      const shown = driver ? rows.filter((row) => row.id === driver.id) : rows;
      return usageToolResult(formatUsageCacheReport(shown), shown);
    },
  });
}
