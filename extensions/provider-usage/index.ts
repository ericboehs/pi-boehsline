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
import { appendFile, readFile } from "node:fs/promises";
import { announcementsEnabled } from "./codex-reset.ts";
import { begin, heldBack } from "./headless.ts";
import { join } from "node:path";
import { settingsFor } from "../../lib/config.ts";
import { activateToolSearch } from "../../lib/tool-search.ts";
import { latestUsage, publishUsage, type ProviderUsageSnapshot, type UsageWindowSnapshot } from "../../lib/usage-snapshot.ts";
import type { SavedResets } from "../../lib/saved-resets.ts";
import { publishScheduledReset, type ScheduledReset } from "../../lib/scheduled-reset.ts";
import { acquire, waitForLease } from "../../lib/usage-lease.ts";
import {
  SLOW_BILLING_TIMEOUT_MS, BASETEN_TIMEOUT_MS, HOURLY_CACHE_TTL_MS,
  MissingBillingCredential, fetchBaseten, fetchOpenAiApi, fetchAnthropicApi, fetchFireworks, fetchOpenRouter,
} from "./billing.ts";
import {
  type UsageDisplay, type CopilotQuotaMeta, type CopilotOoo,
  isRateLimitError, usageDetail, providerApiKey, agentDirectory, parseResetDate, asRecord, asNumber,
  CLAUDE_WINDOW_CACHE_TTL_MS, SCRAPE_BACKGROUND_MIN_INTERVAL_MS, claudeModelFamily, CLAUDE_BILLING_STATUS,
  claudeBillingAlarm, FOOTER_COPILOT_OOO_EVENT, setCopilotOooOverride,
  cacheDisplays, codexScope, matchesCodex, fetchCodex, fetchClaudeSubscription, fetchCopilot, fetchGrok, fetchCerebras, fetchOllama, fetchOpencodeGo, fetchNexus,
} from "./drivers.ts";

// The parsers and formatters moved to drivers.ts; tests and footer still import them from here.
export * from "./drivers.ts";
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

interface CachedEntry {
  value: string;
  commandText?: string;
  resetMs?: number;
  resetDate?: string;
  /** The numbers behind `value`, so tools (botsun's budget) needn't parse it. */
  quota?: CopilotQuotaMeta;
  /** The windows behind `value`, as data (usage-snapshot: botsun's phone line and pushes). */
  windows?: UsageWindowSnapshot[];
  /** Codex: an announced extra reset, for display only (`resetMs` and `windows` stay the true ones). */
  scheduledReset?: ScheduledReset;
  /** Codex: resets saved on the account (count, soonest expiry). */
  savedResets?: SavedResets;
  fetchedAt: number;
}

function cacheFilePath(): string {
  return join(agentDirectory(), SHARED_CACHE_FILE);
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

const STASH_KEY_BASETEN = "__piBasetenUsage";
const STASH_KEY_OPENROUTER = "__piOpenRouterUsage";
const STASH_KEY_OLLAMA = "__piOllamaUsage";
const EVENT_BASETEN = "baseten-usage:updated";
const EVENT_OPENROUTER = "openrouter-usage:updated";
const EVENT_OLLAMA = "ollama-usage:updated";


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
  /** Resolves its own credential (a cookie or key); throws MissingBillingCredential when there is none. */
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
  codexScope?: string;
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
/** Records how a fetch ended. The lease can be gone by then (a fetch, or a sleeping Mac, past the hold cap):
 *  the fetch's own error is still the one to report. */
function markFailed(mark: ReturnType<typeof begin> | undefined, err: unknown): void {
  try {
    mark?.(err instanceof MissingBillingCredential ? 'skipped' : 'failed', err instanceof Error && isRateLimitError(err));
  } catch {}
}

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
    ...(provider === 'openai-codex' && display.scheduledReset && announcementsEnabled() ? { scheduledReset: display.scheduledReset } : {}),
    ...(provider === 'openai-codex' && display.savedResets ? { savedResets: display.savedResets } : {}),
    ...(opts.extraUsage ? { extra_usage: true } : {}),
    ...(stale ? { stale: true } : {}),
  };
}

/** Publish a painted window chip's numbers; a driver without windows clears its own. */
function publishUsageFor(driver: Driver, display: UsageDisplay, fetchedAt: number): void {
  if (driver.id === "codex-window") publishScheduledReset(display.scheduledReset && announcementsEnabled() ? display : undefined);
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
  if (driver.id === "codex-window") publishScheduledReset(undefined);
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
    // Up to three API calls per poll: polled as politely as a scrape.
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
    fetch: async ctx => fetchOpenRouter((await providerApiKey(ctx, "openrouter")) ?? process.env.OPENROUTER_API_KEY),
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
  let generation = driver.fetch === fetchCodex ? state.generation : ++state.generation;

  const active = safeIsActive(driver, ctx);
  if (active === undefined) {
    if (options.surfaceError) throw new Error("session context is stale");
    return undefined;
  }
  // Polls clear an inactive chip. An explicit refresh must not: the footer
  // paints every status key, so lighting grok while on another model is wrong.
  if (!active && !options.allowInactive) {
    if (driver.fetch === fetchCodex) state.generation++;
    if (driver.statusKey && !safeSetStatus(ctx, driver.statusKey, undefined)) return undefined;
    clearUsageFor(driver);
    return undefined;
  }

  const ttl = driver.cacheTtlMs ?? 0;
  const now = Date.now();
  const cacheKey = cacheKeyFor(driver, ctx);
  const codex = driver.fetch === fetchCodex;
  const scope = codex ? await codexScope(ctx).catch(() => undefined) : undefined;
  if (generation !== state.generation) return undefined;
  if (codex && (!scope || state.codexScope !== scope)) {
    if (state.codexScope !== scope) generation = ++state.generation;
    state.codexScope = scope;
    if (state.last) {
      state.last = undefined;
      state.lastFetchMs = 0;
      if (driver.statusKey) safeSetStatus(ctx, driver.statusKey, undefined);
      clearUsageFor(driver);
    }
  }
  const sharedEntry = async () => {
    const entry = (await readSharedCache())[cacheKey];
    return codex && entry && !matchesCodex(scope, entry) ? undefined : entry;
  };
  const cached =
    state.last && ttl > 0 && now - state.lastFetchMs < ttl && state.lastCacheKey === cacheKey;

  // Idle poll tick, or our own copy is still fresh: adopt anything newer
  // another session wrote to the shared file (a cheap read; no TTL, since
  // nobody may be fetching), and never call the API. Without this, a settle
  // inside the memory TTL kept painting the older value.
  if ((options.cacheOnly || cached) && !options.force) {
    const entry = await sharedEntry();
    if (generation !== state.generation) return undefined;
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
    const entry = await sharedEntry();
    if (entry && typeof entry.value === "string" && Number.isFinite(entry.fetchedAt)) {
      const fileTtl = fileTtlFor(driver);
      if (now - entry.fetchedAt < fileTtl) {
        if (state.lastCacheKey === cacheKey && entry.fetchedAt < state.lastFetchMs) return state.last;
        const alreadyHave = !codex && state.last?.value === entry.value && state.lastFetchMs === entry.fetchedAt;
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
  const file = cacheFilePath();
  const lease = options.force ? await waitForLease(file) : acquire(file);
  if (!lease) return state.last;
  let mark: ReturnType<typeof begin> | undefined;
  try {
    // Lost the race while awaiting the lock: re-check the file once before fetching.
    const entry = await sharedEntry();
    if (entry && typeof entry.value === "string" && Number.isFinite(entry.fetchedAt)) {
      if (options.force ? entry.fetchedAt >= now : Date.now() - entry.fetchedAt < fileTtlFor(driver)) {
        if (state.lastCacheKey === cacheKey && entry.fetchedAt < state.lastFetchMs) return state.last;
        if (options.allowInactive) return displayFromEntry(entry);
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
    if (generation !== state.generation) return undefined;
    const ready = safeIsActive(driver, ctx);
    if (ready === undefined || (!ready && !options.allowInactive)) return undefined;
    if (heldBack(file, driver.id, now, !!options.force)) return state.last;
    if (active && driver.statusKey && state.last && !safeSetStatus(ctx, driver.statusKey, state.last.value)) return undefined;
    mark = begin(lease, file, driver.id);
    if (driver.fetch === fetchCodex) generation = ++state.generation;
    const display = driver.fetch === fetchCodex ? await fetchCodex(ctx, lease.afterRelease) : await driver.fetch(ctx);
    if (generation !== state.generation) return undefined;
    const stillActive = safeIsActive(driver, ctx);
    if (stillActive === undefined || (!stillActive && !options.allowInactive)) return undefined;
    const fetchedAt = Date.now();
    cacheDisplays(lease, { [cacheKey]: display }, fetchedAt);
    mark('updated');
    state.last = display;
    state.lastCacheKey = cacheKey;
    state.lastFetchMs = fetchedAt;
    state.lastFailureMs = 0;
    state.rateLimited = false;
    if (driver.stashKey) writeStash(driver, display);
    // Inactive refresh updates the cache only. setStatus would show that
    // provider's window on whatever model is current.
    if (stillActive && driver.statusKey && !safeSetStatus(ctx, driver.statusKey, display.value)) {
      return undefined;
    }
    if (stillActive) publishUsageFor(driver, display, fetchedAt);
    if (state.warned) {
      state.warned = false;
      void logLine(`[${driver.id}] usage fetch recovered`);
    }
    // The footer reads stashes during renders; poke it so a new cost-slot chip
    // paints immediately instead of waiting for the next render event.
    if (driver.updateEvent) safeEmit(pi, driver.updateEvent);
    return display;
  } catch (err) {
    markFailed(mark, err);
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
  } finally {
    lease.release();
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
  /** Pace the Codex week against an extra reset announced on codex-resets.com. False asks nothing. */
  codexAnnouncedResets: true,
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
  const file = cacheFilePath();
  const lease = acquire(file, lockTouchMs, lockHoldMaxMs);
  if (!lease) return "locked";
  let mark: ReturnType<typeof begin> | undefined;
  // Set once the fetch is under way: the lock is released when it settles, not when we stop waiting.
  let fetching: Promise<void> | undefined;
  let timedOut = false;
  try {
    // Another pi may have fetched while we took the lock.
    if (!(await backgroundDue(driver, intervalMs))) return "fresh";
    if (heldBack(file, driver.id, Date.now(), false)) return "fresh";
    lease.merge({ [driver.id]: Date.now() }, backgroundStampPath());
    mark = begin(lease, file, driver.id);
    // The usage lease serializes usage requests, not pi's sign-in refreshes.
    const work = driver.fetch === fetchCodex ? fetchCodex(ctx, lease.afterRelease) : driver.fetch(ctx);
    fetching = work.then(() => {}, () => {});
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
    cacheDisplays(lease, { [driver.id]: display }, Date.now());
    mark('updated');
    if (backgroundWarned.delete(driver.id)) await logLine(`[${driver.id}] background poll recovered`);
    return "fetched";
  } catch (err) {
    markFailed(mark, err);
    if (err instanceof MissingBillingCredential) return "signed-out";
    if (!isStaleCtxError(err) && !backgroundWarned.has(driver.id)) {
      backgroundWarned.add(driver.id);
      await logLine(`[${driver.id}] background poll failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    return "failed";
  } finally {
    if (timedOut && fetching) void fetching.then(lease.release).catch(() => {});
    else lease.release();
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
    ...(entry.scheduledReset && announcementsEnabled() ? { scheduledReset: entry.scheduledReset } : {}),
    ...(entry.savedResets ? { savedResets: entry.savedResets } : {}),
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
    ...(Array.isArray(entry.windows) ? { windows: entry.windows } : {}),
    ...(entry.scheduledReset ? { scheduledReset: entry.scheduledReset } : {}),
    ...(entry.savedResets ? { savedResets: entry.savedResets } : {}),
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
    const detail = driver.id === "codex-window" ? usageDetail(entry, nowMs) : entry.commandText ?? entry.value;
    const fresh = ageMs >= 0 && ageMs < fileTtlFor(driver);
    return {
      id: driver.id,
      provider: driver.provider,
      status: fresh ? "fresh" : "stale",
      ...(ageMs >= 0 ? { ageMs } : {}),
      value: entry.value,
      ...(detail !== entry.value ? { commandText: detail } : {}),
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
    setCopilotOooOverride({
      days: typeof ooo?.days === "number" && Number.isFinite(ooo.days) ? ooo.days : 0,
      ...(typeof ooo?.setAt === "string" ? { setAt: ooo.setAt } : {}),
    });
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
      if (driver.fetch === fetchCodex) states.delete(driver.id);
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
        const text = display ? driver.id === "codex-window" ? usageDetail(display) : display.commandText ?? display.value : null;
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
            commandText: driver.id === "codex-window" ? usageDetail(display) : display.commandText ?? display.value,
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
      const cache = await readSharedCache();
      const codex = cache["codex-window"];
      if (codex && (!driver || driver.id === "codex-window")) {
        const scope = await codexScope(ctx).catch(() => undefined);
        if (!matchesCodex(scope, codex)) delete cache["codex-window"];
      }
      const rows = summarizeUsageCache(cache, Date.now());
      const shown = driver ? rows.filter((row) => row.id === driver.id) : rows;
      return usageToolResult(formatUsageCacheReport(shown), shown);
    },
  });
}
