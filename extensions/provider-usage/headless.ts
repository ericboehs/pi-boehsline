import { dirname, join } from 'node:path';
import { settingsFor } from '../../lib/config.ts';
import { readMap, waitForLease, type Lease } from '../../lib/usage-lease.ts';
import { usageDirectory, type UsageCacheEntry } from '../../lib/usage-cache.ts';
import {
  fetchBaseten, fetchAnthropicApi, fetchOpenAiApi, fetchFireworks, fetchOpenRouter,
  HOURLY_CACHE_TTL_MS, MissingBillingCredential,
} from './billing.ts';

export const drivers = {
  'baseten-usage': fetchBaseten,
  'anthropic-api-usage': fetchAnthropicApi,
  'openai-api-usage': fetchOpenAiApi,
  'fireworks-usage': fetchFireworks,
  'openrouter-usage': async () => {
    if (!process.env.OPENROUTER_API_KEY) throw new MissingBillingCredential();
    return fetchOpenRouter(process.env.OPENROUTER_API_KEY);
  },
};
export type State = 'fresh' | 'updated' | 'pending' | 'cooldown' | 'failed' | 'skipped';
type Attempt = { start: number; end?: number; state: State; until: number };
const attemptFile = (file: string) => join(dirname(file), 'usage-attempts.json');

export function interval(id: string) {
  if (id === 'openrouter-usage') return HOURLY_CACHE_TTL_MS;
  const plan = settingsFor('provider-usage', { backgroundPollMinutes: {} }).backgroundPollMinutes;
  let minutes = 60;
  for (const [key, n] of Object.entries(plan ?? {})) {
    const name = key === 'claude-api' ? 'anthropic-api' : key;
    if (name === id || `${name}-usage` === id) minutes = Number(n);
  }
  return Math.max(60, Number.isFinite(minutes) ? minutes : 60) * 60_000;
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
export function begin(lease: Lease, file: string, id: string) {
  if (!Object.hasOwn(drivers, id)) return () => {};
  const start = Date.now();
  const until = start + interval(id);
  function mark(state: State, rateLimited = false) {
    const end = state === 'pending' ? undefined : Date.now();
    const cooldown = state === 'updated' ? 0 : Math.max(until, (end ?? start) + (rateLimited ? 180_000 : 30_000));
    lease.merge({ [id]: { start, end, state, until: cooldown } }, attemptFile(file));
  }
  mark('pending');
  return mark;
}

export async function refresh(force: boolean, since: number, emit: (states: Record<string, State>) => void) {
  const file = join(usageDirectory(), 'usage-cache.json');
  const states: Record<string, State> = {};
  function check(watching = false) {
    const cache = readMap<UsageCacheEntry>(file);
    const background = readMap<number>(join(dirname(file), 'usage-background.json'));
    for (const id of Object.keys(drivers)) {
      const row = cache[id];
      const stamp = typeof row?.value === 'string' && Number.isFinite(row.fetchedAt) ? row.fetchedAt! : 0;
      const now = Date.now();
      const ttl = interval(id);
      if (stamp >= since && stamp <= now) states[id] = 'updated';
      else if (!force && stamp <= now && now - stamp < ttl) states[id] = 'fresh';
      else states[id] = heldBack(file, id, since, force, watching) ??
        (!force && now - (background[id] ?? 0) < ttl ? 'cooldown' : 'pending');
    }
    emit(states);
    return Object.values(states).includes('pending');
  }
  if (!check(true)) return;
  const lease = await waitForLease(file);
  if (!lease) {
    check();
    for (const id in states) if (states[id] === 'pending') states[id] = 'cooldown';
    emit(states);
    return;
  }
  try {
    if (!check()) return;
    const results = await Promise.allSettled(Object.entries(drivers).map(async ([id, fetch]) => {
      if (states[id] !== 'pending') return;
      const mark = begin(lease, file, id);
      let limited = false;
      try {
        const display = await fetch();
        lease.merge({ [id]: { ...display, fetchedAt: Date.now() } });
        states[id] = 'updated';
      } catch (error) {
        states[id] = error instanceof MissingBillingCredential ? 'skipped' : 'failed';
        limited = error instanceof Error && error.message.includes('(429)');
      }
      mark(states[id], limited);
      emit(states);
    }));
    if (results.some(r => r.status === 'rejected')) throw new Error('usage cache failure');
  } finally { lease.release(); }
}
