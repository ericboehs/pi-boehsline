// The extension across hosts: routing by name@host, the merged list, the origin
// tag, and a remote ask answered from here. The fake ssh runs the real relay
// against a second HOME; a stub pi stands in for the session.
//   node --test test/cross-host.mjs
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { makeFakeSsh } from "./fake-ssh.mjs";

const base = mkdtempSync(path.join(tmpdir(), "al-cross-"));
const home = path.join(base, "local");
const remoteHome = path.join(base, "remote");
const emptyHome = path.join(base, "empty");
const localRuntime = path.join(home, "run");
const remoteRuntime = path.join(remoteHome, "run");
const emptyRuntime = path.join(emptyHome, "run");
const LOCAL_REG = path.join(home, ".claude", "sessions");
const REMOTE_REG = path.join(remoteHome, ".claude", "sessions");
const REMOTE_SOCKS = path.join(remoteRuntime, "sessions");
for (const dir of [localRuntime, LOCAL_REG, REMOTE_REG, REMOTE_SOCKS, emptyRuntime, path.join(emptyHome, ".claude", "sessions"), path.join(remoteHome, ".config", "pi-agent-link"), path.join(emptyHome, ".config", "pi-agent-link")]) mkdirSync(dir, { recursive: true });
writeFileSync(path.join(remoteHome, ".config", "pi-agent-link", "hosts.json"), JSON.stringify({ self: "devbox", hosts: {} }));
writeFileSync(path.join(emptyHome, ".config", "pi-agent-link", "hosts.json"), JSON.stringify({ self: "emptybox", hosts: {} }));

const ssh = makeFakeSsh(base);
const relay = path.join(import.meta.dirname, "..", "bin", "pi-agent-link-relay");
const hostsFile = path.join(base, "hosts.json");
const writeHosts = (body) => writeFileSync(hostsFile, JSON.stringify(body));
writeHosts({ self: "alpha", hosts: { devbox: { ssh: "user@devbox.example.com" }, emptybox: { ssh: "emptybox" }, downbox: { ssh: "downbox" } } });

Object.assign(process.env, {
  HOME: home,
  XDG_RUNTIME_DIR: localRuntime,
  XDG_CACHE_HOME: path.join(home, ".cache"),
  PI_AGENT_LINK_HOSTS: hostsFile,
  PI_AGENT_LINK_SSH: ssh,
  PI_AGENT_LINK_ACK_WAIT_MS: "500",
  FAKE_SSH_LOG: path.join(base, "ssh.log"),
  FAKE_NODE: process.execPath,
  FAKE_RELAY: relay,
  FAKE_REMOTE_HOME: remoteHome,
  FAKE_REMOTE_RUNTIME: remoteRuntime,
  FAKE_EMPTY_HOME: emptyHome,
  FAKE_EMPTY_RUNTIME: emptyRuntime,
});
writeFileSync(process.env.FAKE_SSH_LOG, "");
delete process.env.PI_SUBAGENT_CHILD;

const P = await import("../claude-protocol.ts");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return true; await sleep(10); }
  return false;
}

const servers = [];
/** A session on the remote host: registered there, so only a relay can see it. */
async function remotePeer({ pid, name, status = "idle", entrypoint = "pi", onFrame }) {
  const sock = path.join(REMOTE_SOCKS, `${pid}.sock`);
  const frames = [];
  const reloads = [];
  servers.push(await P.bindSocket(sock, (frame) => {
    frames.push(frame);
    if (frame.type === "user") onFrame?.(frame);
    if (frame.type === "control" && frame.action === "reload") {
      reloads.push(frame);
      void P.sendFrame(frame.from.slice(4), { type: "control", action: "reload_result", req_id: frame.req_id, status: "reloaded" });
    }
  }));
  writeFileSync(path.join(REMOTE_REG, `${pid}.json`), JSON.stringify({
    pid, name, cwd: "/srv/app", status, startedAt: pid, entrypoint, sessionId: `s-${pid}`, messagingSocketPath: sock,
  }));
  return { name, sock, from: `uds:${sock}`, frames, reloads };
}

const answer = (peer, frame) => {
  const to = frame.from.slice(4);
  void P.sendFrame(to, P.receiptFrame({ status: "delivered", ack: "conversation", origMsgId: frame.msg_id, from: peer.from })).catch(() => {});
  void P.sendFrame(to, P.receiptFrame({ status: "in_conversation", origMsgId: frame.msg_id, from: peer.from })).catch(() => {});
  if (String(frame.message?.content ?? "").includes('from-mode="ask"')) {
    setTimeout(() => void P.sendToClaude({
      sock: to, body: "PONG-42", from: peer.from, fromName: peer.name, fromMode: "reply", hops: 1,
    }).catch(() => {}), 20);
  }
};

const worker = await remotePeer({ pid: 7101, name: "worker", onFrame: (frame) => answer(worker, frame) });
const helper = await remotePeer({ pid: 7102, name: "helper", onFrame: (frame) => answer(helper, frame) });

const localFrames = [];
const localAt = await (async () => {
  const sock = path.join(LOCAL_REG, "7201.sock");
  servers.push(await P.bindSocket(sock, (frame) => {
    localFrames.push(frame);
    if (frame.type === "user") {
      void P.sendFrame(frame.from.slice(4), P.receiptFrame({ status: "delivered", ack: "conversation", origMsgId: frame.msg_id, from: `uds:${sock}` })).catch(() => {});
      void P.sendFrame(frame.from.slice(4), P.receiptFrame({ status: "in_conversation", origMsgId: frame.msg_id, from: `uds:${sock}` })).catch(() => {});
    }
  }));
  writeFileSync(path.join(LOCAL_REG, "7201.json"), JSON.stringify({
    pid: 7201, name: "at@notahost", cwd: "/srv/app", status: "idle", startedAt: 7201, entrypoint: "pi", sessionId: "s-7201", messagingSocketPath: sock,
  }));
  return { sock, from: `uds:${sock}` };
})();

function stubPi() {
  const handlers = new Map();
  const commands = new Map();
  const tools = [];
  const sent = [];
  const messages = [];
  let autocomplete;
  const pi = {
    on: (event, fn) => handlers.set(event, [...(handlers.get(event) ?? []), fn]),
    registerCommand: (name, options) => commands.set(name, options),
    registerTool: (tool) => tools.push(tool),
    sendUserMessage: (content, options) => { sent.push({ content, options }); },
    sendMessage: (message, options) => { messages.push({ message, options }); },
    getActiveTools: () => [],
    setActiveTools: () => {},
    getAllTools: () => [],
    getSessionName: () => "sender",
    events: { on: () => {} },
  };
  const fire = async (event, payload, ctx) => Promise.all((handlers.get(event) ?? []).map((fn) => fn(payload, ctx)));
  return { pi, commands, tools, sent, messages, fire, autocomplete: () => autocomplete, gotAutocomplete: (fn) => { autocomplete = fn; }, tool: () => tools.find((t) => t.name === "agent-link") };
}

const state = { idle: true };
const notes = [];
const ctx = {
  cwd: "/tmp/sender",
  mode: "tui",
  hasUI: true,
  isIdle: () => state.idle,
  hasPendingMessages: () => false,
  sessionManager: { getSessionId: () => "s-sender", getSessionFile: () => undefined },
  ui: {
    notify: (m, level) => notes.push([level, m]),
    getEditorText: () => "",
    addAutocompleteProvider: (fn) => stub.gotAutocomplete(fn),
  },
};

let stub;
let ownSock;
let setupOnce;
const setup = () => (setupOnce ??= (async () => {
  const { default: extension } = await import("../index.ts");
  stub = stubPi();
  extension(stub.pi);
  await stub.fire("session_start", { reason: "startup" }, ctx);
  const own = path.join(LOCAL_REG, `${process.pid}.json`);
  assert.ok(await until(() => existsSync(own)), "the extension registered");
  ownSock = JSON.parse(readFileSync(own, "utf8")).messagingSocketPath;
})());

const extTest = (name, fn) => test(name, async () => { await setup(); return fn(); });
const run = (params) => stub.tool().execute("call", params);
const textOf = (r) => r.content.map((c) => c.text).join("\n");
const lastUserFrame = (peer) => peer.frames.filter((f) => f.type === "user").at(-1);

extTest("list merges the hosts, names remote sessions name@host, and keeps a down host to one line", async () => {
  const r = await run({ action: "list" });
  const text = textOf(r);
  assert.match(text, /- worker@devbox .*\/srv\/app .*idle/);
  assert.match(text, /- helper@devbox /);
  assert.match(text, /^downbox: offline \(ssh: connect to host downbox port 22: Connection refused\)$/m);
  const row = r.details.sessions.find((s) => s.name === "worker@devbox");
  assert.deepEqual([row.host, row.cwd, row.status], ["devbox", "/srv/app", "idle"]);
});

extTest("list keeps the three host states apart: sessions, 0 sessions, offline", async () => {
  const notes = (text) => text.split("\n").filter((line) => !line.startsWith("- ") && !line.startsWith("Live sessions"));
  const first = textOf(await run({ action: "list" }));
  assert.match(first, /- worker@devbox /, "the host with sessions lists them");
  assert.match(first, /^emptybox: 0 sessions$/m, "a host that answered with nothing says so");
  assert.match(first, /^downbox: offline \(ssh: connect to host downbox port 22: Connection refused\)$/m, "and a down host is offline, not empty");
  assert.deepEqual(notes(first), ["downbox: offline (ssh: connect to host downbox port 22: Connection refused)", "emptybox: 0 sessions"], "host lines are sorted by host and stable");
  const second = textOf(await run({ action: "list" }));
  assert.deepEqual(notes(second), notes(first), "a second list prints the same host lines");
  assert.deepEqual(await run({ action: "list" }).then((r) => r.details.hosts), {
    downbox: { offline: "ssh: connect to host downbox port 22: Connection refused" },
    emptybox: "empty",
  }, "details carry the same host states for an agent that reads structure");
});

extTest("the /agent-link command shows the same host states as the tool", async () => {
  notes.length = 0;
  await stub.commands.get("agent-link").handler("", ctx);
  const [level, message] = notes.at(-1);
  assert.equal(level, "info");
  const lines = message.split("\n");
  assert.match(lines[0], /^Reachable: .*worker@devbox \[idle\]/, "the command lists the reachable sessions first");
  assert.deepEqual(lines.slice(1), [
    "downbox: offline (ssh: connect to host downbox port 22: Connection refused)",
    "emptybox: 0 sessions",
  ], "the command names the empty host too, in host order");
});

extTest("send to name@host goes over ssh, and the receiver sees the origin", async () => {
  const r = await run({ action: "send", to: "worker@devbox", message: "build is green" });
  assert.match(textOf(r), /^Delivered into "worker@devbox"'s conversation\./);
  const frame = lastUserFrame(worker);
  const env = P.stripEnvelope(frame.message.content);
  assert.equal(env.body, "build is green");
  assert.equal(env.fromName, "sender@alpha", "the sender's host is part of who it is");
});

extTest("exact sender refuses remote prefixes and case changes", async () => {
  const prior = process.env.PI_AGENT_LINK_EXACT;
  process.env.PI_AGENT_LINK_EXACT = "1";
  try {
    for (const to of ["work@devbox", "Worker@devbox", "at@nota"]) {
      const r = await run({ action: "send", to, message: "not delivered" });
      assert.ok(textOf(r).includes(`no session named ${to}`), textOf(r));
    }
    const r = await run({ action: "send", to: "worker@devbox", message: "exact" });
    assert.match(textOf(r), /^Delivered into "worker@devbox"/);
    const miss = await run({ action: "reply", to: "help@devbox", message: "no" });
    assert.match(textOf(miss), /no session named help@devbox/);
  } finally {
    if (prior === undefined) delete process.env.PI_AGENT_LINK_EXACT;
    else process.env.PI_AGENT_LINK_EXACT = prior;
  }
});

extTest("ask name@host returns the answer over the same call", async () => {
  const r = await run({ action: "ask", to: "worker@devbox", message: "status?" });
  assert.match(textOf(r), /^Reply from "worker@devbox":\nPONG-42$/);
  assert.match(String(lastUserFrame(worker).message.content), /from-mode="ask"/);
});

extTest("a remote ask arrives tagged with its host, and reply answers it", async () => {
  stub.sent.length = 0;
  const body = "check the deploy";
  await P.sendFrame(ownSock, P.buildUserFrame({
    content: P.buildEnvelope({ from: helper.from, fromName: "helper@devbox", fromMode: "ask", body }),
    from: helper.from, ack: "conversation",
  }));
  assert.ok(await until(() => stub.sent.length === 1), "it reached the session");
  assert.match(stub.sent[0].content, /another agent session on host devbox/);
  assert.match(stub.sent[0].content, /From helper@devbox/);

  const pending = await run({ action: "pending" });
  assert.match(textOf(pending), /- helper@devbox .*check the deploy/);

  const r = await run({ action: "reply", to: "helper@devbox", message: "deploy is fine" });
  assert.match(textOf(r), /^Replied to "helper@devbox"\./);
  assert.ok(await until(() => lastUserFrame(helper) !== undefined), "the reply reached the waiting sender");
  const frame = lastUserFrame(helper);
  assert.equal(P.stripEnvelope(frame.message.content).body, "deploy is fine");
  assert.match(String(frame.message.content), /from-mode="reply"/);
});

extTest("a remote mention is offered in @ autocomplete from the last list", async () => {
  const provider = stub.autocomplete()({
    getSuggestions: async () => null,
    applyCompletion: (lines, line, col) => ({ lines, cursorLine: line, cursorCol: col }),
    shouldTriggerFileCompletion: () => true,
  });
  const out = await provider.getSuggestions(["ask @work"], 0, 9, { signal: { aborted: false } });
  assert.ok(out.items.some((i) => i.value === "@worker@devbox"), JSON.stringify(out.items));
  const hint = await stub.fire("before_agent_start", { prompt: "ask @worker@devbox to check the tests" }, ctx);
  assert.match(JSON.stringify(hint), /addresses live agent-link session/);
  assert.match(JSON.stringify(hint), /on host devbox/);
});

extTest("reload reaches a session on another host", async () => {
  const r = await run({ action: "reload", to: "worker@devbox" });
  assert.match(textOf(r), /^"worker@devbox": reloaded$/);
  assert.equal(worker.reloads.length, 1);

  const bulk = await run({ action: "reload", to: "*idle@devbox" });
  const bulkText = textOf(bulk);
  assert.match(bulkText, /^Reload of 2 idle session\(s\) on devbox:/);
  assert.match(bulkText, /- worker: reloaded/);
  assert.match(bulkText, /- helper: reloaded/);
  const again = await run({ action: "reload", to: "*idle@devbox" });
  assert.equal(again.isError, true, "the sender's *idle cooldown holds across hosts too");
});

extTest("a name with an @ that is not a configured host stays local", async () => {
  const r = await run({ action: "send", to: "at@notahost", message: "local only" });
  assert.match(textOf(r), /^Delivered into "at@notahost"'s conversation\./);
  const env = P.stripEnvelope(localFrames.filter((f) => f.type === "user").at(-1).message.content);
  assert.equal(env.body, "local only", "it went to the local session, not over ssh");
});

extTest("a bad hosts.json is reported, and local sessions still work", async () => {
  writeHosts({ hosts: { "Dev Box": { ssh: "x" } } });
  const r = await run({ action: "list" });
  assert.match(textOf(r), /^hosts.json: .*"Dev Box" is not a valid host name/m);
  assert.ok(!textOf(r).includes("worker@devbox"), "a bad config clears the previous list's remote peers");
  const local = await run({ action: "send", to: "worker@devbox", message: "hi" });
  assert.equal(local.isError, true);
  assert.match(textOf(local), /Error: .*is not a valid host name/);
  writeHosts({ self: "alpha", hosts: { devbox: { ssh: "user@devbox.example.com" }, emptybox: { ssh: "emptybox" }, downbox: { ssh: "downbox" } } });
});

test.after(async () => {
  await stub?.fire("session_shutdown", { reason: "quit" }, ctx);
  for (const s of servers) s.close();
});
