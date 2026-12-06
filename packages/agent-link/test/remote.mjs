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
const emptyHome = path.join(base, "empty");
const logs = path.join(base, "ssh.log");
const localRuntime = path.join(home, "run");
const remoteRuntime = path.join(remoteHome, "run");
const emptyRuntime = path.join(emptyHome, "run");
for (const dir of [localRuntime, path.join(home, ".claude", "sessions"), remoteRuntime, path.join(remoteHome, ".claude", "sessions"), path.join(remoteHome, ".config", "pi-agent-link"), emptyRuntime, path.join(emptyHome, ".claude", "sessions"), path.join(emptyHome, ".config", "pi-agent-link")]) {
  mkdirSync(dir, { recursive: true });
}
writeFileSync(path.join(remoteHome, ".config", "pi-agent-link", "hosts.json"), JSON.stringify({ self: "devbox", hosts: {} }));
writeFileSync(path.join(emptyHome, ".config", "pi-agent-link", "hosts.json"), JSON.stringify({ self: "emptybox", hosts: {} }));

const ssh = makeFakeSsh(base);
const relay = path.join(import.meta.dirname, "..", "bin", "pi-agent-link-relay");
writeFileSync(logs, "");
const hostsFile = path.join(base, "hosts.json");
writeFileSync(hostsFile, JSON.stringify({
  self: "alpha",
  hosts: { devbox: { ssh: "user@devbox.example.com" }, downbox: { ssh: "downbox" } },
}));
writeFileSync(path.join(base, "slow.json"), JSON.stringify({ self: "alpha", hosts: { slowbox: { ssh: "slowbox" } } }));
writeFileSync(path.join(base, "empty.json"), JSON.stringify({
  self: "alpha",
  hosts: { emptybox: { ssh: "emptybox" }, garblebox: { ssh: "garblebox" }, nolistbox: { ssh: "nolistbox" }, blankbox: { ssh: "blankbox" } },
}));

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
  FAKE_EMPTY_HOME: emptyHome,
  FAKE_EMPTY_RUNTIME: emptyRuntime,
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
async function remoteSession({ pid, name, entrypoint = "pi", status = "idle", cwd = "/srv/app", onFrame }) {
  const sock = path.join(REMOTE_SOCKS, `${pid}.sock`);
  const frames = [];
  servers.push(await P.bindSocket(sock, (frame) => {
    frames.push(frame);
    onFrame?.(frame, frame.type === "user" ? "user" : "control");
  }));
  writeFileSync(path.join(REMOTE_REG, `${pid}.json`), JSON.stringify({
    pid, name, cwd, status, startedAt: pid, entrypoint, sessionId: `s-${pid}`, messagingSocketPath: sock,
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

const weirdName = `evil${String.fromCharCode(1)}name`;
const longName = "n".repeat(100);
const longCwd = "/" + "c".repeat(300);
const weird = await remoteSession({ pid: 8103, name: weirdName, entrypoint: "cli", status: "thinking", cwd: longCwd });
const long = await remoteSession({ pid: 8104, name: longName, entrypoint: "cli", status: "thinking" });

const lastBody = () => P.stripEnvelope(triage.frames.filter((f) => f.type === "user").at(-1).message.content).body;
/** The argv of every call the fake ssh saw, newest last. */
const calls = () => readFileSync(logs, "utf8").split("---\n").filter((b) => b.trim()).map((b) => b.split("\n").filter(Boolean));

const devbox = () => H.loadHosts(hostsFile).hosts.devbox;

const EXPECTED_OPTS = [
  "-T",
  "-o", "BatchMode=yes",
  "-o", "ConnectTimeout=3",
  "-o", "ClearAllForwardings=yes",
  "-o", "ForwardAgent=no",
  "-o", "ForwardX11=no",
  "-o", "PermitLocalCommand=no",
  "-o", "LogLevel=ERROR",
  "-o", "RequestTTY=no",
];

test("a call is an argv, never a shell string", () => {
  assert.deepEqual(RM.sshCommand({ ssh: "user@devbox.example.com" }, "list"), [
    ssh, ...EXPECTED_OPTS, "--", "user@devbox.example.com", "pi-agent-link-relay", "list",
  ]);
  assert.match(RM.sshCommand({ ssh: "devbox" }, "ping").join(" "), /ClearAllForwardings=yes/);
  const custom = RM.sshCommand({ ssh: "laptop", pi: "node /opt/pi-agent-link/relay.ts" }, "ping");
  assert.deepEqual(custom.slice(-2), ["node /opt/pi-agent-link/relay.ts", "ping"], "hosts.<name>.pi replaces the relay command");
});

test("per-host ssh options are allowlisted values, before the --", () => {
  const argv = RM.sshCommand({ ssh: "devbox", sshOptions: ["Port=2222", "IdentitiesOnly=yes"] }, "ping");
  assert.deepEqual(argv.slice(-8), ["-o", "Port=2222", "-o", "IdentitiesOnly=yes", "--", "devbox", "pi-agent-link-relay", "ping"]);
});

test("a pi command runs through the remote shell, and a silent one is diagnosed", async () => {
  const withPi = path.join(base, "hosts-pi.json");
  writeFileSync(withPi, JSON.stringify({
    self: "alpha", hosts: { devbox: { ssh: "user@devbox.example.com", pi: `${process.execPath} ${relay}` } },
  }));
  const res = await RM.callHost(H.loadHosts(withPi).hosts.devbox, "ping", undefined, 15000);
  assert.equal(res.ok, true, res.error);
  assert.equal(res.data.verb, "ping");

  const silent = path.join(base, "hosts-silent.json");
  writeFileSync(silent, JSON.stringify({
    self: "alpha", hosts: { devbox: { ssh: "user@devbox.example.com", pi: `${process.execPath} -e "process.exit(0)"` } },
  }));
  const quiet = await RM.callHost(H.loadHosts(silent).hosts.devbox, "ping", undefined, 15000);
  assert.equal(quiet.ok, false);
  assert.match(quiet.error, /printed no JSON answer/);
});

test("list merges every host, and a host that is down becomes one line", async () => {
  const listing = await RM.listHosts(H.loadHosts(hostsFile));
  const devboxNames = listing.sessions.filter((s) => s.host === "devbox").map((s) => s.name).sort();
  assert.deepEqual(devboxNames, [hostileName, "triage", "evilname", "n".repeat(64)].sort());
  assert.equal(listing.sessions.find((s) => s.name === "triage").cwd, "/srv/app");
  const cleaned = listing.sessions.find((s) => s.name === "evilname");
  assert.equal(cleaned.cwd.length, 256, "a remote cwd is capped");
  assert.ok(!/[\x00-\x1f\x7f]/.test(cleaned.cwd), "and control characters are gone");
  assert.equal(listing.sessions.find((s) => s.name === "n".repeat(64)).pid, 8104, "a long name is capped, not dropped");
  assert.deepEqual(listing.offline.map((o) => o.host), ["downbox"]);
  assert.equal(RM.offlineLine(listing.offline[0]), "downbox: offline (ssh: connect to host downbox port 22: Connection refused)");
});

test("a broken answer is offline, and only a real empty answer is empty", async () => {
  const listing = await RM.listHosts(H.loadHosts(path.join(base, "empty.json")));
  assert.deepEqual(listing.sessions.map((s) => s.name), ["triage"], "only blankbox's readable row is left: a garbled row is no session");
  assert.deepEqual(listing.empty, ["emptybox"], "a host that answered with nothing is the only empty one");
  assert.deepEqual(listing.offline.map((o) => o.host), ["garblebox", "nolistbox"], "a reply with no readable rows is offline");
  const reason = (host) => RM.offlineLine(listing.offline.find((o) => o.host === host));
  assert.equal(reason("garblebox"), "garblebox: offline (the relay sent 2 unreadable session rows)");
  assert.equal(reason("nolistbox"), "nolistbox: offline (the relay sent no session list)");
  assert.deepEqual(listing.sessions.filter((s) => s.host === "blankbox").map((s) => s.name), ["triage"], "a row whose name is only spaces is left out, not listed as @host");
  assert.equal(listing.offline.some((o) => o.host === "blankbox"), false, "and the host keeps its readable row");
});

test("the list waits longer than a connect, so a cold host is not called offline", () => {
  assert.equal(RM.LIST_TIMEOUT_MS, 6000, "three seconds to connect plus three for a cold relay");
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
  assert.deepEqual(argv, [...EXPECTED_OPTS, "--", "user@devbox.example.com", "pi-agent-link-relay", "send"]);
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

test("a cancelled call kills the ssh child instead of waiting it out", async () => {
  const ctrl = new AbortController();
  const t0 = Date.now();
  const slowbox = H.loadHosts(path.join(base, "slow.json")).hosts.slowbox;
  const pending = RM.callHost(slowbox, "list", undefined, 30000, { signal: ctrl.signal });
  setTimeout(() => ctrl.abort(), 150);
  const res = await pending;
  assert.equal(res.ok, false);
  assert.match(res.error, /^cancelled$/);
  assert.ok(Date.now() - t0 < 5000, "the 30s call ended when the tool call was cancelled");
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
