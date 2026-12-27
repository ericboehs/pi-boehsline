import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { settingsFor } from '../../lib/config.ts';
import { readMap, waitForLease, type Lease } from '../../lib/usage-lease.ts';
import { usageDirectory, type UsageCacheEntry } from '../../lib/usage-cache.ts';
import {
  fetchBaseten, fetchAnthropicApi, fetchOpenAiApi, fetchFireworks, fetchOpenRouter,
  HOURLY_CACHE_TTL_MS, MissingBillingCredential,
} from './billing.ts';
import {
  codexPublisher, fetchCodex, requestClaudeUsage, claudeUsageDisplay, fetchCopilotQuota, copilotUsageEndpoint, fetchGrok,
  fetchOllama, fetchOpencodeGo, fetchNexus, isRateLimitError, NoUsageCredential,
  CLAUDE_WINDOW_CACHE_TTL_MS, SCRAPE_BACKGROUND_MIN_INTERVAL_MS, type UsageContext, type UsageDisplay,
} from './drivers.ts';

// ---------- pi sign-ins: access-only ----------
//
// The refresher reads <agentDir>/auth.json once per batch, without pi's lock,
// and never writes it, creates auth.json.lock, imports pi or calls a token
// endpoint. pi's write is not atomic, so a parse failure is a skip. An OAuth
// access token is used only while it has at least ten minutes left: pi
// refreshes inside five, so the refresher can never race a rotation.

export const OAUTH_MIN_REMAINING_MS = 10 * 60_000;
export type SkipReason = 'secret-unavailable' | 'not-signed-in' | 'token-expiring' | 'auth-unreadable';
export const SKIP_REASONS: readonly SkipReason[] = ['secret-unavailable', 'not-signed-in', 'token-expiring', 'auth-unreadable'];

export class HeadlessSkip extends Error {
  readonly reason: SkipReason;
  constructor(reason: SkipReason) {
    super(reason);
    this.reason = reason;
  }
}

type StoredAuth = Record<string, unknown> | 'missing' | 'unreadable';

function readAuth(path: string): StoredAuth {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : 'unreadable';
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable';
  }
}

function credential(auth: StoredAuth, provider: string): Record<string, unknown> {
  if (auth === 'unreadable') throw new HeadlessSkip('auth-unreadable');
  const entry = auth === 'missing' ? undefined : auth[provider];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new HeadlessSkip('not-signed-in');
  return entry as Record<string, unknown>;
}

/** A stored OAuth access token with at least ten minutes left, else a skip. */
export function oauthAccess(auth: StoredAuth, provider: string, now = Date.now()): string {
  const entry = credential(auth, provider);
  if (entry.type !== 'oauth' || typeof entry.access !== 'string' || !entry.access) throw new HeadlessSkip('not-signed-in');
  if (typeof entry.expires !== 'number' || !Number.isFinite(entry.expires) || entry.expires - now < OAUTH_MIN_REMAINING_MS) {
    throw new HeadlessSkip('token-expiring');
  }
  return entry.access;
}

/** A literal stored API key; commands (`!…`) and env templates (`$…`) are pi's to resolve, never ours. */
function literalKey(auth: StoredAuth, provider: string): string | undefined {
  if (typeof auth !== 'object') return undefined;
  const entry = auth[provider] as Record<string, unknown> | undefined;
  const key = entry?.type === 'api_key' ? entry.key : undefined;
  return typeof key === 'string' && key && !key.startsWith('!') && !key.includes('$') ? key : undefined;
}

function contextWith(apiKey?: string): UsageContext {
  return {
    model: undefined,
    modelRegistry: {
      getProviderAuth: async () => (apiKey ? { auth: { apiKey } } : undefined),
      getProvider: () => undefined,
    },
  };
}

// ---------- drivers ----------

export interface HeadlessEnv {
  /** auth.json, read at most once per batch and only when a sign-in driver is due. */
  auth(): StoredAuth;
  /** The cache as read under the lease (Claude derives its existing family entries). */
  cache: Record<string, UsageCacheEntry>;
  publishCodex?: ReturnType<typeof codexPublisher>;
}
/** A display for the driver's own key, or entries for several keys (Claude's families). */
export type HeadlessResult = UsageDisplay | { entries: Record<string, UsageDisplay> };
type HeadlessDriver = (env: HeadlessEnv) => Promise<HeadlessResult>;

const CLAUDE_FAMILY_KEY = /^claude-window:(opus|sonnet|haiku)$/;

/** Every driver pi-usage refreshes without pi. Cerebras is absent on purpose: its probe spends quota on a completion. */
export const drivers: Record<string, HeadlessDriver> = {
  'codex-window': async env => fetchCodex(contextWith(oauthAccess(env.auth(), 'openai-codex')), env.publishCodex),
  'claude-window': async env => {
    const usage = await requestClaudeUsage(oauthAccess(env.auth(), 'anthropic'), 'Anthropic OAuth token rejected');
    // One request; each family entry the extension already keeps gets its own filtered display.
    const families = Object.keys(env.cache).filter(key => CLAUDE_FAMILY_KEY.test(key));
    if (families.length === 0) return { entries: { 'claude-window': claudeUsageDisplay(usage) } };
    return { entries: Object.fromEntries(families.map(key => [key, claudeUsageDisplay(usage, CLAUDE_FAMILY_KEY.exec(key)![1])])) };
  },
  'copilot-window': async env => {
    // The quota call takes the long-lived GitHub token (`refresh`), which pi's Copilot refresh never rotates.
    const entry = credential(env.auth(), 'github-copilot');
    if (entry.type !== 'oauth' || typeof entry.refresh !== 'string' || !entry.refresh) throw new HeadlessSkip('not-signed-in');
    const enterprise = typeof entry.enterpriseUrl === 'string' ? entry.enterpriseUrl : undefined;
    return fetchCopilotQuota(entry.refresh, copilotUsageEndpoint(enterprise, undefined));
  },
  'grok-window': async env => fetchGrok(contextWith(oauthAccess(env.auth(), 'xai'))),
  'ollama-usage': async () => fetchOllama(contextWith()),
  'opencode-go-window': async env => fetchOpencodeGo(contextWith(literalKey(env.auth(), 'opencode-go'))),
  // The Nexus API key from the env, else the secret command (stdin closed, no TTY); no key is a skip.
  'fireworks-nexus-window': async () => fetchNexus(contextWith()),
  'baseten-usage': fetchBaseten,
  'anthropic-api-usage': fetchAnthropicApi,
  'openai-api-usage': fetchOpenAiApi,
  'fireworks-usage': fetchFireworks,
  'openrouter-usage': async env => {
    const key = process.env.OPENROUTER_API_KEY || literalKey(env.auth(), 'openrouter');
    if (!key) throw new MissingBillingCredential();
    return fetchOpenRouter(key);
  },
};

/** Drivers whose credential is a pi sign-in: no secret command, so no prompt to suppress. */
const SIGN_IN = new Set(['codex-window', 'claude-window', 'copilot-window', 'grok-window']);
const WINDOW_TTL_MS = 2 * 60_000;
const SCRAPE_TTL_MS = 60_000;
const SETTING_NAMES: Record<string, string[]> = {
  'anthropic-api-usage': ['anthropic-api', 'claude-api'],
  'fireworks-nexus-window': ['fireworks-nexus', 'nexus'],
};

export type State = 'fresh' | 'updated' | 'pending' | 'cooldown' | 'failed' | 'skipped';
type Attempt = { start: number; end?: number; state: State; until: number };
const attemptFile = (file: string) => join(dirname(file), 'usage-attempts.json');

function configuredMinutes(id: string): number | undefined {
  const plan = settingsFor('provider-usage', { backgroundPollMinutes: {} }).backgroundPollMinutes;
  const names = SETTING_NAMES[id] ?? [id, id.replace(/-usage$/, '')];
  let minutes: number | undefined;
  for (const [key, n] of Object.entries(plan ?? {})) if (names.includes(key) && Number.isFinite(Number(n))) minutes = Number(n);
  return minutes;
}

/** How old a row may get before the refresher fetches it: the extension's file TTLs and background floors. */
export function interval(id: string) {
  if (id === 'openrouter-usage') return HOURLY_CACHE_TTL_MS;
  if (id === 'claude-window') return CLAUDE_WINDOW_CACHE_TTL_MS;
  if (SIGN_IN.has(id)) return WINDOW_TTL_MS;
  if (id === 'ollama-usage' || id === 'opencode-go-window') return SCRAPE_TTL_MS;
  const floor = id === 'fireworks-nexus-window' ? SCRAPE_BACKGROUND_MIN_INTERVAL_MS : 60 * 60_000;
  return Math.max(floor, (configuredMinutes(id) ?? 0) * 60_000);
}

export function heldBack(file: string, id: string, since: number, force: boolean, watching = false): State | undefined {
  if (!Object.hasOwn(drivers, id)) return;
  const last = readMap<Attempt>(attemptFile(file))[id];
  if (!last) return;
  if (last.end && last.end >= since) return last.state;
  if (watching && last.state === 'pending') return 'pending';
  if (!force && last.until > Date.now()) return 'cooldown';
}

// Stamp synchronously before a command can prompt. Both pi and the CLI publish
// outcomes so a concurrent forced invocation can adopt even a failed attempt.
// Secret-backed drivers hold off a whole interval after an unsuccessful try
// (one prompt per interval machine-wide); sign-in drivers only the 30/180 s
// failure cooldown, and a skipped sign-in holds nobody back, so pi itself can
// still refresh a token that was too close to expiry for us.
export function begin(lease: Lease, file: string, id: string) {
  if (!Object.hasOwn(drivers, id)) return () => {};
  const start = Date.now();
  const signIn = SIGN_IN.has(id);
  const until = start + (signIn ? 0 : interval(id));
  function mark(state: State, rateLimited = false) {
    const end = state === 'pending' ? undefined : Date.now();
    const cooldown = state === 'updated' || (signIn && state === 'skipped') ? 0
      : Math.max(until, (end ?? start) + (rateLimited ? 180_000 : 30_000));
    lease.merge({ [id]: { start, end, state, until: cooldown } }, attemptFile(file));
  }
  mark('pending');
  return mark;
}

function skipReason(error: unknown): SkipReason | undefined {
  if (error instanceof HeadlessSkip) return error.reason;
  if (error instanceof MissingBillingCredential || error instanceof NoUsageCredential) return 'secret-unavailable';
}

/** The newest fetchedAt among a driver's keys (Claude keeps one per model family). */
function newest(cache: Record<string, UsageCacheEntry>, id: string) {
  let stamp = 0;
  for (const [key, row] of Object.entries(cache)) {
    if (key !== id && !(id === 'claude-window' && CLAUDE_FAMILY_KEY.test(key))) continue;
    if (typeof row?.value === 'string' && Number.isFinite(row.fetchedAt)) stamp = Math.max(stamp, row.fetchedAt!);
  }
  return stamp;
}

export async function refresh(
  force: boolean,
  since: number,
  emit: (states: Record<string, State>, reasons: Record<string, SkipReason>) => void,
) {
  const file = join(usageDirectory(), 'usage-cache.json');
  const states: Record<string, State> = {};
  const reasons: Record<string, SkipReason> = {};
  const publish = () => emit(states, reasons);
  function check(watching = false) {
    const cache = readMap<UsageCacheEntry>(file);
    const background = readMap<number>(join(dirname(file), 'usage-background.json'));
    for (const id of Object.keys(drivers)) {
      const stamp = newest(cache, id);
      const now = Date.now();
      const ttl = interval(id);
      if (stamp >= since && stamp <= now) states[id] = 'updated';
      else if (!force && stamp <= now && now - stamp < ttl) states[id] = 'fresh';
      else states[id] = heldBack(file, id, since, force, watching) ??
        (!force && now - (background[id] ?? 0) < ttl ? 'cooldown' : 'pending');
      if (states[id] !== 'skipped') delete reasons[id];
    }
    publish();
    return Object.values(states).includes('pending');
  }
  if (!check(true)) return;
  const lease = await waitForLease(file);
  if (!lease) {
    check();
    for (const id in states) if (states[id] === 'pending') states[id] = 'cooldown';
    publish();
    return;
  }
  try {
    if (!check()) return;
    let auth: StoredAuth | undefined;
    const env: HeadlessEnv = {
      auth: () => (auth ??= readAuth(join(dirname(file), 'auth.json'))),
      cache: readMap<UsageCacheEntry>(file),
    };
    const results = await Promise.allSettled(Object.keys(drivers).map(async id => {
      if (states[id] !== 'pending') return;
      const mark = begin(lease, file, id);
      let limited = false;
      try {
        let published = false;
        const publishCodex = codexPublisher(lease, file, () => { published = true; });
        const result = await drivers[id]!({ ...env, publishCodex });
        if (!published) {
          const fetchedAt = Date.now();
          const entries = 'entries' in result ? result.entries : { [id]: result };
          lease.merge(Object.fromEntries(Object.entries(entries).map(([key, display]) => [key, { ...display, fetchedAt }])));
        }
        states[id] = 'updated';
      } catch (error) {
        const reason = skipReason(error);
        states[id] = reason ? 'skipped' : 'failed';
        if (reason) reasons[id] = reason;
        limited = error instanceof Error && isRateLimitError(error);
      }
      mark(states[id]!, limited);
      publish();
    }));
    if (results.some(r => r.status === 'rejected')) throw new Error('usage cache failure');
  } finally { lease.release(); }
}
