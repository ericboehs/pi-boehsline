/**
 * Unit tests for auto-session-name helpers.
 *
 *   node --test .pi-agent/test/auto-session-name.test.mjs
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  candidateModels,
  DEFAULT_NAME_MODELS,
  NAMING_PROMPT,
  NO_NAMING_MODEL,
  generateNaming,
  generateTitle,
  hasHistory,
  isUserGivenName,
  lookPrompt,
  parseModelList,
  parseNamingReply,
  promptForNaming,
  recentContext,
  sanitizeName,
  summarizeError,
  titleFromContent,
} from "../extensions/auto-session-name/index.ts";
import autoSessionName, { catalogForNaming } from "../extensions/auto-session-name/index.ts";
import { onIconPick, onIconSuggestion, provideIconCatalog } from "../lib/icon-suggestion.ts";
import { stubPi } from "./helpers/stub-pi.mjs";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Botsun's icon export and pi's agent dir, both temp: the naming's offline catalog reads them.
const iconHome = mkdtempSync(join(tmpdir(), "auto-name-icons-"));
process.env.BOTSUN_ICONS_DIR = join(iconHome, "icons");
process.env.PI_CODING_AGENT_DIR = join(iconHome, "agent");
delete process.env.PI_AUTO_ICON;
process.on("exit", () => rmSync(iconHome, { recursive: true, force: true }));

test("empty and derived peer ids are not user-given", () => {
  assert.equal(isUserGivenName(undefined), false);
  assert.equal(isUserGivenName(""), false);
  assert.equal(isUserGivenName("   "), false);
  assert.equal(isUserGivenName("pi-dotfiles"), false);
  assert.equal(isUserGivenName("pi-dotfiles-2"), false);
  assert.equal(isUserGivenName("pi-customer-identity-card-lookup-code"), false);
});

test("real titles count as user-given", () => {
  assert.equal(isUserGivenName("daily-nvim"), true);
  assert.equal(isUserGivenName("tmux-session-statusline"), true);
  assert.equal(isUserGivenName("psst"), true);
});

test("sanitizeName makes Title Case with spaces", () => {
  assert.equal(sanitizeName('  "Fix the footer."  '), "Fix the Footer");
  assert.equal(sanitizeName("chicken door alert tamer"), "Chicken Door Alert Tamer");
  assert.equal(sanitizeName("**Canvas Leak Plumber**"), "Canvas Leak Plumber");
  assert.equal(sanitizeName("\u201cTokyo Time Teller\u201d"), "Tokyo Time Teller");
});

test("sanitizeName keeps acronyms, brand casing, and version numbers", () => {
  assert.equal(sanitizeName("Flaky CI Wrangler"), "Flaky CI Wrangler");
  assert.equal(sanitizeName("github token swapper"), "Github Token Swapper");
  assert.equal(sanitizeName("GitHub Token Swapper"), "GitHub Token Swapper");
  assert.equal(sanitizeName("rails 8 upgrade sherpa"), "Rails 8 Upgrade Sherpa");
  assert.equal(sanitizeName("deepseek v4.1 tester"), "Deepseek v4.1 Tester");
});

test("sanitizeName splits a kebab reply but keeps hyphens inside spaced words", () => {
  assert.equal(sanitizeName("fix-tmux-status"), "Fix Tmux Status");
  assert.equal(sanitizeName("agent-link mention butler"), "Agent-Link Mention Butler");
});

test("sanitizeName lowercases small words unless first, and calms shouting", () => {
  assert.equal(sanitizeName("Keeper Of The Coop"), "Keeper of the Coop");
  assert.equal(sanitizeName("the coop keeper"), "The Coop Keeper");
  assert.equal(sanitizeName("FLAKY TEST WRANGLER"), "Flaky Test Wrangler");
});

test("sanitizeName caps at 30 characters on whole words", () => {
  const name = sanitizeName("Extremely Verbose Session Naming Specialist");
  assert.ok(name.length <= 30, name);
  assert.equal(name, "Extremely Verbose Session");
  assert.equal(sanitizeName("a".repeat(40)), "A" + "a".repeat(29));
});

test("titleFromContent drops thinking and instruction echo", () => {
  assert.equal(
    titleFromContent([
      { type: "thinking", thinking: "The user wants a short title" },
      { type: "text", text: "Tmux Status Color Fixer" },
    ]),
    "Tmux Status Color Fixer",
  );
  assert.equal(
    titleFromContent([{ type: "text", text: "The user wants a short title (at most 6 words) for a coding-" }]),
    "",
  );
  assert.equal(titleFromContent([{ type: "text", text: "Title Case with spaces" }]), "");
  assert.equal(
    titleFromContent([{ type: "text", text: "one two three four five six seven eight" }]),
    "One Two Three Four Five Six",
  );
});

test("the naming prompt asks for Title Case nouns, with examples", () => {
  assert.match(NAMING_PROMPT, /Title Case with spaces/);
  assert.match(NAMING_PROMPT, /-> Flaky CI Wrangler/);
  assert.doesNotMatch(NAMING_PROMPT, /kebab/);
  for (const line of NAMING_PROMPT.split("\n").filter((l) => l.includes(" -> "))) {
    const name = line.split(" -> ")[1];
    assert.equal(sanitizeName(name), name, "examples survive sanitizing unchanged");
    assert.ok(name.length <= 30);
  }
});

test("recentContext prefers later turns", () => {
  const branch = [
    { type: "message", message: { role: "user", content: "hi" } },
    { type: "message", message: { role: "assistant", content: "hello" } },
    { type: "message", message: { role: "user", content: "price of glm 5.3" } },
  ];
  const ctx = recentContext(branch);
  assert.match(ctx, /price of glm 5.3/);
  assert.match(ctx, /hi/);
});

test("recentContext drops a skill body and keeps only the args that followed it", () => {
  const skill = `<skill name="deploy" location="/tmp/skills/deploy/SKILL.md">\nReferences are relative to /tmp/skills/deploy.\n\n${"deployment checklist step ".repeat(40)}\n</skill>`;
  const branch = [
    { type: "message", message: { role: "user", content: [{ type: "text", text: `${skill}\n\nrelease the 4.16 hotfix` }] } },
    { type: "message", message: { role: "assistant", content: [{ type: "text", text: "On it." }] } },
    { type: "message", message: { role: "user", content: [{ type: "text", text: skill }] } },
  ];
  const ctx = recentContext(branch);
  assert.match(ctx, /release the 4\.16 hotfix/, "the args after the block are the user's words");
  assert.doesNotMatch(ctx, /deployment checklist step/, "the skill body never reaches the naming call");
  assert.doesNotMatch(ctx, /<skill/, "and neither does the block itself");
  assert.equal(ctx.match(/user:/g)?.length, 1, "a message that was only a skill body is not a turn at all");
  assert.match(ctx, /On it\./);
});

test("hasHistory only counts a real assistant reply", () => {
  assert.equal(hasHistory([]), false);
  assert.equal(
    hasHistory([{ type: "message", message: { role: "user", content: "hi" } }]),
    false,
  );
  assert.equal(
    hasHistory([
      { type: "message", message: { role: "user", content: "hi" } },
      { type: "message", message: { role: "assistant", content: "hello" } },
    ]),
    true,
  );
});

test("parseModelList splits env lists and falls back to defaults", () => {
  assert.deepEqual(parseModelList(undefined), DEFAULT_NAME_MODELS);
  assert.deepEqual(parseModelList("  "), DEFAULT_NAME_MODELS);
  assert.deepEqual(parseModelList("a/b"), ["a/b"]);
  assert.deepEqual(parseModelList("a/b, baseten/zai-org/GLM-5.3-Flash  c/d"), [
    "a/b",
    "baseten/zai-org/GLM-5.3-Flash",
    "c/d",
  ]);
  // Subscription-covered only: no Ollama (402s) or pay-per-token providers.
  assert.ok(DEFAULT_NAME_MODELS.every((m) => m.startsWith("opencode-go/")));
});

test("summarizeError pulls the message out of a provider JSON body", () => {
  assert.equal(
    summarizeError(
      '402: {"message":"this model is not included in your free usage (ref: abc-123)","type":"api_error"}',
    ),
    "402 this model is not included in your free usage",
  );
  assert.equal(summarizeError("socket hang up"), "socket hang up");
  assert.equal(summarizeError(undefined), "unknown error");
  assert.ok(summarizeError("x".repeat(200)).length <= 90);
});

function fakeRegistry(models, replies, calls = []) {
  return {
    find: (provider, id) => models.find((m) => m.provider === provider && m.id === id),
    getAvailable: () => models.filter((m) => !m.noAuth),
    hasConfiguredAuth: (m) => !m.noAuth,
    complete: async (model, _req, _opts) => {
      calls.push(model);
      const reply = replies[`${model.provider}/${model.id}`];
      if (reply instanceof Error) throw reply;
      return reply ?? { stopReason: "stop", content: [] };
    },
  };
}

test("candidateModels skips unauthed models and puts the preferred one first", () => {
  const models = [
    { provider: "a", id: "one" },
    { provider: "b", id: "two", noAuth: true },
    { provider: "c", id: "three" },
  ];
  const ctx = { modelRegistry: fakeRegistry(models, {}) };
  assert.deepEqual(
    candidateModels(ctx, ["a/one", "b/two", "c/three"]).map((m) => `${m.provider}/${m.id}`),
    ["a/one", "c/three"],
  );
  assert.deepEqual(
    candidateModels(ctx, ["a/one", "c/three"], { preferred: "c/three" }).map((m) => `${m.provider}/${m.id}`),
    ["c/three", "a/one"],
  );
});

test("with the default list and no OpenCode Go, the session's own model names it", () => {
  const session = { provider: "anthropic", id: "claude-sonnet" };
  const ctx = { modelRegistry: fakeRegistry([session], {}), model: session };
  assert.deepEqual(
    candidateModels(ctx, DEFAULT_NAME_MODELS).map((m) => `${m.provider}/${m.id}`),
    ["anthropic/claude-sonnet"],
  );
  assert.equal(parseModelList(""), DEFAULT_NAME_MODELS, "unset env means the default list itself");
  const nothing = { modelRegistry: fakeRegistry([{ provider: "x", id: "y", noAuth: true }], {}), model: { provider: "x", id: "y", noAuth: true } };
  assert.deepEqual(candidateModels(nothing, DEFAULT_NAME_MODELS), [], "a session model without credentials isn't used");
});

test("generateTitle with no usable model throws NO_NAMING_MODEL, which the auto path keeps quiet", async () => {
  await assert.rejects(generateTitle({ modelRegistry: fakeRegistry([], {}) }, "user: hi", {}, ["a/missing"]), new RegExp(NO_NAMING_MODEL));
});

test("the session-model fallback gets more tokens, and its failure is quiet", async () => {
  const session = { provider: "anthropic", id: "adaptive-only" };
  const calls = [];
  const reg = {
    ...fakeRegistry([session], {}),
    complete: async (_model, _req, opts) => {
      calls.push(opts.maxTokens);
      return { stopReason: "length", content: [] };
    },
  };
  const error = await generateTitle({ modelRegistry: reg, model: session }, "user: hi", {}, DEFAULT_NAME_MODELS).catch((e) => e);
  assert.ok(error instanceof Error);
  assert.equal(error.quiet, true);
  assert.deepEqual(calls, [1024]);
  // A listed model's failure still counts.
  const listed = await generateTitle({ modelRegistry: reg }, "user: hi", {}, ["anthropic/adaptive-only"]).catch((e) => e);
  assert.equal(listed.quiet, false);
});

test("an explicit model list never falls back to unlisted models", () => {
  const models = [
    { provider: "inco", id: "deepseek-v4.1-flash:fast" },
    { provider: "opencode-go", id: "deepseek-v4.1-flash" },
  ];
  const ctx = { modelRegistry: fakeRegistry(models, {}), model: models[0] };
  assert.deepEqual(
    candidateModels(ctx, ["opencode-go/deepseek-v4.1-flash"]).map((m) => `${m.provider}/${m.id}`),
    ["opencode-go/deepseek-v4.1-flash"],
  );
  assert.deepEqual(candidateModels(ctx, ["opencode-go/missing"]), []);
});

test("generateTitle falls through a 402 error to the next model", async () => {
  const models = [
    { provider: "ollama", id: "glm-5.3-flash", reasoning: true },
    { provider: "inco", id: "deepseek-v4.1-flash:fast", reasoning: true },
  ];
  const calls = [];
  const reg = fakeRegistry(
    models,
    {
      "ollama/glm-5.3-flash": { stopReason: "error", errorMessage: '402: {"message":"not included"}', content: [] },
      "inco/deepseek-v4.1-flash:fast": { stopReason: "stop", content: [{ type: "text", text: "Tmux Status Fixer" }] },
    },
    calls,
  );
  const state = {};
  const title = await generateTitle({ modelRegistry: reg }, "user: fix tmux", state, [
    "ollama/glm-5.3-flash",
    "inco/deepseek-v4.1-flash:fast",
  ]);
  assert.equal(title, "Tmux Status Fixer");
  assert.equal(state.preferred, "inco/deepseek-v4.1-flash:fast");
  // Models go out unchanged so pi can send their thinking-off value.
  assert.equal(calls[0].reasoning, true);
  assert.equal(calls.length, 2);
});

test("generateTitle reports every model's failure when none work", async () => {
  const models = [
    { provider: "a", id: "one" },
    { provider: "b", id: "two" },
  ];
  const reg = fakeRegistry(models, {
    "a/one": { stopReason: "error", errorMessage: '402: {"message":"pay up"}' },
    "b/two": new Error("socket hang up"),
  });
  await assert.rejects(
    generateTitle({ modelRegistry: reg }, "user: hi", {}, ["a/one", "b/two"]),
    /a\/one: 402 pay up; b\/two: socket hang up/,
  );
});

// #21: with Botsun connected, the same call picks a look and a color for the session's Home row,
// and each is checked against the catalog Botsun sent.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** agent_settled no longer waits for the naming call (it is a model round trip): let it run. */
async function settle(stub, ctx) {
  await stub.fire("agent_settled", {}, ctx);
  await new Promise((r) => setTimeout(r, 0));
}

const CATALOG = {
  looks: [
    { id: "drop", about: "a water drop" },
    { id: "nature.cactus", about: "a cactus" },
    { id: "hyrule.fairy" },
  ],
  colors: ["green", "blue"],
};

test("parseNamingReply reads the name with a look and color, and keeps the name when they don't fit", () => {
  assert.deepEqual(parseNamingReply('{"name":"Cactus Winter Keeper","look":"nature.cactus","color":"green"}', CATALOG), {
    name: "Cactus Winter Keeper",
    look: "nature.cactus",
    color: "green",
  });
  assert.deepEqual(parseNamingReply('```json\n{"name":"Canvas Leak Plumber","look":"drop"}\n```', CATALOG), {
    name: "Canvas Leak Plumber",
    look: "drop",
  }, "a fence is not part of the JSON");
  assert.deepEqual(parseNamingReply('{"name":"Cactus Winter Keeper","look":"nature.tumbleweed","color":"green"}', CATALOG), {
    name: "Cactus Winter Keeper",
  }, "a look Botsun doesn't offer is dropped, and the name still lands");
  assert.deepEqual(parseNamingReply('{"name":"Cactus Winter Keeper","look":"drop","color":"plaid"}', CATALOG), {
    name: "Cactus Winter Keeper",
    look: "drop",
  }, "so is a color: the look stays, in whatever color the session draws");
  assert.deepEqual(parseNamingReply('{"name":"Cactus Winter Keeper","look":"DROP"}', CATALOG), {
    name: "Cactus Winter Keeper",
    look: "drop",
  });
  assert.deepEqual(parseNamingReply('{"name":"Cactus Winter Keeper","look":"drop"}', null), { name: "Cactus Winter Keeper" },
    "with no catalog nothing is taken: there is nothing to check it against");
  assert.deepEqual(parseNamingReply("Chicken Door Alert Tamer", CATALOG), { name: "Chicken Door Alert Tamer" },
    "a reply that isn't JSON is a name alone, as it always was");
  assert.deepEqual(parseNamingReply('{"look":"drop"}', CATALOG), { name: "" }, "no name is no title");
  assert.deepEqual(parseNamingReply("", CATALOG), { name: "" });
});

test("lookPrompt offers every look with its words, the palette, and the JSON shape", () => {
  const prompt = lookPrompt(CATALOG);
  assert.match(prompt, /drop: a water drop/);
  assert.match(prompt, /nature\.cactus: a cactus/);
  assert.match(prompt, /^hyrule\.fairy$/m, "a look Botsun didn't send words for is listed by name");
  assert.match(prompt, /Colors: green, blue/);
  assert.match(prompt, /\{"name": "Canvas Leak Plumber", "look": "drop", "color": "blue"\}/);
});

test("generateNaming asks for the JSON with Botsun's catalog, and a plain name without one", async () => {
  const models = [{ provider: "opencode-go", id: "deepseek-v4.1-flash" }];
  const prompts = [];
  const reply = (text) => ({ stopReason: "stop", content: [{ type: "text", text }] });
  const asked = [];
  const reg = {
    ...fakeRegistry(models, {}),
    complete: async (model, req, opts) => {
      asked.push([req.systemPrompt, opts.maxTokens]);
      prompts.push(req.systemPrompt);
      return reply('{"name":"Cactus Winter Keeper","look":"nature.cactus","color":"green"}');
    },
  };
  const ctx = { modelRegistry: reg };
  const naming = await generateNaming(ctx, "user: my cactus keeps dying", {}, DEFAULT_NAME_MODELS, CATALOG);
  assert.deepEqual(naming, { name: "Cactus Winter Keeper", look: "nature.cactus", color: "green" });
  assert.match(asked[0][0], /^Name this conversation like a character on the job/);
  assert.match(asked[0][0], /nature\.cactus: a cactus/);
  assert.ok(asked[0][1] > 64, "the look and color need room past a bare name");

  const plain = {
    ...fakeRegistry(models, {}),
    complete: async (_model, req, opts) => {
      asked.push([req.systemPrompt, opts.maxTokens]);
      return reply("Cactus Winter Keeper");
    },
  };
  assert.deepEqual(await generateNaming({ modelRegistry: plain }, "user: hi", {}, DEFAULT_NAME_MODELS), {
    name: "Cactus Winter Keeper",
  });
  assert.equal(asked.at(-1)[0], NAMING_PROMPT, "no catalog: the prompt is the one that asks for a name only");
  assert.equal(asked.at(-1)[1], 64);
});

test("a named session hands Botsun's owner its look and color, and only when there is one", async () => {
  const s = stubPi();
  let name;
  s.pi.getSessionName = () => name;
  s.pi.setSessionName = (next) => {
    name = next;
  };
  const suggestions = [];
  const stop = onIconSuggestion((suggestion) => suggestions.push(suggestion));
  provideIconCatalog(() => CATALOG);
  // The footer avatar's feed (extensions/session-icon): the same pick, with or without Botsun.
  const drawn = [];
  s.pi.events.on("session-icon:suggest", (v) => drawn.push(v));
  const ctx = (text) => ({
    hasUI: true,
    ui: { notify: () => {}, setStatus: () => {}, setWidget: () => {} },
    sessionManager: { getBranch: () => [{ type: "message", message: { role: "user", content: "my cactus keeps dying" } }] },
    modelRegistry: fakeRegistry([{ provider: "opencode-go", id: "deepseek-v4.1-flash" }], {
      "opencode-go/deepseek-v4.1-flash": { stopReason: "stop", content: [{ type: "text", text }] },
    }),
  });
  try {
    autoSessionName(s.pi);
    await settle(s, ctx('{"name":"Cactus Winter Keeper","look":"nature.cactus","color":"green"}'));
    assert.equal(name, "Cactus Winter Keeper");
    assert.deepEqual(suggestions, [{ look: "nature.cactus", color: "green" }], "handed over once, after the name");
    assert.deepEqual(drawn, [{ look: "nature.cactus", color: "green" }], "and announced for the footer");

    name = undefined;
    s.handlers.get("agent_settled").length = 0;
    autoSessionName(s.pi);
    await settle(s, ctx("Cactus Winter Keeper"));
    assert.equal(name, "Cactus Winter Keeper", "no look in the reply: the name still lands");
    assert.equal(suggestions.length, 1, "and nothing is suggested");

    // No Botsun and no export on this Mac: no catalog, so no look is asked for and none is suggested.
    name = undefined;
    provideIconCatalog(null);
    s.handlers.get("agent_settled").length = 0;
    autoSessionName(s.pi);
    await settle(s, ctx('{"name":"Cactus Winter Keeper","look":"nature.cactus"}'));
    assert.equal(name, "Cactus Winter Keeper");
    assert.equal(suggestions.length, 1, "nothing to check a look against, so none goes");

    // No Botsun, but its export is here: the look comes from that, with the words Botsun last sent.
    mkdirSync(join(iconHome, "icons"), { recursive: true });
    writeFileSync(join(iconHome, "icons", "manifest.json"), JSON.stringify({
      colors: ["green", "pink"], looks: { "nature.cactus": {}, heart: {}, "Bad.Look": {} },
    }));
    mkdirSync(join(iconHome, "agent", "boehsline"), { recursive: true });
    writeFileSync(join(iconHome, "agent", "boehsline", "botsun-look-notes.json"), JSON.stringify({ "nature.cactus": "a cactus" }));
    assert.deepEqual(catalogForNaming(), { looks: [{ id: "nature.cactus", about: "a cactus" }, { id: "heart" }], colors: ["green", "pink"] });
    assert.equal(catalogForNaming({ PI_AUTO_ICON: "0" }), null, "PI_AUTO_ICON=0: a name alone");
    name = undefined;
    s.handlers.get("agent_settled").length = 0;
    autoSessionName(s.pi);
    await settle(s, ctx('{"name":"Cactus Winter Keeper","look":"nature.cactus","color":"green"}'));
    assert.equal(suggestions.length, 2);
    assert.deepEqual(drawn.at(-1), { look: "nature.cactus", color: "green" }, "picked offline, drawn in the footer");
  } finally {
    stop();
    provideIconCatalog(null);
  }
});

test("parseNamingReply lands no name from a broken JSON reply when it asked for JSON", () => {
  assert.deepEqual(parseNamingReply('{"name":"Cactus Winter Keeper","look":"nature.cac', CATALOG), { name: "" });
  assert.deepEqual(parseNamingReply('Sure! {"name": broken} here', CATALOG), { name: "" });
  // No catalog: a plain reply is a name, as always.
  assert.equal(parseNamingReply("Cactus Winter Keeper").name, "Cactus Winter Keeper");
  assert.equal(parseNamingReply("Cactus Winter Keeper", CATALOG).name, "Cactus Winter Keeper");
});

test("a quiet miss (no naming model) tries again on a later turn, up to the cap, without a warning", async () => {
  const s = stubPi();
  let name;
  s.pi.getSessionName = () => name;
  s.pi.setSessionName = (next) => {
    name = next;
  };
  const notes = [];
  const branch = [{ type: "message", message: { role: "user", content: "my cactus keeps dying" } }];
  const ctx = (models) => ({
    hasUI: true,
    ui: { notify: (...a) => notes.push(a), setStatus: () => {}, setWidget: () => {} },
    sessionManager: { getBranch: () => branch },
    modelRegistry: fakeRegistry(models, { "opencode-go/deepseek-v4.1-flash": { stopReason: "stop", content: [{ type: "text", text: "Cactus Winter Keeper" }] } }),
  });
  autoSessionName(s.pi);
  await settle(s, ctx([]));
  assert.equal(name, undefined, "no model with credentials: no name yet");
  await settle(s, ctx([{ provider: "opencode-go", id: "deepseek-v4.1-flash" }]));
  assert.equal(name, "Cactus Winter Keeper", "the next settle, with credentials, names it");
  assert.deepEqual(notes, [], "quiet misses never warn");

  // Three quiet misses and it stops trying.
  const t = stubPi();
  let other;
  t.pi.getSessionName = () => other;
  t.pi.setSessionName = (next) => {
    other = next;
  };
  autoSessionName(t.pi);
  for (let i = 0; i < 3; i++) await settle(t, ctx([]));
  await settle(t, ctx([{ provider: "opencode-go", id: "deepseek-v4.1-flash" }]));
  assert.equal(other, undefined, "gave up after MAX_AUTO_FAILURES quiet misses");
});

test("the name is asked for from the opening prompt as the run starts", async () => {
  const s = stubPi();
  let name;
  s.pi.getSessionName = () => name;
  s.pi.setSessionName = (next) => {
    name = next;
  };
  const sources = [];
  const reg = {
    ...fakeRegistry([{ provider: "opencode-go", id: "deepseek-v4.1-flash" }], {}),
    complete: async (_m, req) => (sources.push(req.messages[0].content), { stopReason: "stop", content: [{ type: "text", text: "Cactus Winter Keeper" }] }),
  };
  const ctx = {
    hasUI: true,
    ui: { notify: () => {}, setStatus: () => {}, setWidget: () => {} },
    sessionManager: { getBranch: () => [] },
    modelRegistry: reg,
  };
  autoSessionName(s.pi);
  await s.fire("before_agent_start", { messageType: "user", prompt: "my cactus keeps dying every winter" }, ctx);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(name, "Cactus Winter Keeper");
  assert.deepEqual(sources, ["user: my cactus keeps dying every winter"]);
  await s.fire("message_end", { message: { role: "assistant", content: [{ type: "text", text: "Let me look." }] } }, ctx);
  await settle(s, ctx);
  assert.equal(sources.length, 1, "asked once: the reply and settle don't ask again");
});

test("a thin or relayed opening prompt waits for the reply", async () => {
  assert.equal(promptForNaming("hi"), "");
  assert.equal(promptForNaming("continue please"), "");
  assert.equal(promptForNaming("/auto-name now please ok"), "");
  assert.equal(promptForNaming("[cross-agent from x] fix the build please"), "");
  assert.equal(promptForNaming("<skill name=\"deploy\">\nrun the deploy checklist for the release"), "", "a skill body expanded into the prompt names nothing");
  assert.equal(promptForNaming("<skill"), "");
  assert.equal(promptForNaming(undefined), "");
  assert.equal(promptForNaming("  fix the flaky CI test  "), "fix the flaky CI test");
  const s = stubPi();
  let asked = 0;
  const ctx = {
    hasUI: true,
    ui: { notify: () => {} },
    sessionManager: { getBranch: () => [] },
    modelRegistry: { ...fakeRegistry([{ provider: "opencode-go", id: "deepseek-v4.1-flash" }], {}), complete: async () => (asked++, { stopReason: "stop", content: [] }) },
  };
  autoSessionName(s.pi);
  await s.fire("before_agent_start", { messageType: "user", prompt: "hi" }, ctx);
  await s.fire("before_agent_start", { messageType: "custom", message: {} }, ctx);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(asked, 0);
});

test("the name is asked for at the first assistant reply with text, not only at settle", async () => {
  const s = stubPi();
  let name;
  s.pi.getSessionName = () => name;
  s.pi.setSessionName = (next) => {
    name = next;
  };
  let asked = 0;
  const reg = {
    ...fakeRegistry([{ provider: "opencode-go", id: "deepseek-v4.1-flash" }], {}),
    complete: async () => (asked++, { stopReason: "stop", content: [{ type: "text", text: "Cactus Winter Keeper" }] }),
  };
  const ctx = {
    hasUI: true,
    ui: { notify: () => {}, setStatus: () => {}, setWidget: () => {} },
    sessionManager: { getBranch: () => [{ type: "message", message: { role: "user", content: "my cactus keeps dying" } }] },
    modelRegistry: reg,
  };
  autoSessionName(s.pi);
  await s.fire("message_end", { message: { role: "user", content: "hi" } }, ctx);
  await s.fire("message_end", { message: { role: "assistant", content: [{ type: "toolCall", name: "read" }] } }, ctx);
  assert.equal(asked, 0, "a user message or a tool-call-only reply doesn't trigger it");
  await s.fire("message_end", { message: { role: "assistant", content: [{ type: "text", text: "Let me look." }] } }, ctx);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(name, "Cactus Winter Keeper");
  await settle(s, ctx);
  assert.equal(asked, 1, "asked once: settle doesn't ask again");
});

test("a settle doesn't hold the handlers after it for the naming call", async () => {
  // pi awaits each agent_settled handler in load order and botsun-owner's idle comes after this
  // one, so awaiting a model round trip here left the phone's done signal seconds late.
  const s = stubPi();
  let name;
  s.pi.getSessionName = () => name;
  s.pi.setSessionName = (next) => {
    name = next;
  };
  let release = () => {};
  const gate = new Promise((r) => {
    release = r;
  });
  const ctx = {
    hasUI: true,
    ui: { notify: () => {}, setStatus: () => {}, setWidget: () => {} },
    sessionManager: { getBranch: () => [{ type: "message", message: { role: "user", content: "my cactus keeps dying" } }] },
    modelRegistry: {
      ...fakeRegistry([{ provider: "opencode-go", id: "deepseek-v4.1-flash" }], {}),
      complete: async () => (
        await gate,
        { stopReason: "stop", content: [{ type: "text", text: "Cactus Winter Keeper" }] }
      ),
    },
  };
  autoSessionName(s.pi);
  const fired = s.fire("agent_settled", {}, ctx);
  // Awaited (the old handler), this never comes back until the model does.
  const how = await Promise.race([fired.then(() => "returned"), sleep(200).then(() => "still asking")]);
  const during = name;
  release();
  await fired;
  assert.equal(how, "returned", "the handler returned while the name was still being asked for");
  assert.equal(during, undefined, "so no name had landed yet");
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(name, "Cactus Winter Keeper", "the name still lands");
});

test("a subagent's child with a task title is never auto-named", async (t) => {
  const { isTitledSubagent } = await import("../extensions/auto-session-name/index.ts");
  assert.equal(isTitledSubagent({ PI_SUBAGENT_CHILD: "1", PI_SUBAGENT_TITLE: "Fix flaky test" }), true);
  assert.equal(isTitledSubagent({ PI_SUBAGENT_CHILD: "1", PI_SUBAGENT_TITLE: "  " }), false, "no title: named as usual");
  assert.equal(isTitledSubagent({ PI_SUBAGENT_TITLE: "Fix flaky test" }), false, "not a child: named as usual");

  process.env.PI_SUBAGENT_CHILD = "1";
  process.env.PI_SUBAGENT_TITLE = "Fix flaky test";
  t.after(() => {
    delete process.env.PI_SUBAGENT_CHILD;
    delete process.env.PI_SUBAGENT_TITLE;
  });
  const s = stubPi();
  let name;
  s.pi.getSessionName = () => name;
  s.pi.setSessionName = (next) => {
    name = next;
  };
  let asked = 0;
  const ctx = {
    hasUI: false,
    ui: { notify: () => {}, setStatus: () => {}, setWidget: () => {} },
    sessionManager: { getBranch: () => [{ type: "message", message: { role: "user", content: "fix the flaky test" } }] },
    modelRegistry: {
      ...fakeRegistry([{ provider: "opencode-go", id: "deepseek-v4.1-flash" }], {}),
      complete: async () => (asked++, { stopReason: "stop", content: [{ type: "text", text: "Flaky Test Tamer" }] }),
    },
  };
  autoSessionName(s.pi);
  await s.fire("message_end", { message: { role: "assistant", content: [{ type: "text", text: "On it." }] } }, ctx);
  await s.fire("agent_settled", {}, ctx);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(asked, 0, "no naming call");
  assert.equal(name, undefined, "no generated name");
});

test("/auto-name by hand re-picks the look too, and that one replaces the session's", async () => {
  const s = stubPi();
  let name = "Old Name Keeper";
  s.pi.getSessionName = () => name;
  s.pi.setSessionName = (next) => {
    name = next;
  };
  const suggestions = [];
  const picks = [];
  const stopS = onIconSuggestion((v) => suggestions.push(v));
  const stopP = onIconPick((v) => picks.push(v));
  provideIconCatalog(() => CATALOG);
  const set = [];
  const suggested = [];
  s.pi.events.on("session-icon:set", (v) => set.push(v));
  s.pi.events.on("session-icon:suggest", (v) => suggested.push(v));
  const notes = [];
  const ctx = {
    hasUI: true,
    ui: { notify: (text, level) => notes.push([level, text]), setStatus: () => {}, setWidget: () => {} },
    sessionManager: { getBranch: () => [{ type: "message", message: { role: "user", content: "my cactus keeps dying" } }], getSessionId: () => "sid-9" },
    modelRegistry: fakeRegistry([{ provider: "opencode-go", id: "deepseek-v4.1-flash" }], {
      "opencode-go/deepseek-v4.1-flash": { stopReason: "stop", content: [{ type: "text", text: '{"name":"Cactus Winter Keeper","look":"drop","color":"blue"}' }] },
    }),
  };
  try {
    autoSessionName(s.pi);
    await s.commands.get("auto-name").handler("", ctx);
    assert.equal(name, "Cactus Winter Keeper");
    assert.deepEqual(set, [{ look: "drop", color: "blue", sessionId: "sid-9" }], "the footer takes it over the old look");
    assert.deepEqual(picks, [{ look: "drop", color: "blue", sessionId: "sid-9" }], "and Botsun gets it as a pick, not a suggestion");
    assert.deepEqual([suggestions, suggested], [[], []]);
    assert.deepEqual(notes.at(-1), ["info", "named Cactus Winter Keeper · icon: drop, blue"]);
  } finally {
    stopS();
    stopP();
    provideIconCatalog(null);
  }
});
