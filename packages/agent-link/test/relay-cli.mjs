// The relay: the half that runs on the other host, one shot per call.
// Throwaway HOME, real sockets in a temp runtime dir, no ssh:
//   node --test test/relay-cli.mjs
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";

const home = mkdtempSync(path.join(tmpdir(), "al-relay-"));
const runtime = path.join(home, "run");
mkdirSync(runtime, { recursive: true });
process.env.HOME = home;
process.env.XDG_RUNTIME_DIR = runtime;
process.env.XDG_CACHE_HOME = path.join(home, ".cache");
delete process.env.PI_SUBAGENT_CHILD;
const SSH_MARKS = ["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"];
for (const name of SSH_MARKS) delete process.env[name];
const REG = path.join(home, ".claude", "sessions");
mkdirSync(REG, { recursive: true });

const P = await import("../claude-protocol.ts");
const R = await import("../relay.ts");
const D = await import("../delivery.ts");
const H = await import("../hosts.ts");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return true; await sleep(10); }
  return false;
}

const servers = [];
const SOCK_DIR = path.join(runtime, "sessions");
mkdirSync(SOCK_DIR, { recursive: true });

/** A session on this host: it registers itself and answers how the test says. */
async function session({ pid, name, entrypoint = "pi", status = "idle", onFrame }) {
  const sock = path.join(SOCK_DIR, `${pid}.sock`);
  const frames = [];
  servers.push(await P.bindSocket(sock, (frame) => {
    frames.push(frame);
    if (frame.type === "user") onFrame?.(frame, "user");
    else onFrame?.(frame, "control");
  }));
  writeFileSync(path.join(REG, `${pid}.json`), JSON.stringify({
    pid, name, cwd: "/srv/app", status, startedAt: pid, entrypoint, sessionId: `s-${pid}`, messagingSocketPath: sock,
  }));
  return { name, sock, frames, from: `uds:${sock}` };
}

const receipt = (own, frame, body, delay = 0) => setTimeout(() => {
  void P.sendToClaude({ sock: frame.from.slice(4), body, from: own, fromName: "peer", fromMode: "reply", hops: 1 });
}, delay);

/** The sessions every test talks to, set up once. */
const reloadAsks = [];
const triage = await session({
  pid: 9101, name: "triage",
  onFrame: (frame, kind) => {
    if (kind === "user") {
      void P.sendFrame(frame.from.slice(4), P.receiptFrame({ status: "delivered", ack: D.ACK_CONVERSATION, origMsgId: frame.msg_id, from: `uds:${path.join(SOCK_DIR, "9101.sock")}` }));
      void P.sendFrame(frame.from.slice(4), P.receiptFrame({ status: "in_conversation", origMsgId: frame.msg_id, from: `uds:${path.join(SOCK_DIR, "9101.sock")}` }));
      if (frame.message?.content?.includes('from-mode="ask"')) receipt(triage.from, frame, "PONG-42", 20);
    }
    if (kind === "control" && frame.action === "reload") {
      reloadAsks.push({ reqId: frame.req_id, from: P.peerNameBySock(frame.from.slice(4)) });
      void P.sendFrame(frame.from.slice(4), { type: "control", action: "reload_result", req_id: frame.req_id, status: "reloaded" });
    }
  },
});
const quiet = await session({
  pid: 9102, name: "quiet",
  onFrame: (frame, kind) => {
    if (kind === "control" && frame.action === "reload") {
      void P.sendFrame(frame.from.slice(4), { type: "control", action: "reload_result", req_id: frame.req_id, status: "queued", reason: "busy" });
    }
  },
});
const done = await session({
  pid: 9103, name: "done",
  onFrame: (frame, kind) => {
    if (kind === "user") {
      void P.sendFrame(frame.from.slice(4), P.receiptFrame({
        status: "refused", origMsgId: frame.msg_id, from: `uds:${path.join(SOCK_DIR, "9103.sock")}`,
        reason: '"done" is a print-mode session and cannot take messages',
      }));
    }
    if (kind === "control" && frame.action === "reload") {
      void P.sendFrame(frame.from.slice(4), { type: "control", action: "reload_result", req_id: frame.req_id, status: "refused", reason: "has unsent text in its editor" });
    }
  },
});
const worker = await session({ pid: 9104, name: "worker", entrypoint: "cli" });
const spoofy = await session({
  pid: 9106, name: "spoofy", entrypoint: "cli",
  onFrame: (frame, kind) => {
    if (kind === "user") {
      void P.sendToClaude({
        sock: frame.from.slice(4), body: "SPOOF", from: "uds:/not-the-target.sock", fromName: "spoofy", fromMode: "reply", hops: 1,
      }).catch(() => {});
    }
  },
});

test("ping and --version answer without touching a session", async () => {
  const ping = await R.runRelay("ping");
  assert.equal(ping.ok, true);
  assert.equal(ping.protocol, 1);
  assert.equal(ping.version, R.relayVersion());
  assert.equal((await R.runRelay("--version")).version, R.relayVersion());
  assert.equal((await R.runRelay("version")).ok, true);
});

test("ping reports this host the way its hosts file names it", async () => {
  assert.equal((await R.runRelay("ping")).self, H.defaultSelfName());
  const cfg = path.join(home, "hosts-ping.json");
  writeFileSync(cfg, JSON.stringify({ self: "beta", hosts: {} }));
  process.env.PI_AGENT_LINK_HOSTS = cfg;
  try {
    assert.equal((await R.runRelay("ping")).self, "beta");
  } finally {
    delete process.env.PI_AGENT_LINK_HOSTS;
  }
});

test("list shows the sessions here, and not the relay itself", async () => {
  const res = await R.runRelay("list");
  const names = res.sessions.map((s) => s.name);
  assert.deepEqual(names.sort(), ["done", "quiet", "spoofy", "triage", "worker"]);
  assert.equal(res.sessions.find((s) => s.name === "worker").entrypoint, "cli");
  assert.equal(res.sessions.find((s) => s.name === "triage").cwd, "/srv/app");

  const relayServer = await P.bindSocket(path.join(SOCK_DIR, "9105.sock"), () => {});
  servers.push(relayServer);
  await P.registerPeer({ pid: 9105, name: "agent-link-relay", cwd: "/", sockPath: path.join(SOCK_DIR, "9105.sock"), relay: true });
  try {
    const again = await R.runRelay("list");
    assert.ok(!again.sessions.some((s) => s.name === "agent-link-relay"), "a relay speaks the protocol but is not a session");
  } finally {
    await P.deregisterPeer(9105);
  }
});

test("send reports the receipt, and the receiver sees where it came from", async () => {
  const res = await R.runRelay("send", { to: "triage", message: "build is green", from: "worker@alpha" });
  assert.equal(res.ok, true);
  assert.equal(res.to, "triage");
  assert.equal(res.state, "conversation");
  const frame = triage.frames.filter((f) => f.type === "user").at(-1);
  assert.equal(frame.ack, "conversation");
  assert.equal(frame.from.startsWith("uds:"), true);
  assert.match(frame.from, /relay-\d+\.sock$/, "the relay's own socket, not a session");
  const env = P.stripEnvelope(frame.message.content);
  assert.equal(env.body, "build is green");
  assert.equal(env.fromName, "worker@alpha");
});

/** Run fn the way sshd starts a relay: with its variables set. */
async function overSsh(fn, env = { SSH_CONNECTION: "203.0.113.7 51234 198.51.100.9 22" }) {
  Object.assign(process.env, env);
  try { return await fn(); } finally { for (const name of SSH_MARKS) delete process.env[name]; }
}

test("a relay started here may carry this host's name, by either of its names", async () => {
  const last = () => P.stripEnvelope(triage.frames.filter((f) => f.type === "user").at(-1).message.content);
  const own = `sys-watchdog@${H.defaultSelfName()}`;
  const sent = await R.runRelay("send", { to: "triage", message: "disk is full", from: own });
  assert.equal(sent.ok, true, sent.error);
  assert.equal(last().fromName, own);
  assert.equal(last().via, undefined, "nothing says it came over ssh");

  const cfg = path.join(home, "hosts-local.json");
  writeFileSync(cfg, JSON.stringify({ self: "beta", hosts: {} }));
  process.env.PI_AGENT_LINK_HOSTS = cfg;
  try {
    const asked = await R.runRelay("ask", { to: "triage", message: "hi", from: "script@beta" });
    assert.equal(asked.reply, "PONG-42", asked.error);
    assert.equal(last().fromName, "script@beta");
  } finally {
    delete process.env.PI_AGENT_LINK_HOSTS;
  }
});

test("any trace of ssh, even an empty one, refuses this host's name and sends nothing", async () => {
  const from = `worker@${H.defaultSelfName()}`;
  const before = triage.frames.length;
  for (const env of [
    { SSH_CONNECTION: "203.0.113.7 51234 198.51.100.9 22" }, { SSH_CONNECTION: "" },
    { SSH_CLIENT: "203.0.113.7 51234 22" }, { SSH_TTY: "/dev/ttys001" },
  ]) {
    for (const verb of ["send", "send-exact", "ask"]) {
      const res = await overSsh(() => R.runRelay(verb, { to: "triage", message: "hi", from }), env);
      assert.match(res.error ?? "", /"from" cannot claim this host/, `${verb} ${JSON.stringify(env)}`);
    }
  }
  assert.equal(triage.frames.length, before);
});

test("the relay's own program: this host's name works here and is refused over ssh", async () => {
  const { spawn } = await import("node:child_process");
  const bin = path.join(import.meta.dirname, "..", "bin", "pi-agent-link-relay");
  const from = `sys-watchdog@${H.defaultSelfName()}`;
  const call = (env) => new Promise((resolve) => {
    const child = spawn(process.execPath, [bin, "send"], { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.on("close", () => resolve(JSON.parse(out)));
    child.stdin.write(`${JSON.stringify({ to: "triage", message: "disk is full", from })}\n`);
  });
  const here = await call({});
  assert.equal(here.ok, true, here.error);
  const remote = await call({ SSH_CONNECTION: "203.0.113.7 51234 198.51.100.9 22" });
  assert.equal(remote.ok, false);
  assert.match(remote.error, /cannot claim this host/);
});

test("a send's from must be name@host, and over ssh this host is the one name it cannot claim", async () => {
  for (const from of ["triage", "triage@", "@devbox", "triage@Devbox", "tri\nage@devbox", "triage@dev_box"]) {
    const res = await R.runRelay("send", { to: "triage", message: "hi", from });
    assert.equal(res.ok, false, JSON.stringify(from));
  }
  assert.match((await R.runRelay("send", { to: "triage", message: "hi", from: "triage" })).error, /name@host/);

  const self = H.defaultSelfName();
  const claims = await overSsh(() => R.runRelay("ask", { to: "triage", message: "hi", from: `worker@${self}` }));
  assert.match(claims.error, /cannot claim this host/);

  const cfg = path.join(home, "hosts-self.json");
  writeFileSync(cfg, JSON.stringify({ self: "beta", hosts: {} }));
  process.env.PI_AGENT_LINK_HOSTS = cfg;
  try {
    const configured = await overSsh(() => R.runRelay("send", { to: "triage", message: "hi", from: "worker@beta" }));
    assert.match(configured.error, /cannot claim this host/);
  } finally {
    delete process.env.PI_AGENT_LINK_HOSTS;
  }
});

test("a send with no from is framed as unknown@ssh, never as this host", async () => {
  const res = await R.runRelay("send", { to: "triage", message: "no name given" });
  assert.equal(res.ok, true);
  const env = P.stripEnvelope(triage.frames.filter((f) => f.type === "user").at(-1).message.content);
  assert.equal(env.fromName, "unknown@ssh", "the receiver is not told the message came from its own host");
  assert.equal(env.body, "no name given");
});

test("the origin carries the hop count and the ssh peer address", async () => {
  process.env.SSH_CONNECTION = "203.0.113.7 51234 198.51.100.9 22";
  try {
    const res = await R.runRelay("send", { to: "triage", message: "hop one", from: "worker@alpha", hops: 1 });
    assert.equal(res.ok, true, res.error);
  } finally {
    delete process.env.SSH_CONNECTION;
  }
  const env = P.stripEnvelope(triage.frames.filter((f) => f.type === "user").at(-1).message.content);
  assert.equal(env.via, "203.0.113.7");
  assert.equal(env.hops, 1);
});

test("an origin name cannot smuggle control characters into the framing", () => {
  const content = P.buildEnvelope({ from: "uds:/tmp/x.sock", fromName: "tri\nage\u0007", body: "hello" });
  assert.equal(P.stripEnvelope(content).fromName, "triage");
  const tag = content.split("\n")[0];
  assert.ok(!/[\x00-\x1f\x7f]/.test(tag), "the opening tag stays one line");
});

test("only the session the ask went to can answer it", async () => {
  const res = await R.runRelay("ask", { to: "spoofy", message: "status?", from: "worker@alpha", timeoutMs: 1200 });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.reply, null, "a frame from another socket is not the answer");
  assert.equal(res.timedOut, true);
});

test("a caller cannot choose an unbounded or a zero wait", async () => {
  const t0 = Date.now();
  const res = await R.runRelay("ask", { to: "quiet", message: "anyone?", timeoutMs: 1 });
  assert.equal(res.timedOut, true);
  const waited = Date.now() - t0;
  assert.ok(waited >= 900, `waited ${waited}ms`);
  assert.ok(waited < 5000, `waited ${waited}ms`);
});

test("send to a Claude session is delivered, with nothing waited on", async () => {
  const t0 = Date.now();
  const res = await R.runRelay("send", { to: "worker", message: "hi", from: "worker@alpha" });
  assert.equal(res.ok, true);
  assert.equal(res.state, "none");
  assert.ok(Date.now() - t0 < 2000);
  assert.equal(worker.frames.filter((f) => f.type === "user").at(-1).ack, undefined);
});

test("ask blocks until the session answers", async () => {
  const res = await R.runRelay("ask", { to: "triage", message: "status?", from: "worker@alpha" });
  assert.equal(res.ok, true);
  assert.equal(res.reply, "PONG-42");
  const frame = triage.frames.filter((f) => f.type === "user").at(-1);
  assert.match(P.stripEnvelope(frame.message.content).fromMode ?? "", /^ask$/);
});

test("ask gives up the same way a local ask does", async () => {
  const res = await R.runRelay("ask", { to: "quiet", message: "anyone?", timeoutMs: 300 });
  assert.equal(res.ok, true);
  assert.equal(res.reply, null);
  assert.equal(res.timedOut, true);
});

test("a session that refuses ends an ask at once, with its reason", async () => {
  const t0 = Date.now();
  const res = await R.runRelay("ask", { to: "done", message: "status?", timeoutMs: 3000 });
  assert.equal(res.ok, false);
  assert.match(res.error, /print-mode session and cannot take messages/);
  assert.ok(Date.now() - t0 < 2000, "no 120s wait behind a refusal");
});

test("reload asks the session and reports its answer", async () => {
  const res = await R.runRelay("reload", { to: "triage" });
  assert.equal(res.ok, true);
  assert.deepEqual(res.outcome, { status: "reloaded" });
  const asked = reloadAsks.at(-1);
  assert.equal(typeof asked.reqId, "string");
  assert.equal(asked.from, "agent-link-relay", "the target can tell who asked");

  const queued = await R.runRelay("reload", { to: "quiet" });
  assert.deepEqual(queued.outcome, { status: "queued", reason: "busy" });

  const refused = await R.runRelay("reload", { to: "done" });
  assert.equal(refused.ok, true);
  assert.match(refused.error, /unsent text/);
});

test("reload *idle covers every idle pi session here, and no Claude one", async () => {
  const res = await R.runRelay("reload", { to: "*idle" });
  assert.equal(res.ok, true);
  const named = Object.fromEntries(res.results.map((r) => [r.name, r.outcome.status]));
  assert.deepEqual(named, { triage: "reloaded", quiet: "queued", done: "refused" });
  assert.equal(worker.frames.filter((f) => f.action === "reload").length, 0);
});

test("a bad target and a bad verb are errors, not crashes", async () => {
  const missing = await R.runRelay("send", { to: "nobody", message: "hi" });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /no live Claude session matches "nobody"/);
  assert.match(missing.error, /Available: /);

  assert.equal((await R.runRelay("send", { to: "triage" })).ok, false);
  const verb = await R.runRelay("frobnicate");
  assert.equal(verb.ok, false);
  assert.match(verb.error, /unknown verb "frobnicate"/);
});

test("the argument is a plain JSON object, and bounded", async () => {
  const arr = [];
  const arrCode = await R.main(["send"], {
    stdin: Readable.from(["[1,2]"]),
    stdout: { write: (s) => arr.push(s) },
    stderr: { write: () => {} },
  });
  assert.equal(arrCode, 1);
  assert.match(JSON.parse(arr[0]).error, /must be an object/);

  const inline = [];
  assert.equal(await R.main(["send", "[1,2]"], {
    stdin: Readable.from([]),
    stdout: { write: (s) => inline.push(s) },
    stderr: { write: () => {} },
  }), 1);
  assert.match(JSON.parse(inline[0]).error, /not an object/);

  const big = [];
  const bigCode = await R.main(["ping"], {
    stdin: Readable.from(["x".repeat(1024 * 1024 + 16)]),
    stdout: { write: (s) => big.push(s) },
    stderr: { write: () => {} },
  });
  assert.equal(bigCode, 1);
  assert.match(JSON.parse(big[0]).error, /larger than 1024 KiB/);
});

test("the relay stops when its caller closes stdin, and cleans up", async () => {
  const { PassThrough } = await import("node:stream");
  const stdin = new PassThrough();
  const out = [];
  let exitCode;
  const done = R.main(["ask"], {
    stdin,
    stdout: { write: (s) => out.push(s) },
    stderr: { write: () => {} },
    exit: (code) => { exitCode = code; },
  });
  stdin.write(JSON.stringify({ to: "quiet", message: "anyone?", timeoutMs: 60000, ackWaitMs: 1000 }));
  const sockPath = path.join(SOCK_DIR, `relay-${process.pid}.sock`);
  assert.ok(await until(() => existsSync(sockPath)), "the relay bound its socket");
  stdin.end();
  assert.equal(await done, 0);
  assert.equal(exitCode, 0);
  assert.deepEqual(out, [], "nothing is printed to a caller that went away");
  assert.ok(!existsSync(sockPath), "the relay socket is gone");
});

test("SIGTERM stops a waiting relay and removes its socket", async () => {
  const { spawn } = await import("node:child_process");
  const bin = path.join(import.meta.dirname, "..", "bin", "pi-agent-link-relay");
  const child = spawn(process.execPath, [bin, "ask"], { env: process.env, stdio: ["pipe", "pipe", "pipe"] });
  child.stdin.write(JSON.stringify({ to: "quiet", message: "wait", timeoutMs: 60000, ackWaitMs: 1000 }));
  const sockPath = path.join(SOCK_DIR, `relay-${child.pid}.sock`);
  assert.ok(await until(() => existsSync(sockPath)), "the relay bound its socket");
  child.kill("SIGTERM");
  const code = await new Promise((resolve) => child.on("close", resolve));
  assert.equal(code, 0);
  assert.ok(!existsSync(sockPath), "SIGTERM unlinks the relay socket");
});

test("the CLI prints one JSON answer on stdout", async () => {
  const out = [];
  const code = await R.main(["list"], { stdin: Readable.from([]), stdout: { write: (s) => out.push(s) }, stderr: { write: () => {} } });
  assert.equal(code, 0);
  assert.equal(out.length, 1);
  const answer = JSON.parse(out[0]);
  assert.equal(answer.ok, true);
  assert.ok(answer.sessions.some((s) => s.name === "triage"));

  const fromStdin = [];
  const ask = await R.main(["ask"], {
    stdin: Readable.from([JSON.stringify({ to: "triage", message: "through stdin", from: "worker@alpha" })]),
    stdout: { write: (s) => fromStdin.push(s) },
    stderr: { write: () => {} },
  });
  assert.equal(ask, 0);
  assert.equal(JSON.parse(fromStdin[0]).reply, "PONG-42");

  const bad = [];
  const failed = await R.main(["send"], {
    stdin: Readable.from(["not json"]),
    stdout: { write: (s) => bad.push(s) },
    stderr: { write: () => {} },
  });
  assert.equal(failed, 1);
  assert.equal(JSON.parse(bad[0]).ok, false);
});

test.after(async () => {
  for (const s of servers) s.close();
});
