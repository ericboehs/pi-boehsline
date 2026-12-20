import assert from "node:assert/strict";
import test from "node:test";
import { nexusDisplay } from "../extensions/provider-usage/nexus.ts";

const now = Date.UTC(2030, 0, 1);
const flight = data => `<script>self.__next_f.push([1,${JSON.stringify(data)}])</script>`;

test("Nexus: split Flight strings, nested props, sub-percent windows and no invented pace", () => {
  const data = "2:" + JSON.stringify({
    planUsage: {
      overageStatus: { note: 'escaped " and }' },
      session: { usedPercent: 0.25, resetsAtMs: now + 6 * 3600000 },
      monthly: { usedPercent: "<1%", resetsAtMs: Date.UTC(2030, 1, 1) },
    },
    planTierLabel: "Example", planEndLabel: "Feb 1", creditsBalanceUsd: 2.5,
  });
  const result = nexusDisplay(`<html>${flight(data.slice(0, 10))}${flight(data.slice(10))}</html>`, now);
  assert.equal(result.value, "5H: <1% 1M: <1%");
  assert.match(result.commandText, /Plan: Example\nPlan end: Feb 1\nCredits: \$2.50/);
  assert.equal(result.windows[1].resets_at, "2030-02-01T00:00:00.000Z");
});

test("Nexus: null session and date-only monthly reset", () => {
  const result = nexusDisplay('1:{"planUsage":{"session":null,"monthly":{"usedPercent":0}},"monthlyResetLabel":"Feb 1"}');
  assert.equal(result.value, "1M: 0%");
  assert.match(result.commandText, /resets Feb 1/);
  assert.equal(result.windows[0].resets_at, undefined);
});

test("Nexus: unknown session span and missing plan", () => {
  assert.equal(nexusDisplay('{"planUsage":{"session":{"usedPercent":10},"monthly":{"usedPercent":21}}}').value, "session: 10% 1M: 21%");
  assert.throws(() => nexusDisplay('<html><a href="/login">Login</a></html>'), /cookie invalid or expired/);
});

// ---------- live driver: synthetic cookies and a mocked fetch only ----------

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { backgroundPollOnce, backgroundPollPlan, PROVIDER_USAGE_DEFAULTS, resolveUsageDriver, safariCookiesFrom } from "../extensions/provider-usage/index.ts";

const SAFARI = "Library/Containers/com.apple.Safari/Data/Library/Cookies/Cookies.binarycookies";
const NAMES = ["auth_v2_access_token", "auth_v2_refresh_token", "auth_v2_refresh_client", "auth_v2_id_token",
  "auth_v2_user_context", "auth_v2_just_logged_in", "nexus_returning", "__stripe_mid"];

/** A binarycookies-shaped blob: binary record headers (non-NUL tail bytes, as real expiry doubles have) then domain\0name\0path\0value\0. */
function blob(records) {
  const parts = [Buffer.from("cook\0\0\0\x01")];
  for (const [domain, name, value] of records) {
    parts.push(Buffer.from([0, 0, 0, 0, 0x38, 0x41, 0xc4, 0x7e]), Buffer.from(`${domain}\0${name}\0/\0${value}\0`, "latin1"));
  }
  return Buffer.concat(parts);
}
const fakeRecords = (prefix = "fake") => NAMES.map((name, i) => [i % 2 ? ".nexus.fireworks.ai" : "nexus.fireworks.ai", name, `${prefix}-${name}`]);

function rsc(session, monthly) {
  return `0:["$"]\n1:{"planUsage":{"monthly":${JSON.stringify(monthly)},"session":${JSON.stringify(session)},"overageStatus":1},` +
    `"planTierLabel":"Max","planEndLabel":"Wed, Jan 20","monthlyResetLabel":null}\n`;
}
const okBody = () => rsc({ usedPercent: 0.1928, resetsAtMs: Date.now() + 3 * 3_600_000 }, { usedPercent: 12.4, resetsAtMs: Date.now() + 20 * 86_400_000 });

function setupNexus(t, { records, env } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "nexus-"));
  const home = join(dir, "home");
  if (records) {
    mkdirSync(join(home, SAFARI, ".."), { recursive: true });
    writeFileSync(join(home, SAFARI), blob(records));
  } else mkdirSync(home);
  const config = join(dir, "boehsline.json");
  writeFileSync(config, JSON.stringify({ secrets: { command: [] } }));
  // Mutate the real env (not a replacement object): os.homedir() reads HOME from it,
  // so the real Safari store is never touched.
  const keys = ["HOME", "PI_CODING_AGENT_DIR", "BOEHSLINE_CONFIG", "NEXUS_COOKIE"];
  const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  Object.assign(process.env, { HOME: home, PI_CODING_AGENT_DIR: dir, BOEHSLINE_CONFIG: config });
  delete process.env.NEXUS_COOKIE;
  if (env) process.env.NEXUS_COOKIE = env;
  assert.equal(homedir(), home);
  const calls = [];
  const responses = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push({ url: String(url), options, cookies: Object.fromEntries(options.headers.cookie.split("; ").map(p => p.split("="))) });
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return next ?? new Response(okBody());
  });
  t.after(() => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, calls, responses };
}

const driver = resolveUsageDriver("fireworks-nexus");
const ctx = { modelRegistry: { isUsingOAuth: () => false } };

test("Safari reader: only the named cookies on the domain; Ollama's session unchanged", () => {
  const data = blob([
    ...fakeRecords(),
    ["nexus.fireworks.ai", "unrelated_cookie", "nope"],
    ["evil.example", "auth_v2_access_token", "wrong-domain"],
    [".ollama.com", "__Secure-session", "A".repeat(120)],
    ["ollama.com", "__Secure-session", "short"],
  ]);
  const nexus = safariCookiesFrom(data, "nexus.fireworks.ai", [...NAMES, "missing"], () => true);
  assert.deepEqual([...nexus.keys()], NAMES);
  assert.equal(nexus.get("auth_v2_access_token"), "fake-auth_v2_access_token");
  assert.ok(![...nexus.values()].includes("nope"));
  const ollama = safariCookiesFrom(data, "ollama.com", ["__Secure-session"], v => /^[A-Za-z0-9_=\-]{100,2000}$/.test(v));
  assert.equal(ollama.get("__Secure-session"), "A".repeat(120));
  // A name that merely ends with a wanted name is a different cookie.
  const suffix = safariCookiesFrom(blob([["nexus.fireworks.ai", "x_nexus_returning", "v"]]), "nexus.fireworks.ai", ["nexus_returning"], () => true);
  assert.equal(suffix.size, 0);
});

test("Nexus fetch: Safari cookies, RSC GET, no redirect following, session + monthly chips", async t => {
  const { calls } = setupNexus(t, { records: fakeRecords() });
  assert.equal(resolveUsageDriver("nexus"), driver);
  assert.ok(driver.isActive({ model: { provider: "fireworks-nexus" } }));
  assert.ok(!driver.isActive({ model: { provider: "fireworks" } }));
  const display = await driver.fetch(ctx);
  assert.equal(display.value, "5H: <1% 1M: 12%");
  assert.match(display.commandText, /Plan: Max\nPlan end: Wed, Jan 20/);
  assert.deepEqual(display.windows.map(w => w.label), ["5h", "1m"]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://nexus.fireworks.ai/");
  assert.equal(calls[0].options.headers.RSC, "1");
  assert.equal(calls[0].options.redirect, "manual");
  assert.deepEqual(Object.keys(calls[0].cookies).sort(), [...NAMES].sort());
});

test("Nexus fetch: $NEXUS_COOKIE wins over Safari", async t => {
  const { calls } = setupNexus(t, { records: fakeRecords(), env: "auth_v2_access_token=env-token; nexus_returning=1" });
  await driver.fetch(ctx);
  assert.deepEqual(calls[0].cookies, { auth_v2_access_token: "env-token", nexus_returning: "1" });
});

test("Nexus fetch: a 307 to /login or a page without planUsage reads as expired, without echoing cookies", async t => {
  const { responses } = setupNexus(t, { records: fakeRecords("secretish") });
  responses.push(new Response(null, { status: 307, headers: { location: "/login" } }));
  await assert.rejects(driver.fetch(ctx), err => err.message === "Nexus session expired: open nexus.fireworks.ai in Safari");
  responses.push(new Response('1:{"user":null}'));
  await assert.rejects(driver.fetch(ctx), /Nexus session expired/);
  responses.push(new Response("", { status: 500 }));
  await assert.rejects(driver.fetch(ctx), err => err.message === "Nexus request failed (500)" && !err.message.includes("secretish"));
});

test("Nexus fetch: auth_v2 Set-Cookie refreshes the in-memory jar only, until the source changes", async t => {
  const { calls, responses, dir } = setupNexus(t, { env: "auth_v2_access_token=old; auth_v2_id_token=id; __stripe_mid=s" });
  const headers = new Headers();
  headers.append("set-cookie", "auth_v2_access_token=rotated; Path=/; HttpOnly; Secure");
  headers.append("set-cookie", "auth_v2_id_token=; Max-Age=0; Path=/");
  headers.append("set-cookie", "__stripe_mid=ignored; Path=/");
  responses.push(new Response(okBody(), { headers }));
  await driver.fetch(ctx);
  await driver.fetch(ctx);
  assert.deepEqual(calls[1].cookies, { auth_v2_access_token: "rotated", __stripe_mid: "s" });
  // A new login in the source retires the refresh.
  process.env.NEXUS_COOKIE = "auth_v2_access_token=fresh-login; auth_v2_id_token=id2";
  await driver.fetch(ctx);
  assert.deepEqual(calls[2].cookies, { auth_v2_access_token: "fresh-login", auth_v2_id_token: "id2" });
  // Nothing about the cookies lands in the agent dir.
  for (const file of ["usage-cache.json", "provider-usage.log"]) {
    let text = "";
    try { text = readFileSync(join(dir, file), "utf8"); } catch {}
    assert.ok(!/rotated|fresh-login/.test(text), file);
  }
});

test("Nexus background: polls every 15 minutes by default; no cookie is signed out, silently", async t => {
  assert.deepEqual(backgroundPollPlan(PROVIDER_USAGE_DEFAULTS).find(p => p.driver === driver)?.intervalMs, 15 * 60_000);
  const { calls, dir } = setupNexus(t);
  assert.equal(await backgroundPollOnce(ctx, driver, 15 * 60_000), "signed-out");
  assert.equal(calls.length, 0);
  assert.throws(() => readFileSync(join(dir, "provider-usage.log"), "utf8"));
});

test("Nexus background: with Safari cookies and no OAuth, the poll fetches and caches the chips only", async t => {
  const { calls, dir } = setupNexus(t, { records: fakeRecords("bgcookie") });
  assert.equal(await backgroundPollOnce(ctx, driver, 15 * 60_000), "fetched");
  assert.equal(calls.length, 1);
  const raw = readFileSync(join(dir, "usage-cache.json"), "utf8");
  assert.equal(JSON.parse(raw)["fireworks-nexus-window"].value, "5H: <1% 1M: 12%");
  assert.ok(!raw.includes("bgcookie"));
});

// ---------- request failures: classified, never echoing cookies ----------

import { createServer } from "node:http";
import { nexusTransport } from "../extensions/provider-usage/drivers.ts";

const overflow = () => Object.assign(new TypeError("fetch failed"), {
  cause: Object.assign(new Error("Headers Overflow Error"), { name: "HeadersOverflowError", code: "UND_ERR_HEADERS_OVERFLOW" }),
});

test("Nexus fetch: a token refresh's oversized Set-Cookie headers fall back to a large-header GET", async t => {
  const { calls, responses } = setupNexus(t, { records: fakeRecords("overflowcookie") });
  // Real fetch throws this on >16 KiB of response headers; reproduce the failure class.
  responses.push(overflow());
  const big = new Headers();
  big.append("set-cookie", `auth_v2_access_token=${"a".repeat(6000)}; Path=/`);
  const fallback = t.mock.method(nexusTransport, "getWithLargeHeaders", async (url, headers) => {
    assert.equal(url, "https://nexus.fireworks.ai/");
    assert.equal(headers.RSC, "1");
    assert.match(headers.cookie, /auth_v2_access_token=overflowcookie-/);
    return new Response(okBody(), { headers: big });
  });
  const display = await driver.fetch(ctx);
  assert.equal(display.value, "5H: <1% 1M: 12%");
  assert.equal(fallback.mock.callCount(), 1);
  assert.equal(calls.length, 1);
});

test("Nexus fetch: thrown errors say network <code>, timeout or invalid cookie header, without secrets", async t => {
  const { responses } = setupNexus(t, { records: fakeRecords("leakcheck") });
  const failWith = err => responses.push(err);
  const clean = expected => err => err.message === expected && !err.message.includes("leakcheck");
  failWith(Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("reset leakcheck"), { code: "ECONNRESET" }) }));
  await assert.rejects(driver.fetch(ctx), clean("Nexus request failed: network ECONNRESET"));
  failWith(Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }));
  await assert.rejects(driver.fetch(ctx), clean("Nexus request timed out after 10s"));
  failWith(overflow());
  t.mock.method(nexusTransport, "getWithLargeHeaders", async () => {
    throw Object.assign(new Error("Parse Error: Header overflow leakcheck"), { code: "HPE_HEADER_OVERFLOW" });
  });
  await assert.rejects(driver.fetch(ctx), clean("Nexus request failed: network HPE_HEADER_OVERFLOW"));
});

test("Nexus fetch: cookie values fetch would reject are dropped; none left is an invalid cookie header", async t => {
  // A pasted secret with a `Cookie:` prefix, CR/LF, Latin-1 and non-Latin-1 chars.
  const { calls } = setupNexus(t, {
    env: "Cookie: junk=1; auth_v2_access_token=good; auth_v2_id_token=bad\r\nx; auth_v2_user_context=caf\u00e9; nexus_returning=\u0100x",
  });
  await driver.fetch(ctx);
  assert.deepEqual(calls[0].cookies, { auth_v2_access_token: "good" });
  assert.doesNotThrow(() => new Headers({ cookie: calls[0].options.headers.cookie }));
  process.env.NEXUS_COOKIE = "auth_v2_access_token=\u{1F36A}";
  await assert.rejects(driver.fetch(ctx), err => err.message === "Nexus request failed: invalid cookie header");
  assert.equal(calls.length, 1);
});

test("Nexus fetch: a refreshed Set-Cookie value fetch would reject never enters the jar", async t => {
  const { calls, responses } = setupNexus(t, { env: "auth_v2_access_token=orig; auth_v2_refresh_token=r" });
  const headers = new Headers();
  headers.append("set-cookie", "auth_v2_access_token=caf\u00e9; Path=/");
  headers.append("set-cookie", "auth_v2_refresh_token=rot\x7fated; Path=/");
  responses.push(new Response(okBody(), { headers }));
  await driver.fetch(ctx);
  await driver.fetch(ctx);
  assert.deepEqual(calls[1].cookies, { auth_v2_access_token: "orig", auth_v2_refresh_token: "r" });
});

test("large-header GET: reads a response whose headers overflow fetch's 16 KiB limit", async t => {
  const server = createServer((req, res) => {
    res.setHeader("set-cookie", ["a=" + "x".repeat(9000), "b=" + "y".repeat(9000)]);
    res.statusCode = req.headers.rsc === "1" ? 200 : 400;
    res.end("rsc-body");
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/`;
  await assert.rejects(fetch(url), err => err.cause?.code === "UND_ERR_HEADERS_OVERFLOW");
  const response = await nexusTransport.getWithLargeHeaders(url, { RSC: "1" }, 5000);
  assert.equal(response.status, 200);
  assert.equal(response.headers.getSetCookie().length, 2);
  assert.equal(await response.text(), "rsc-body");
});
