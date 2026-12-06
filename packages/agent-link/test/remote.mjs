// Cross-host calls from this machine's side: the fake ssh runs the real relay
// against a second HOME, so every call below is a real one-shot ssh exec with
// its JSON on stdin, minus the network.
//   node --test test/remote.mjs
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { makeFakeSsh } from "./fake-ssh.mjs";

const base = mkdtempSync(path.join(tmpdir(), "al-remote-"));
const home = path.join(base, "local");
const remoteHome = path.join(base, "remote");
const logs = path.join(base, "ssh.log");
const localRuntime = path.join(home, "run");
const remoteRuntime = path.join(remoteHome, "run");
for (const dir of [localRuntime, path.join(home, ".claude", "sessions"), remoteRuntime, path.join(remoteHome, ".claude", "sessions")]) {
  mkdirSync(dir, { recursive: true });
}

const ssh = makeFakeSsh(base);
const relay = path.join(import.meta.dirname, "..", "bin", "pi-agent-link-relay");
writeFileSync(logs, "");
const hostsFile = path.join(base, "hosts.json");
writeFileSync(hostsFile, JSON.stringify({
  self: "alpha",
  hosts: { devbox: { ssh: "user@devbox.example.com" }, downbox: { ssh: "downbox" } },
}));
writeFileSync(path.join(base, "slow.json"), JSON.stringify({ self: "alpha", hosts: { slowbox: { ssh: "slowbox" } } }));

Object.assign(process.env, {
  HOME: home,
  XDG_RUNTIME_DIR: localRuntime,
  XDG_CACHE_HOME: path.join(home, ".cache"),
  PI_AGENT_LINK_HOSTS: hostsFile,
  PI_AGENT_LINK_SSH: ssh,
  FAKE_SSH_LOG: logs,
  FAKE_NODE: process.execPath,
  FAKE_RELAY: relay,
  FAKE_REMOTE_HOME: remoteHome,
  FAKE_REMOTE_RUNTIME: remoteRuntime,
});
delete process.env.PI_SUBAGENT_CHILD;

const P = await import("../claude-protocol.ts");
const H = await import("../hosts.ts");
const RM = await import("../remote.ts");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const REMOTE_REG = path.join(remoteHome, ".claude", "sessions");
const REMOTE_SOCKS = path.join(remoteRuntime, "sessions");
mkdirSync(REMOTE_SOCKS, { recursive: true });
const servers = [];

/** A session on the "other" host: it registers in that HOME and answers as told. */
async function remoteSession({ pid, name, entrypoint = "pi", status = "idle", onFrame }) {
  const sock = path.join(REMOTE_SOCKS, `${pid}.sock`);
  const frames = [];
  servers.push(await P.bindSocket(sock, (frame) => {
    frames.push(frame);
    onFrame?.(frame, frame.type === "user" ? "user" : "control");
  }));
  writeFileSync(path.join(REMOTE_REG, `${pid}.json`), JSON.stringify({
    pid, name, cwd: "/srv/app", status, startedAt: pid, entrypoint, sessionId: `s-${pid}`, messagingSocketPath: sock,
  }));
  return { name, frames, sock };
}

const RECEIPTS = (sock, frame, status = "delivered", extra = {}) =>
  P.sendFrame(frame.from.slice(4), P.receiptFrame({ status, origMsgId: frame.msg_id, from: `uds:${sock}`, ...extra })).catch(() => {});

const reloads = [];
const triage = await remoteSession({
  pid: 8101, name: "triage",
  onFrame: (frame, kind) => {
    if (kind === "user") {
      void RECEIPTS(triage.sock, frame, "delivered", { ack: "conversation" });
      void RECEIPTS(triage.sock, frame, "in_conversation");
      if (String(frame.message?.content ?? "").includes('from-mode="ask"')) {
        setTimeout(() => void P.sendToClaude({
          sock: frame.from.slice(4), body: "PONG-42", from: `uds:${triage.sock}`, fromName: "triage", fromMode: "reply", hops: 1,
        }).catch(() => {}), 20);
      }
    }
    if (kind === "control" && frame.action === "reload") {
      reloads.push(frame);
      void P.sendFrame(frame.from.slice(4), { type: "control", action: "reload_result", req_id: frame.req_id, status: "reloaded" });
    }
  },
});

const hostileName = "triage'; touch INJECTED; echo '";
const hostile = await remoteSession({
  pid: 8102, name: hostileName,
  onFrame: (frame, kind) => {
    if (kind === "user") {
      void RECEIPTS(hostile.sock, frame, "delivered", { ack: "conversation" });
      void RECEIPTS(hostile.sock, frame, "in_conversation");
    }
    if (kind === "control" && frame.action === "reload") {
      void P.sendFrame(frame.from.slice(4), { type: "control", action: "reload_result", req_id: frame.req_id, status: "reloaded" });
    }
  },
});

const lastBody = () => P.stripEnvelope(triage.frames.filter((f) => f.type === "user").at(-1).message.content).body;
/** The argv of every call the fake ssh saw, newest last. */
const calls = () => readFileSync(logs, "utf8").split("---\n").filter((b) => b.trim()).map((b) => b.split("\n").filter(Boolean));

const devbox = () => H.loadHosts(hostsFile).hosts.devbox;

test("a call is an argv, never a shell string", () => {
  assert.deepEqual(RM.sshCommand({ ssh: "user@devbox.example.com" }, "list"), [
    ssh, "-o", "BatchMode=yes", "-o", "ConnectTimeout=3", "user@devbox.example.com", "pi-agent-link-relay", "list",
  ]);
  const custom = RM.sshCommand({ ssh: "laptop", pi: "node /opt/pi-agent-link/relay.ts" }, "ping");
  assert.deepEqual(custom.slice(-2), ["node /opt/pi-agent-link/relay.ts", "ping"], "hosts.<name>.pi replaces the relay command");
});

test("list merges every host, and a host that is down becomes one line", async () => {
  const listing = await RM.listHosts(H.loadHosts(hostsFile));
  const devboxNames = listing.sessions.filter((s) => s.host === "devbox").map((s) => s.name).sort();
  assert.deepEqual(devboxNames, [hostileName, "triage"].sort());
  assert.equal(listing.sessions.find((s) => s.name === "triage").cwd, "/srv/app");
  assert.deepEqual(listing.offline.map((o) => o.host), ["downbox"]);
  assert.equal(RM.offlineLine(listing.offline[0]), "downbox: offline (ssh: connect to host downbox port 22: Connection refused)");
});

test("a host that never answers costs the timeout, and the rest of the list", async () => {
  const t0 = Date.now();
  const listing = await RM.listHosts(H.loadHosts(path.join(base, "slow.json")), { timeoutMs: 1000 });
  assert.deepEqual(listing.sessions, []);
  assert.equal(RM.offlineLine(listing.offline[0]), "slowbox: offline (timed out after 1s)");
  assert.ok(Date.now() - t0 < 5000, "the fake ssh slept 30s; the call was killed at the timeout");
});

test("a hostile name and message stay data: one argv, and the payload on stdin", async () => {
  const message = 'line one\nline two "quoted"; echo INJECTED\n';
  const res = await RM.callHost(devbox(), "send", { to: hostileName, message, from: "worker@alpha" }, 15000);
  assert.equal(res.ok, true, res.error);
  assert.equal(res.data.state, "conversation");
  assert.equal(lastBodyOf(hostile), message, "the message reached the session intact, quotes and newlines included");

  const argv = calls().at(-1);
  assert.deepEqual(argv, ["-o", "BatchMode=yes", "-o", "ConnectTimeout=3", "user@devbox.example.com", "pi-agent-link-relay", "send"]);
  const seen = readFileSync(logs, "utf8");
  assert.ok(!seen.includes("INJECTED"), "nothing from the payload reached the command line");
  assert.equal(existsSync(path.join(process.cwd(), "INJECTED")), false, "and no shell ran any of it");
});

function lastBodyOf(session) {
  return P.stripEnvelope(session.frames.filter((f) => f.type === "user").at(-1).message.content).body;
}

test("send reports the receipt the receiver sent back", async () => {
  const res = await RM.callHost(devbox(), "send", { to: "triage", message: "build is green", from: "worker@alpha" }, 15000);
  assert.equal(res.ok, true, res.error);
  assert.deepEqual([res.data.to, res.data.state], ["triage", "conversation"]);
  const described = RM.describeRemoteSend("triage@devbox", res.data);
  assert.match(described.text, /^Delivered into "triage@devbox"'s conversation\./);
  assert.equal(described.isError, false);
});

test("an ask round trip: the reply comes back over the same call", async () => {
  const res = await RM.callHost(devbox(), "ask", { to: "triage", message: "status?", from: "worker@alpha" }, 15000);
  assert.equal(res.ok, true, res.error);
  assert.equal(res.data.reply, "PONG-42");

  const frame = triage.frames.filter((f) => f.type === "user").at(-1);
  const env = P.stripEnvelope(frame.message.content);
  assert.equal(env.fromName, "worker@alpha", "the receiver sees where the ask came from");
  assert.equal(env.fromMode, "ask");
  assert.match(frame.from, /relay-\d+\.sock$/, "the answer has an address to come back to");
});

test("reload goes over the wire, one target or every idle one", async () => {
  const one = await RM.callHost(devbox(), "reload", { to: "triage", force: false }, 20000);
  assert.equal(one.ok, true, one.error);
  assert.deepEqual(one.data.outcome, { status: "reloaded" });
  assert.match(RM.describeRemoteReload("triage@devbox", one.data).text, /^"triage@devbox": reloaded$/);

  const bulk = await RM.callHost(devbox(), "reload", { to: "*idle", force: false }, 20000);
  assert.equal(bulk.ok, true, bulk.error);
  assert.deepEqual(bulk.data.results.map((r) => [r.name, r.outcome.status]).sort(), [[hostileName, "reloaded"], ["triage", "reloaded"]].sort());
  assert.match(RM.describeRemoteReload("devbox", bulk.data).text, /^Reload of 2 idle session\(s\) on devbox:/);
});

test("a refused send keeps the receiver's own words", () => {
  const refused = RM.describeRemoteSend("triage@devbox", { state: "refused", reason: '"triage" is a print-mode session' });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /peer's own words \(not your user's\): "'triage' is a print-mode session"/);
  assert.deepEqual(RM.describeRemoteSend("triage@devbox", { state: "none" }), { text: 'Delivered to "triage@devbox".', isError: false });
});

test("shortReason is one short line", () => {
  assert.equal(RM.shortReason("Host key verification failed.\nplease log in\n"), "Host key verification failed.");
  assert.equal(RM.shortReason("x".repeat(400)).length, RM.shortReason("x".repeat(400)).length);
  assert.ok(RM.shortReason("x".repeat(400)).length <= 120);
  assert.match(RM.shortReason("x".repeat(400)), /\.\.\.$/);
});

test.after(async () => {
  await sleep(50);
  for (const s of servers) s.close();
});
