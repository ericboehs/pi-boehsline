import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { SessionManager } from "@earendil-works/pi-coding-agent";

process.env.PI_OWNER_NAME = "Eric";
delete process.env.PI_CANVAS;
delete process.env.PI_SUBAGENT_CHILD;
const ROOT = mkdtempSync(join(tmpdir(), "needs-you-root-"));
process.env.PI_CANVAS_ROOT = ROOT;
const health = createServer();
await new Promise((resolve) => health.listen(0, "127.0.0.1", resolve));
const PORT = health.address().port;
process.env.PI_CANVAS_PORT = String(PORT);

const canvas = await import("../extensions/canvas/index.ts");
const quiet = await import("../extensions/quiet/index.ts");
const failover = await import("../extensions/failover/index.ts");
const fixture = JSON.parse(readFileSync(new URL("./fixtures/needs-you.json", import.meta.url), "utf8"));
const STATE_KEY = Symbol.for("pi-boehsline.quiet");
const ATTENTION_EVENT = "quiet:attention";

health.on("request", (_req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ version: canvas.daemonVersion(), pid: process.pid }));
});

after(async () => {
  await new Promise((resolve) => health.close(resolve));
  rmSync(ROOT, { recursive: true, force: true });
});

let seq = 0;
function makePi({ branch, onAppend } = {}) {
  const handlers = new Map();
  const listeners = new Map();
  const tools = new Map();
  const emitted = [];
  const entries = [];
  const pi = {
    on(event, fn) {
      handlers.set(event, [...(handlers.get(event) ?? []), fn]);
      return () => handlers.set(event, (handlers.get(event) ?? []).filter((f) => f !== fn));
    },
    registerTool(tool) {
      tools.set(tool.name, tool);
    },
    registerCommand() {},
    registerShortcut() {},
    appendEntry(customType, data) {
      const entry = { type: "custom", customType, data };
      entries.push(entry);
      branch?.push(entry);
      onAppend?.(customType, data);
      return `e${entries.length}`;
    },
    getSessionName: () => "",
    getThinkingLevel: () => "off",
    getContextUsage: () => undefined,
    sendMessage() {},
    sendUserMessage() {},
    setModel: async () => true,
    events: {
      on(channel, fn) {
        const bucket = listeners.get(channel) ?? new Set();
        bucket.add(fn);
        listeners.set(channel, bucket);
        return () => bucket.delete(fn);
      },
      emit(channel, data) {
        emitted.push({ channel, data });
        for (const fn of [...(listeners.get(channel) ?? [])]) fn(data);
      },
    },
  };
  const fire = async (event, payload, ctx) => {
    const results = [];
    for (const fn of handlers.get(event) ?? []) results.push(await fn(payload, ctx));
    return results;
  };
  return { pi, fire, tools, emitted, entries, handlers };
}

function makeCtx({ sessionId, branch = [], notes, sessionManager } = {}) {
  return {
    cwd: "/tmp/work/proj",
    mode: "tui",
    hasUI: false,
    ui: { notify: (text, level) => notes.push([level, text]), getEditorText: () => "" },
    isIdle: () => true,
    hasPendingMessages: () => false,
    sessionManager: sessionManager ?? {
      getSessionId: () => sessionId,
      getHeader: () => null,
      getBranch: () => branch,
    },
    modelRegistry: { find: () => undefined, hasConfiguredAuth: () => false },
  };
}

async function mount({ sessionId = `s-${++seq}`, reason = "startup", branch = [], notes = [], sessionManager, canvasOn = true, quietOn = true } = {}) {
  const h = makePi({ branch });
  const ctx = makeCtx({ sessionId, branch, notes, sessionManager });
  if (canvasOn) canvas.default(h.pi);
  if (quietOn) quiet.default(h.pi);
  await h.fire("session_start", { type: "session_start", reason }, ctx);
  const sections = () => {
    try {
      return JSON.parse(readFileSync(join(ROOT, sessionId, "sections.json"), "utf8"));
    } catch {
      return [];
    }
  };
  const bodyOf = (sec) => JSON.parse(readFileSync(join(ROOT, sessionId, sec.file), "utf8"));
  return {
    ...h,
    ctx,
    notes,
    sessionId,
    sections,
    bodyOf,
    notify: (params) => h.tools.get("notify_user").execute("tc", params, undefined, undefined, ctx),
    canvasTool: h.tools.get("canvas"),
    state: () => globalThis[STATE_KEY],
    eventsOf: (channel, from = 0) => h.emitted.slice(from).filter((e) => e.channel === channel).map((e) => e.data),
    clearEvents: () => h.emitted.splice(0, h.emitted.length),
  };
}

const answerTail = 'If Eric answers in the chat, call canvas with this id and answered: "their words"; if it no longer matters, remove: true. This card is a note, not an approval.';

for (const c of fixture.notify) {
  test(`notify: ${c.name}`, async () => {
    const h = await mount();
    h.clearEvents();
    const result = await h.notify(c.call);
    const text = result.content[0].text;
    const list = h.sections();
    assert.equal(list.length, 1, "one card");
    const sec = list[0];
    assert.match(sec.id, /^needs-[0-9a-z]+$/);
    assert.equal(sec.title, c.section.title);
    assert.equal(sec.kind, "options");
    assert.equal(sec.file, `${sec.id}.options`);
    assert.equal(sec.needs, c.section.needs);
    assert.deepEqual(h.bodyOf(sec), c.body);
    assert.equal(h.entries.filter((e) => e.customType === "canvas-card").length, 1);
    assert.deepEqual(h.entries[0].data, { id: sec.id, kind: "options", title: c.section.title, needs: c.section.needs });

    const attention = h.state().attention;
    assert.deepEqual(attention, { kind: c.call.kind, text: c.call.text, at: attention.at, card: sec.id });
    assert.equal(typeof attention.at, "number");
    assert.equal("source" in attention, false);
    assert.deepEqual(h.eventsOf(ATTENTION_EVENT), [attention]);
    assert.equal(h.eventsOf("canvas:put").length, 1, "one canvas:put event");

    assert.deepEqual(h.notes, [["info", `Needs you (${c.call.kind}): ${c.call.text}`]]);
    assert.equal(
      text,
      `Notified Eric (${c.call.kind}): ${c.call.text} Card: ${sec.id}. ${answerTail}`,
    );
    assert.equal(text.includes('If Eric answers in the chat, call canvas with this id and answered: "their words"'), true, "the answer half names answered");
  });
}

for (const c of fixture.refused) {
  test(`refused: ${c.name}`, async () => {
    const h = await mount();
    h.clearEvents();
    const result = await h.notify(c.call);
    assert.match(result.content[0].text, /^notify_user:/);
    assert.equal(h.state().attention, null, "no attention");
    assert.deepEqual(h.eventsOf(ATTENTION_EVENT), []);
    assert.deepEqual(h.eventsOf("canvas:put"), []);
    assert.deepEqual(h.notes, []);
    assert.deepEqual(h.sections(), []);
    assert.equal(h.entries.length, 0);
  });
}

test("detail line breaks become spaces and 200 characters are accepted", async () => {
  const h = await mount();
  const detail = `Line one\nline two ${"x".repeat(200 - "Line one line two ".length)}`;
  assert.equal(detail.length, 200);
  const result = await h.notify({ kind: "ready", text: "Done", detail, replies: ["Great"] });
  const sec = h.sections()[0];
  assert.equal(result.content[0].text.includes(`Card: ${sec.id}.`), true);
  assert.equal(h.bodyOf(sec).caption, detail.replace(/\n/g, " "));
});

test("no canvas extension: no card, warning line, attention without card, after about 2 seconds", async () => {
  const h = await mount({ canvasOn: false });
  const started = Date.now();
  const result = await h.notify({ kind: "ready", text: "Try it" });
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 1_900 && elapsed < 4_000, `waited ${elapsed} ms`);
  assert.equal(result.content[0].text, "Notified Eric (ready): Try it");
  assert.deepEqual(h.notes, [["warning", "Needs you (ready): Try it"]]);
  assert.deepEqual(h.state().attention, { kind: "ready", text: "Try it", at: h.state().attention.at });
});

test("canvas throws: no card, warning line, attention without card", async () => {
  const h = await mount({ canvasOn: false });
  h.pi.events.on("canvas:put", (p) => p.reply?.(new Error("canvas broke")));
  const result = await h.notify({ kind: "failed", text: "Broke" });
  assert.equal(result.content[0].text, "Notified Eric (failed): Broke");
  assert.deepEqual(h.notes, [["warning", "Needs you (failed): Broke"]]);
  assert.deepEqual(h.state().attention, { kind: "failed", text: "Broke", at: h.state().attention.at });
});

test("canvas answers after 2 seconds: ignored", async () => {
  const h = await mount({ canvasOn: false });
  h.pi.events.on("canvas:put", (p) => {
    const timer = setTimeout(() => p.reply?.(null, { details: { id: "needs-late" } }), 2_300);
    timer.unref?.();
  });
  const started = Date.now();
  const result = await h.notify({ kind: "blocked", text: "Waiting" });
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 1_900 && elapsed < 2_300, `waited ${elapsed} ms`);
  assert.equal(result.content[0].text, "Notified Eric (blocked): Waiting");
  assert.equal(h.state().attention.card, undefined);
  assert.deepEqual(h.notes, [["warning", "Needs you (blocked): Waiting"]]);
});

test("two calls with the same words make two cards, and the first is over", async () => {
  const h = await mount();
  const first = await h.notify({ kind: "decision", text: "Install the relay?", replies: ["Yes", "No"] });
  const second = await h.notify({ kind: "decision", text: "Install the relay?", replies: ["Yes", "No"] });
  const list = h.sections();
  assert.equal(list.length, 2, "nothing is removed");
  assert.notEqual(list[0].id, list[1].id);
  assert.equal(list[0].over, true);
  assert.equal("over" in list[1], false);
  assert.equal(list[0].needs, "decision");
  assert.equal(list[1].needs, "decision");
  const id1 = list[0].id;
  const id2 = list[1].id;
  assert.match(first.content[0].text, new RegExp(`Card: ${id1}\\. ${answerTail.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`));
  assert.match(second.content[0].text, new RegExp(`Card: ${id2}\\. It replaced your earlier question "Install the relay\\?"\\. If you still need that answer too, ask both in one card\\.`));
  assert.equal(h.state().attention.card, id2);
  assert.equal(h.entries.filter((e) => e.customType === "canvas-card").length, 2);
});

test("the canvas tool cannot set needs or over; normalizeOptions allows 0 to 3 with needs", async () => {
  assert.equal(JSON.parse(canvas.normalizeOptions({ question: "Q", options: [] }, "decision")).options.length, 0);
  assert.throws(() => canvas.normalizeOptions({ needs: "ready", question: "Q", options: [] }), /at least two/, "a body can't set the kind");
  assert.equal(JSON.parse(canvas.normalizeOptions({ options: ["A", "B", "C"] }, "ready")).options.length, 3);
  assert.throws(() => canvas.normalizeOptions({ options: ["A", "B", "C", "D"] }, "ready"), /at most 3/);
  assert.throws(() => canvas.normalizeOptions({ options: ["only"] }), /at least two/);

  const h = await mount();
  await h.canvasTool.execute("tc", {
    id: "plain-options",
    kind: "options",
    title: "Plain",
    body: JSON.stringify({ question: "Pick", options: ["A", "B"] }),
    needs: "decision",
    over: true,
  }, undefined, undefined, h.ctx);
  const sec = h.sections().find((s) => s.id === "plain-options");
  assert.ok(sec);
  assert.equal("needs" in sec, false);
  assert.equal("over" in sec, false);
  assert.deepEqual(h.bodyOf(sec).options.map((o) => o.label), ["A", "B"]);
});

test("canvas:put with needs sets it, and a new one closes the older needs entry in the same write", async () => {
  const h = await mount();
  await new Promise((resolve, reject) => {
    h.pi.events.emit("canvas:put", {
      params: { id: "needs-one", title: "One", kind: "options", needs: "ready", thread: true, body: JSON.stringify({ question: "One", options: [] }) },
      ctx: h.ctx,
      reply: (e, r) => (e ? reject(e) : resolve(r)),
    });
  });
  const res = await new Promise((resolve, reject) => {
    h.pi.events.emit("canvas:put", {
      params: { id: "needs-two", title: "Two", kind: "options", needs: "failed", thread: true, body: JSON.stringify({ question: "Two", options: [] }) },
      ctx: h.ctx,
      reply: (e, r) => (e ? reject(e) : resolve(r)),
    });
  });
  assert.deepEqual(res.details.replaced, ["One"]);
  const list = h.sections();
  assert.equal(list.find((s) => s.id === "needs-one").over, true);
  assert.equal("over" in list.find((s) => s.id === "needs-two"), false);
});

test("removing a needs card emits quiet:done and quiet clears only its matching attention", async () => {
  const h = await mount();
  const result = await h.notify({ kind: "decision", text: "Remove me?" });
  const id = h.state().attention.card;
  assert.match(result.content[0].text, new RegExp(`Card: ${id}`));
  h.clearEvents();
  await h.canvasTool.execute("tc", { id, remove: true }, undefined, undefined, h.ctx);
  assert.deepEqual(h.eventsOf("quiet:done"), [{ card: id }]);
  assert.equal(h.state().attention, null);
  assert.deepEqual(h.eventsOf(ATTENTION_EVENT), [null]);

  await h.notify({ kind: "ready", text: "Keep me" });
  const keep = h.state().attention.card;
  h.clearEvents();
  await h.canvasTool.execute("tc", { id: "plain", kind: "markdown", title: "P", body: "x", remove: false }, undefined, undefined, h.ctx);
  await h.canvasTool.execute("tc", { id: "needs-not-it", kind: "options", title: "Other", body: JSON.stringify({ question: "Other", options: ["A", "B"] }), remove: true }, undefined, undefined, h.ctx);
  assert.equal(h.state().attention.card, keep, "a different removal leaves it");
});

test("failover raises a blocked card and attention with its id", async () => {
  const h = await mount();
  const branch = [];
  const ctx = makeCtx({ sessionId: h.sessionId, branch, notes: h.notes });
  const failoverPi = makePi({ branch });
  const failoverHandlers = new Map();
  const listeners = new Map();
  failoverPi.pi.on = (event, fn) => {
    failoverHandlers.set(event, [...(failoverHandlers.get(event) ?? []), fn]);
  };
  failoverPi.pi.events = {
    on(channel, fn) {
      const bucket = listeners.get(channel) ?? new Set();
      bucket.add(fn);
      listeners.set(channel, bucket);
      return () => bucket.delete(fn);
    },
    emit(channel, data) {
      h.pi.events.emit(channel, data);
      for (const fn of []) fn(data);
    },
  };
  const fireFailover = async (event, payload) => {
    for (const fn of failoverHandlers.get(event) ?? []) await fn(payload, ctx);
  };
  failover.default(failoverPi.pi, {
    now: () => Date.parse("2026-11-07T12:00:00Z"),
    setTimeout: (fn) => setTimeout(fn, 0),
    clearTimeout: (id) => clearTimeout(id),
    readUsageCache: () => ({}),
    readSettings: () => ({ enabled: true, chain: ["anthropic/claude-sonnet-4-5"], maxSwitches: 3 }),
    configMtimeMs: () => 1,
  });
  const entry = {
    type: "message",
    id: "m1",
    message: {
      role: "assistant",
      content: [],
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      stopReason: "error",
      errorMessage: "GoUsageLimitError: weekly usage limit reached",
    },
  };
  branch.push(entry);
  h.clearEvents();
  await fireFailover("agent_settled", { type: "agent_settled", aborted: false });
  const puts = h.eventsOf("canvas:put");
  assert.equal(puts.length, 1);
  assert.equal(puts[0].params.kind, "options");
  assert.equal(puts[0].params.needs, "blocked");
  assert.match(puts[0].params.title, /no model is left/);
  const sec = h.sections().find((s) => s.needs === "blocked");
  assert.ok(sec);
  assert.equal(h.state().attention.card, sec.id);
  assert.equal(h.state().attention.kind, "blocked");
  assert.deepEqual(h.notes.at(-1), ["info", `Needs you (blocked): ${puts[0].params.title}`]);
});

test("/reload keeps the old card and closes it when a new needs card is posted", async () => {
  const sessionId = `reload-${++seq}`;
  const branch = [];
  const first = await mount({ sessionId, branch });
  const r1 = await first.notify({ kind: "decision", text: "Install the relay?" });
  const id1 = first.sections()[0].id;
  assert.match(r1.content[0].text, new RegExp(`Card: ${id1}`));

  const second = await mount({ sessionId, branch, reason: "reload" });
  const r2 = await second.notify({ kind: "decision", text: "Install the relay?" });
  const list = second.sections();
  assert.equal(list.length, 2);
  const old = list.find((s) => s.id === id1);
  const fresh = list.find((s) => s.id !== id1);
  assert.equal(old.over, true);
  assert.match(r2.content[0].text, new RegExp(`Card: ${fresh.id}\\. It replaced your earlier question`));
  assert.equal(second.state().attention.card, fresh.id);
});

test("a real transcript keeps canvas-card between the tool call and its result and out of model context", async () => {
  const dir = mkdtempSync(join(tmpdir(), "needs-you-transcript-"));
  try {
    const sm = SessionManager.create(dir, dir);
    sm.appendMessage({ role: "user", content: "ask me", timestamp: 1 });
    sm.appendMessage({
      role: "assistant",
      provider: "test",
      model: "m",
      content: [{ type: "toolCall", id: "call1", name: "notify_user", arguments: { kind: "decision", text: "Install the relay?" } }],
      timestamp: 2,
    });
    const h = await mount({
      sessionId: sm.getSessionId(),
      sessionManager: sm,
      canvasOn: true,
      quietOn: true,
    });
    h.pi.appendEntry = (customType, data) => sm.appendCustomEntry(customType, data);
    await h.notify({ kind: "decision", text: "Install the relay?", replies: ["Yes", "No"] });
    sm.appendMessage({ role: "toolResult", toolCallId: "call1", toolName: "notify_user", isError: false, content: [{ type: "text", text: "ok" }], timestamp: 3 });
    const reopened = SessionManager.open(sm.getSessionFile(), dir);
    const entries = reopened.getBranch();
    const types = entries.map((e) => e.type === "message" ? `${e.type}:${e.message.role}:${e.message.content?.[0]?.type ?? "text"}` : `${e.type}:${e.customType}`);
    assert.deepEqual(types, ["message:user:text", "message:assistant:toolCall", "custom:canvas-card", "message:toolResult:text"]);
    const card = entries[2].data;
    assert.equal(card.kind, "options");
    assert.equal(card.needs, "decision");
    const context = reopened.buildSessionContext();
    assert.equal(context.messages.length, 3);
    const serialized = JSON.stringify(context);
    assert.equal(serialized.includes("canvas-card"), false);
    assert.equal(serialized.includes(card.id), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("source: approval-guardian, op-broker and the image proxy never read needs, over or a decision", () => {
  const files = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, name.name);
      if (name.isDirectory()) walk(p);
      else if (/\.(ts|mjs|js)$/.test(name.name)) files.push(p);
    }
  };
  walk(fileURLToPath(new URL("../packages/approval-guardian/src", import.meta.url)));
  walk(fileURLToPath(new URL("../extensions/opt-in/op-broker", import.meta.url)));
  files.push(fileURLToPath(new URL("../extensions/canvas/image-proxy.mjs", import.meta.url)));
  const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
  const bad = [
    /\.(needs|over|decided)\b/,
    /\[\s*["'](needs|over|decided)["']\s*\]/,
    /\b(needs|over|decided)\s*:/,
    /\.decisions\b/,
    /["']decisions["']/,
    /device\/cards/,
    /sections\.json/,
    /canvas:put/,
    /quiet:done/,
  ];
  for (const file of files) {
    const src = strip(readFileSync(file, "utf8"));
    for (const re of bad) assert.doesNotMatch(src, re, `${file} matches ${re}`);
  }
});
