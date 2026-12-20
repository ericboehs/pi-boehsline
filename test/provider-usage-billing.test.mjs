import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { backgroundPollOnce, resolveUsageDriver } from "../extensions/provider-usage/index.ts";

const hour = 3_600_000;
const ctx = { modelRegistry: { isUsingOAuth: () => false } };
const credentials = {
  "openai-api": "OPENAI_ADMIN_KEY", "claude-api": "ANTHROPIC_ADMIN_KEY",
  fireworks: "FIREWORKS_API_KEY", baseten: "BASETEN_API_KEY",
};
function setup(t, ...responses) {
  const dir = mkdtempSync(join(tmpdir(), "billing-"));
  const config = join(dir, "config.json");
  writeFileSync(config, JSON.stringify({ secrets: { command: [] } }));
  const env = process.env;
  process.env = { ...env, PI_CODING_AGENT_DIR: dir, BOEHSLINE_CONFIG: config, FIREWORKS_ACCOUNT_ID: "example" };
  for (const name of Object.values(credentials)) process.env[name] = "fake";
  for (const name of ["OPENAI", "ANTHROPIC_API", "FIREWORKS", "BASETEN"]) delete process.env[`${name}_MONTHLY_BUDGET`];
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push({ url: new URL(url), headers: options.headers });
    const response = responses.shift();
    return response instanceof Response ? response : Response.json(response);
  });
  t.after(() => {
    process.env = env;
    rmSync(dir, { recursive: true, force: true });
  });
  return { calls, dir };
}
const page = (...amounts) => ({ data: [{ results: amounts.map(amount => ({ amount })) }] });
const more = (...amounts) => ({ ...page(...amounts), has_more: true, next_page: "more+1" });

test("OpenAI: sum dollars across pages, cents limit, aliases keep subscription separate", async t => {
  const { calls } = setup(t, more({ value: 1.125 }, { value: 0.125 }), page({ value: 1.25 }), { threshold_amount: 1000 });
  const driver = resolveUsageDriver("openai-api");
  assert.equal(resolveUsageDriver("openai").id, "codex-window");
  const display = await driver.fetch(ctx);
  assert.equal(display.value, "$2.50 / $10.00 (25%)");
  assert.match(display.commandText, /lag.*UTC/);
  assert.equal(calls[0].url.pathname, "/v1/organization/costs");
  assert.equal(calls[0].headers.authorization, "Bearer fake");
  assert.equal(calls[1].url.searchParams.get("page"), "more+1");
  assert.equal(calls[2].url.pathname, "/v1/organization/spend_limit");
});

test("Anthropic: fractional cents across pages, optional budget, API key models only", async t => {
  const { calls } = setup(t, more("125.25"), page("24.75"), page("150"));
  const driver = resolveUsageDriver("claude-api");
  assert.equal(resolveUsageDriver("claude").id, "claude-window");
  const model = { provider: "anthropic" };
  assert.ok(driver.isActive({ model, ...ctx }));
  assert.ok(!driver.isActive({ model, modelRegistry: { isUsingOAuth: () => true } }));
  assert.equal((await driver.fetch(ctx)).value, "$1.50");
  assert.equal(calls[0].url.pathname, "/v1/organizations/cost_report");
  assert.equal(calls[0].headers["x-api-key"], "fake");
  assert.equal(calls[1].url.searchParams.get("page"), "more+1");
  process.env.ANTHROPIC_API_MONTHLY_BUDGET = "3";
  assert.equal((await driver.fetch(ctx)).value, "$1.50 / $3.00 (50%)");
});

test("Fireworks: sum units and nanos across rated items, use quota", async t => {
  const { calls } = setup(t, { lineItems: [
    { totalCost: { units: "3", nanos: 250000000 } }, { totalCost: { nanos: 750000000 } },
  ] }, { value: "20" });
  assert.equal((await resolveUsageDriver("fireworks").fetch(ctx)).value, "$4.00 / $20.00 (20%)");
  assert.equal(calls[0].url.pathname, "/v1/accounts/example/billing/summary");
  assert.equal(calls[1].url.pathname, "/v1/accounts/example/quotas/monthly-spend-usd");
});

test("Fireworks: unlimited quotas do not appear as budgets", async t => {
  setup(t, {}, { value: "9999999" }, {}, { value: 1_000_000 });
  const driver = resolveUsageDriver("fireworks");
  assert.equal((await driver.fetch(ctx)).value, "$0.00");
  assert.equal((await driver.fetch(ctx)).value, "$0.00");
});

test("Baseten: both the request and background deadline allow a slow summary", async t => {
  setup(t, {});
  const deadlines = [];
  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, "timeout", ms => {
    deadlines.push(ms);
    return timeout(ms);
  });
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => {
    if (ms > 30_000) deadlines.push(ms);
    return schedule(fn, ms, ...args);
  });
  assert.equal(await backgroundPollOnce(ctx, resolveUsageDriver("baseten"), hour), "fetched");
  assert.deepEqual(deadlines.sort((a, b) => a - b), [90_000, 105_000]);
});

test("a failed limit request keeps spend; an override takes priority without another lookup", async t => {
  const costs = page({ value: 3 });
  const { calls } = setup(t, costs, new Response(null, { status: 404 }), costs);
  const driver = resolveUsageDriver("openai-api");
  assert.equal((await driver.fetch(ctx)).value, "$3.00");
  process.env.OPENAI_MONTHLY_BUDGET = "12";
  assert.equal((await driver.fetch(ctx)).value, "$3.00 / $12.00 (25%)");
  assert.equal(calls.length, 3);
});

test("invalid pagination does not publish a partial total", async t => {
  setup(t, more("1"), more("2"));
  await assert.rejects(resolveUsageDriver("claude-api").fetch(ctx), /cursor/);
});

test("missing Fireworks account skips the request", async t => {
  const { calls } = setup(t);
  delete process.env.FIREWORKS_ACCOUNT_ID;
  await assert.rejects(resolveUsageDriver("fireworks").fetch(ctx), /FIREWORKS_ACCOUNT_ID/);
  assert.equal(calls.length, 0);
});

for (const [name, key] of Object.entries(credentials)) {
  const driver = resolveUsageDriver(name);
  test(`${name}: missing credential skips quietly`, async t => {
    const { calls, dir } = setup(t);
    delete process.env[key];
    await assert.rejects(driver.fetch(ctx), /is not set/);
    assert.equal(await backgroundPollOnce(ctx, driver, hour), "signed-out");
    assert.equal(calls.length, 0);
    assert.ok(!existsSync(join(dir, "provider-usage.log")));
  });
  test(`${name}: HTTP failure omits response body`, async t => {
    setup(t, new Response("do not echo", { status: 403 }));
    await assert.rejects(driver.fetch(ctx), { message: "billing request failed (403)" });
  });
  test(`${name}: one background fetch without OAuth, budget bypasses optional limit request`, async t => {
    const { calls } = setup(t, page());
    process.env.OPENAI_MONTHLY_BUDGET = process.env.FIREWORKS_MONTHLY_BUDGET = "10";
    const results = await Promise.all([1, 2, 3].map(() => backgroundPollOnce(ctx, driver, hour)));
    assert.equal(results.filter(result => result === "fetched").length, 1);
    assert.equal(await backgroundPollOnce(ctx, driver, hour), "fresh");
    assert.equal(calls.length, 1);
  });
}
