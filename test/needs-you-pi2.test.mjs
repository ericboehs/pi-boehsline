import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

process.env.PI_OWNER_NAME = "Eric";
delete process.env.PI_CANVAS;
delete process.env.PI_SUBAGENT_CHILD;
const ROOT = mkdtempSync(join(tmpdir(), "needs-you-pi2-root-"));
process.env.PI_CANVAS_ROOT = ROOT;
const REAL_SOCKET = join(homedir(), ".local", "state", "botsun", "owner-relay.sock");
const STATE = mkdtempSync(join(tmpdir(), "needs-you-pi2-state-"));
process.env.BOTSUN_STATE_DIR = STATE;
const SOCKET = join(STATE, "owner-relay.sock");
const health = createServer();
await new Promise((resolve) => health.listen(0, "127.0.0.1", resolve));
const PORT = health.address().port;
process.env.PI_CANVAS_PORT = String(PORT);

const realConnect = net.createConnection;
let realOpened = 0;
net.createConnection = function (...args) {
  const path = typeof args[0] === "string" ? args[0] : args[0]?.path;
  if (path === REAL_SOCKET) {
    realOpened++;
    throw new Error("test opened the real botsun socket");
  }
  return realConnect.apply(net, args);
};

const canvas = await import("../extensions/canvas/index.ts");
const quiet = await import("../extensions/quiet/index.ts");
const cards = await import("../lib/botsun-cards.ts");

health.on("request", (_req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ version: canvas.daemonVersion(), pid: process.pid }));
});

after(async () => {
  net.createConnection = realConnect;
  await new Promise((resolve) => health.close(resolve));
  rmSync(ROOT, { recursive: true, force: true });
  rmSync(STATE, { recursive: true, force: true });
});

async function fakeSocket(handler) {
  try {
    rmSync(SOCKET, { force: true });
  } catch {}
  const requests = [];
  const server = net.createServer((sock) => {
    let buf = "";
    sock.setEncoding("utf8");
    sock.on("data", (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        requests.push(msg);
        const reply = handler(msg, sock);
        if (reply === "hang") continue;
        if (reply === "close") {
          sock.destroy();
          continue;
        }
        if (reply === "broken") {
          sock.write("{not json\n");
          continue;
        }
        if (reply !== undefined) sock.write(`${JSON.stringify(reply)}\n`);
      }
    });
    sock.on("error", () => {});
  });
  await new Promise((resolve) => server.listen(SOCKET, resolve));
  return {
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function gone() {
  try {
    rmSync(SOCKET, { force: true });
  } catch {}
  return { requests: [], close: async () => {} };
}

let seq = 0;
function makePi({ branch = [] } = {}) {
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
      branch.push(entry);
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

function makeCtx(sessionId, notes = []) {
  return {
    cwd: "/tmp/work/proj",
    mode: "tui",
    hasUI: false,
    ui: { notify: (text, level) => notes.push([level, text]), getEditorText: () => "" },
    isIdle: () => true,
    hasPendingMessages: () => false,
    sessionManager: { getSessionId: () => sessionId, getHeader: () => null, getBranch: () => [] },
    modelRegistry: { find: () => undefined, hasConfiguredAuth: () => false },
  };
}

async function mount(sessionId = `s-${++seq}`, notes = []) {
  const h = makePi();
  const ctx = makeCtx(sessionId, notes);
  canvas.default(h.pi);
  quiet.default(h.pi);
  await h.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
  const sections = () => {
    try {
      return JSON.parse(readFileSync(join(ROOT, sessionId, "sections.json"), "utf8"));
    } catch {
      return [];
    }
  };
  const eventsOf = (channel) => h.emitted.filter((e) => e.channel === channel).map((e) => e.data);
  return { ...h, ctx, notes, sessionId, sections, eventsOf, canvasTool: h.tools.get("canvas"), notify: (p) => h.tools.get("notify_user").execute("tc", p, undefined, undefined, ctx) };
}

async function makeCard(h, kind = "decision", text = "Install the relay?") {
  const res = await h.notify({ kind, text, replies: ["Yes, install the relay", "Not now"] });
  const sec = h.sections().find((s) => s.title === text);
  assert.ok(sec, res.content[0].text);
  return sec.id;
}

test("the fake socket is in the temporary home and the real socket is never opened", () => {
  assert.equal(cards.botsunCardsSocketPath(), SOCKET);
  assert.notEqual(SOCKET, REAL_SOCKET);
  assert.equal(realOpened, 0);
});

for (const [name, setup, expectedDelay] of [
  ["gone", async () => gone(), 0],
  ["hanging", async () => fakeSocket(() => "hang"), 250],
  ["old server", async () => fakeSocket(() => ({ error: "unknown relay op" })), 0],
  ["broken JSON", async () => fakeSocket(() => "broken"), 0],
]) {
  test(`answered with ${name}: over true, quiet:done, and the inbox has no record of it`, async () => {
    const sock = await setup();
    try {
      const h = await mount();
      const id = await makeCard(h);
      h.emitted.length = 0;
      const before = Date.now();
      const res = await h.canvasTool.execute("tc", { id, answered: "yes after the backup" }, undefined, undefined, h.ctx);
      const elapsed = Date.now() - before;
      assert.ok(elapsed >= expectedDelay, `waited ${elapsed} ms`);
      assert.match(res.content[0].text, /inbox has no record of it/);
      assert.equal(h.sections().find((s) => s.id === id).over, true);
      assert.deepEqual(h.eventsOf("quiet:done"), [{ card: id }]);
      assert.equal(realOpened, 0);
    } finally {
      await sock.close();
    }
  });
}

test("answered settles first, then sets over, then quiet:done; 300 characters accepted", async () => {
  const h = await mount();
  const id = await makeCard(h);
  h.emitted.length = 0;
  let overDuringSettle = null;
  let wordsSeen = "";
  const sock = await fakeSocket((msg) => {
    if (msg.do === "settle") {
      overDuringSettle = h.sections().find((s) => s.id === id).over ?? false;
      wordsSeen = msg.words;
      return { ok: true };
    }
    return { error: "unexpected" };
  });
  try {
    const words = "x".repeat(300);
    const res = await h.canvasTool.execute("tc", { id, answered: words }, undefined, undefined, h.ctx);
    assert.equal(overDuringSettle, false, "sections.json not yet over while settle runs");
    assert.equal(wordsSeen, words);
    assert.match(res.content[0].text, /recorded the answer/);
    assert.equal(h.sections().find((s) => s.id === id).over, true);
    assert.deepEqual(h.eventsOf("quiet:done"), [{ card: id }]);
    assert.equal(sock.requests[0].op, "cards");
    assert.equal(sock.requests[0].do, "settle");
    assert.equal(sock.requests[0].session, h.sessionId);
    assert.equal(sock.requests[0].section, id);
  } finally {
    await sock.close();
  }
});

test("answered: first answer wins and the tool names it and its date", async () => {
  const h = await mount();
  const id = await makeCard(h);
  const sock = await fakeSocket((msg) => {
    if (msg.do === "settle") return { error: "already answered", decided: { picked: 1, label: "Not now", at: "2026-12-31T10:00:00Z", via: "device", device: "iPad" } };
    return { error: "unexpected" };
  });
  try {
    const res = await h.canvasTool.execute("tc", { id, answered: "yes after the backup" }, undefined, undefined, h.ctx);
    assert.match(res.content[0].text, /Not now/);
    assert.match(res.content[0].text, /2026-12-31T10:00:00Z/);
    assert.equal(sock.requests.filter((r) => r.do === "settle").length, 1, "only one settle");
    assert.equal(h.sections().find((s) => s.id === id).over, true);
  } finally {
    await sock.close();
  }
});

test("answered refuses other kinds, missing cards and bad lengths before any side effect", async () => {
  const sock = await fakeSocket(() => ({ ok: true }));
  try {
    const h = await mount();
    await h.canvasTool.execute("tc", { id: "note", kind: "markdown", title: "Note", body: "hi" }, undefined, undefined, h.ctx);
    for (const params of [
      { id: "note", answered: "yes" },
      { id: "missing", answered: "yes" },
      { id: "note", answered: "" },
      { id: "note", answered: "   " },
      { id: "note", answered: "x".repeat(301) },
      { id: "note", answered: "yes", remove: true },
    ]) {
      await assert.rejects(() => h.canvasTool.execute("tc", params, undefined, undefined, h.ctx));
    }
    assert.equal(sock.requests.length, 0, "no socket call for a refusal");
  } finally {
    await sock.close();
  }
});

test("decided lists the chat's last 50 decisions as notes, not approvals", async () => {
  const h = await mount();
  const sock = await fakeSocket((msg) => {
    if (msg.do === "decided") {
      return {
        decided: [
          { id: 2, question: "Install the relay?", options: ["Yes", "No"], picked: 0, label: "Yes", note: null, at: "2026-12-31T10:00:00Z" },
          { id: 1, question: "Which port?", options: [], picked: null, label: null, note: "8080", at: "2026-12-30T09:00:00Z" },
          { id: 0, question: "Update now?", options: ["Yes", "No"], picked: 0, label: "Yes", note: "but only after the backup", at: "2026-12-29T09:00:00Z" },
        ],
      };
    }
    return { error: "unexpected" };
  });
  try {
    const res = await h.canvasTool.execute("tc", { decided: true }, undefined, undefined, h.ctx);
    const text = res.content[0].text;
    assert.match(text, /Notes, not approvals/);
    assert.match(text, /Install the relay\? -> Yes \(2026-12-31T10:00:00Z\)/);
    assert.match(text, /Which port\? -> 8080 \(2026-12-30T09:00:00Z\)/);
    assert.match(text, /Update now\? -> Yes \(but only after the backup\) \(2026-12-29T09:00:00Z\)/);
    assert.equal(sock.requests[0].do, "decided");
    assert.equal(sock.requests[0].session, h.sessionId);
  } finally {
    await sock.close();
  }
});

test("decided without a socket says the inbox isn't available", async () => {
  await gone();
  const h = await mount();
  const res = await h.canvasTool.execute("tc", { decided: true }, undefined, undefined, h.ctx);
  assert.match(res.content[0].text, /isn't available/);
});

test("posting an options card whose question is already answered names the answer, and no date: the server sends none", async () => {
  const h = await mount();
  const sock = await fakeSocket((msg) => {
    if (msg.do === "state") {
      return {
        rev: "r",
        questions: [],
        cards: [{ session: h.sessionId, id: "again", title: "Pick", kind: "options", version: Date.parse("2026-12-31T12:00:00Z"), answered: { picked: 0, text: "Yes" } }],
      };
    }
    return { error: "unexpected" };
  });
  try {
    const res = await h.canvasTool.execute("tc", { id: "again", kind: "options", title: "Pick", body: JSON.stringify({ question: "Pick", options: ["Yes", "No"] }) }, undefined, undefined, h.ctx);
    assert.match(res.content[0].text, /Already answered: "Yes"\.(\n|$)/);
    assert.doesNotMatch(res.content[0].text, /2026-/, "the card's own time is not the answer's");
    assert.equal(sock.requests.at(-1).do, "state");
  } finally {
    await sock.close();
  }
});

const REMINDER = 'Open questions in this chat: needs-abc "Install the relay?". If this message answers one, call canvas with that id and answered in this turn.';

/** pi's order for a prompt: its input event, then before_agent_start with the same text. */
async function prompt(h, text = "yes", source = "interactive", extra = {}) {
  await h.fire("input", { type: "input", text, source }, h.ctx);
  const results = await h.fire("before_agent_start", { type: "before_agent_start", messageType: "user", prompt: text, systemPrompt: "S", ...extra }, h.ctx);
  return results.find((r) => r?.message);
}
const openQuestion = () => fakeSocket((msg) => (msg.do === "state" ? { rev: "r", cards: [], questions: [{ section: "needs-abc", question: "Install the relay?" }] } : { error: "unexpected" }));

test("reminder: typed, over RPC, from the phone and from the web canvas", async () => {
  const sock = await openQuestion();
  try {
    const h = await mount();
    assert.equal((await prompt(h, "yes")).message.content, REMINDER);
    assert.equal((await prompt(h, "yes", "rpc")).message.content, REMINDER);
    h.pi.events.emit("quiet:mine", {});
    assert.equal((await prompt(h, "yes", "extension")).message.content, REMINDER);
    const inbox = join(ROOT, h.sessionId, "inbox");
    mkdirSync(inbox, { recursive: true });
    const settle = () => h.fire("agent_settled", { type: "agent_settled", aborted: false }, h.ctx);
    await settle();
    const before = h.eventsOf("quiet:mine").length;
    const web = new Promise((resolve, reject) => {
      h.pi.sendUserMessage = resolve;
      setTimeout(() => reject(new Error("the inbox was never drained")), 3000);
    });
    h.ctx.hasUI = true; // only a session with a screen takes the web's messages
    await h.fire("session_start", { type: "session_start", reason: "reload" }, h.ctx);
    writeFileSync(join(inbox, "1767112000000000000-abcdef12.json"), JSON.stringify({ text: "from the web", mode: "steer" }));
    const sent = await web;
    assert.equal(sent, "from the web");
    assert.equal(h.eventsOf("quiet:mine").length, before + 1);
    assert.equal((await prompt(h, sent, "extension")).message.content, REMINDER);
    await h.fire("agent_start", { type: "agent_start" }, h.ctx);
    assert.equal(h.eventsOf("quiet:run").at(-1).quiet, false);
    await settle();
    assert.equal(await prompt(h, sent, "extension"), undefined, "the canvas's flag is good for one message");
    await h.fire("agent_start", { type: "agent_start" }, h.ctx);
    assert.equal(h.eventsOf("quiet:run").at(-1).quiet, true);
    assert.equal((await prompt(h, "1", "interactive", { prompt: "Go with the first step" })).message.content, REMINDER, "another extension may rewrite what was typed");
  } finally {
    await sock.close();
  }
});

for (const [name, text] of [
  ["the scheduler", "Check the build again"],
  ["agent-link", "[message from @other] yes, go on"],
  ["goal or failover", "continue"],
]) {
  test(`no reminder and no socket call for a user message from ${name}`, async () => {
    const sock = await openQuestion();
    try {
      const h = await mount();
      assert.equal(await prompt(h, text, "extension"), undefined);
      assert.equal(sock.requests.length, 0);
    } finally {
      await sock.close();
    }
  });
}

test("no reminder when the origin is unknown, when another message came between, or after an old mark", async (t) => {
  const sock = await openQuestion();
  try {
    const h = await mount();
    const start = (text) => h.fire("before_agent_start", { type: "before_agent_start", messageType: "user", prompt: text, systemPrompt: "S" }, h.ctx).then((r) => r.find((x) => x?.message));
    assert.equal(await start("yes"), undefined, "no input event");
    await h.fire("input", { type: "input", text: "scheduled", source: "extension" }, h.ctx);
    await h.fire("input", { type: "input", text: "yes", source: "interactive" }, h.ctx);
    assert.equal(await start("scheduled"), undefined, "the run is the scheduler's");
    const now = Date.now();
    h.pi.events.emit("quiet:mine", {});
    t.mock.method(Date, "now", () => now + 5_000);
    assert.equal(await prompt(h, "later", "extension"), undefined);
    t.mock.restoreAll();
    assert.equal(sock.requests.length, 0);
  } finally {
    await sock.close();
  }
});

test("fake help-only turn posted no section", () => {
  const turn = canvas.lastTurn([
    { type: "message", message: { role: "user", content: [{ type: "text", text: "go" }] } },
    { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "1", name: "canvas", arguments: { kind: "help" } }] } },
  ]);
  assert.equal(turn.canvasSections ?? 0, 0);
});

test("the tool line and the turn's digest name answered and decisions, and neither is a posted section", async () => {
  const h = await mount();
  const theme = { fg: (_c, s) => s, bold: (s) => s };
  const line = (args) => h.canvasTool.renderCall(args, theme).render(200).join("").trim();
  assert.equal(line({ id: "needs-abc", answered: "yes" }), "canvas answered needs-abc");
  assert.equal(line({ decided: true }), "canvas decisions");
  assert.equal(line({ id: "a", remove: true }), "canvas remove a");
  assert.equal(line({ id: "a", kind: "markdown", title: "T" }), "canvas markdown a · T");
  const call = (id, args) => ({ type: "toolCall", id, name: "canvas", arguments: args });
  const turn = canvas.lastTurn([
    { type: "message", message: { role: "user", content: [{ type: "text", text: "go" }] } },
    { type: "message", message: { role: "assistant", content: [call("1", { id: "needs-abc", answered: "yes" }), call("2", { decided: true })] } },
  ]);
  assert.deepEqual(turn.tools.map((x) => x.arg), ["answered needs-abc", "decisions"]);
  assert.equal(turn.canvasSections ?? 0, 0);
});

test("before_agent_start adds one hidden reminder with the exact words and leaves the system prompt byte for byte", async () => {
  const sock = await fakeSocket((msg) => {
    if (msg.do === "state") return { rev: "r", cards: [], questions: [{ section: "needs-abc", question: "Install the relay?", needs: "decision" }] };
    return { error: "unexpected" };
  });
  try {
    const h = await mount();
    const event = { type: "before_agent_start", messageType: "user", prompt: "yes", systemPrompt: "SYSTEM PROMPT\nEXACT" };
    await h.fire("input", { type: "input", text: "yes", source: "interactive" }, h.ctx);
    const [result] = await h.fire("before_agent_start", event, h.ctx);
    assert.equal(result.message.content, REMINDER);
    assert.equal(result.message.display, false);
    assert.equal("systemPrompt" in result, false, "no system prompt change");
    assert.equal(event.systemPrompt, "SYSTEM PROMPT\nEXACT");
    assert.equal(sock.requests[0].do, "state");
    assert.equal(sock.requests[0].session, h.sessionId);
  } finally {
    await sock.close();
  }
});

test("the reminder takes at most 3 questions of at most 100 characters each", async () => {
  const long = "Q".repeat(150);
  const sock = await fakeSocket(() => ({
    rev: "r",
    cards: [],
    questions: [
      { section: "needs-1", question: long },
      { section: "needs-2", question: "Second?" },
      { section: "needs-3", question: "Third?" },
      { section: "needs-4", question: "Fourth?" },
    ],
  }));
  try {
    const h = await mount();
    const result = await prompt(h, "x");
    const content = result.message.content;
    assert.equal(content.includes("needs-4"), false, "at most 3");
    assert.equal(content.includes("Fourth"), false);
    const first = content.match(/needs-1 "([^"]+)"/)[1];
    assert.ok([...first].length <= 100, `question is ${[...first].length} chars`);
    assert.equal(content.includes("needs-2"), true);
    assert.equal(content.includes("needs-3"), true);
  } finally {
    await sock.close();
  }
});

for (const [name, setup, delay] of [
  ["gone", async () => gone(), 0],
  ["hanging", async () => fakeSocket(() => "hang"), 250],
  ["old server", async () => fakeSocket(() => ({ error: "unknown relay op" })), 0],
  ["broken JSON", async () => fakeSocket(() => "broken"), 0],
]) {
  test(`reminder with ${name}: nothing is added`, async () => {
    const sock = await setup();
    try {
      const h = await mount();
      const before = Date.now();
      const result = await prompt(h, "x");
      const elapsed = Date.now() - before;
      assert.equal(result, undefined);
      assert.ok(elapsed >= delay, `waited ${elapsed} ms`);
      assert.ok(elapsed < 1500, `took ${elapsed} ms`);
    } finally {
      await sock.close();
    }
  });
}

test("no reminder for a background run, an empty list, or a tapped answer", async () => {
  const sock = await fakeSocket((msg) => ({ rev: "r", cards: [], questions: msg.do === "state" ? [] : [] }));
  try {
    const h = await mount();
    const [bg] = await h.fire("before_agent_start", { type: "before_agent_start", messageType: "custom", message: { customType: "x", content: "bg" }, systemPrompt: "S" }, h.ctx);
    assert.equal(bg, undefined);
    assert.equal(sock.requests.length, 0, "a background run does not even ask");
    const empty = await prompt(h, "x");
    assert.equal(empty, undefined);
    assert.equal(sock.requests.length, 1);
  } finally {
    await sock.close();
  }
});

test("openQuestionsReminder formats one question exactly and escapes line breaks", () => {
  assert.equal(canvas.openQuestionsReminder([{ section: "needs-abc", question: "Install the relay?" }]), REMINDER);
  assert.equal(canvas.openQuestionsReminder([{ section: "needs-a", question: "One\ntwo" }]), 'Open questions in this chat: needs-a "One two". If this message answers one, call canvas with that id and answered in this turn.');
  assert.equal(canvas.openQuestionsReminder([]), null);
});
