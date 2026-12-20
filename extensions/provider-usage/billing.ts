// Dedicated usage APIs shared by pi and the plain-Node refresh worker.
import { envOrSecret } from '../../lib/secrets.ts';
interface UsageDisplay { value: string; commandText?: string }
export const SLOW_BILLING_TIMEOUT_MS = 30_000;
// Baseten's usage summary can exceed 30s under load, even for a single page.
export const BASETEN_TIMEOUT_MS = 90_000;
// Providers that update billing data hourly; no point polling faster.
export const HOURLY_CACHE_TTL_MS = 5 * 60 * 1000;
const BUDGET_ENV_BASETEN = "BASETEN_MONTHLY_BUDGET";
const BUDGET_ENV_OPENROUTER = "OPENROUTER_MONTHLY_BUDGET";
export function toNumber(value: number | string | null | undefined): number {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (typeof value === "string") {
    const parsed = Number.parseFloat(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

export function formatDollars(value: number): string {
  return `$${value.toFixed(2)}`;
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

export class MissingBillingCredential extends Error {}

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

export async function fetchBaseten(): Promise<UsageDisplay> {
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

export async function fetchOpenAiApi(): Promise<UsageDisplay> {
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

export async function fetchAnthropicApi(): Promise<UsageDisplay> {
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

export async function fetchFireworks(): Promise<UsageDisplay> {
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

export async function fetchOpenRouter(apiKey: string | undefined): Promise<UsageDisplay> {
  if (!apiKey) {
    throw new Error("no OpenRouter credential (pi auth or OPENROUTER_API_KEY)");
  }

  const { data } = (await billingJson(KEY_URL_OPENROUTER, {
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
