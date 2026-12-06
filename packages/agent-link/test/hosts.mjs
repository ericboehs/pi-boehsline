// hosts.json: the file that turns a local mesh into a cross-host one.
// Throwaway HOME, no sockets, no ssh:
//   node --test test/hosts.mjs
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const home = mkdtempSync(path.join(tmpdir(), "al-hosts-"));
process.env.HOME = home;
process.env.XDG_CONFIG_HOME = path.join(home, ".config");
delete process.env.PI_AGENT_LINK_HOSTS;

const H = await import("../hosts.ts");

let n = 0;
function file(body) {
  const at = path.join(home, `hosts-${++n}.json`);
  writeFileSync(at, typeof body === "string" ? body : JSON.stringify(body));
  return at;
}

test("no hosts.json means local only", () => {
  const config = H.loadHosts(file({ hosts: {} }).replace(/hosts-\d+\.json$/, "absent.json"));
  assert.deepEqual(config, { self: H.defaultSelfName(), hosts: {} });
});

test("a hosts file names its hosts, this host, and an optional relay command", () => {
  const config = H.loadHosts(file({
    self: "alpha",
    hosts: {
      devbox: { ssh: "user@host.example.com" },
      laptop: { ssh: "laptop", pi: "node /opt/pi-agent-link/relay.ts" },
      builder: { ssh: "builder", sshOptions: ["Port=2222", "IdentitiesOnly=yes", "StrictHostKeyChecking=yes"] },
    },
  }));
  assert.equal(config.self, "alpha");
  assert.deepEqual(config.hosts.devbox, { ssh: "user@host.example.com" });
  assert.deepEqual(config.hosts.laptop, { ssh: "laptop", pi: "node /opt/pi-agent-link/relay.ts" });
  assert.deepEqual(config.hosts.builder.sshOptions, ["Port=2222", "IdentitiesOnly=yes", "StrictHostKeyChecking=yes"]);
});

test("an ssh target cannot become an ssh option, and sshOptions are allowlisted", () => {
  const bad = [
    { hosts: { devbox: { ssh: "-oProxyCommand=sh -c id" } } },
    { hosts: { devbox: { ssh: "-devbox" } } },
    { hosts: { devbox: { ssh: "user@host -p 2222" } } },
    { hosts: { devbox: { ssh: "user@host\u0001" } } },
    { hosts: { devbox: { ssh: "x", pi: "node\u0001relay" } } },
    { hosts: { devbox: { ssh: "x", sshOptions: "Port=22" } } },
    { hosts: { devbox: { ssh: "x", sshOptions: [""] } } },
    { hosts: { devbox: { ssh: "x", sshOptions: ["Port"] } } },
    { hosts: { devbox: { ssh: "x", sshOptions: ["ProxyCommand=sh -c id"] } } },
    { hosts: { devbox: { ssh: "x", sshOptions: ["LocalCommand=sh -c id"] } } },
    { hosts: { devbox: { ssh: "x", sshOptions: ["ForwardAgent=yes"] } } },
    { hosts: { devbox: { ssh: "x", sshOptions: ["Match=all"] } } },
    { hosts: { devbox: { ssh: "x", sshOptions: ["StrictHostKeyChecking=no"] } } },
    { hosts: { devbox: { ssh: "x", sshOptions: ["User=me\u0001"] } } },
  ];
  for (const body of bad) {
    assert.throws(() => H.loadHosts(file(body)), H.HostsConfigError, JSON.stringify(body));
  }
  assert.throws(() => H.loadHosts(file({ hosts: { devbox: { ssh: "-oProxyCommand=sh -c id" } } })), /starts with "-" or contains/);
  assert.throws(() => H.loadHosts(file({ hosts: { devbox: { ssh: "x", sshOptions: ["ProxyCommand=sh -c id"] } } })), /"ProxyCommand" is not allowed/);
  assert.throws(() => H.loadHosts(file({ hosts: { devbox: { ssh: "x", sshOptions: ["Port"] } } })), /must be Key=Value/);
  assert.throws(() => H.loadHosts(file({ hosts: { devbox: { ssh: "x", sshOptions: ["StrictHostKeyChecking=no"] } } })), /only set StrictHostKeyChecking=yes/);
});

test("a bad host name or shape is an error, not a silent skip", () => {
  const bad = [
    { hosts: { Devbox: { ssh: "x" } } },
    { hosts: { dev_box: { ssh: "x" } } },
    { hosts: { "-devbox": { ssh: "x" } } },
    { hosts: { ["a".repeat(33)]: { ssh: "x" } } },
    { hosts: { devbox: {} } },
    { hosts: { devbox: { ssh: "   " } } },
    { hosts: { devbox: { ssh: "x", pi: "" } } },
    { hosts: { devbox: { ssh: "x", sshOptions: null } } },
    { hosts: [] },
    { self: "Alpha" },
    {},
    "not json",
  ];
  for (const body of bad) {
    assert.throws(() => H.loadHosts(file(body)), H.HostsConfigError, JSON.stringify(body));
  }
  assert.throws(() => H.loadHosts(file({ hosts: { Devbox: { ssh: "x" } } })), /"Devbox" is not a valid host name/);
  assert.throws(() => H.loadHosts(file({ hosts: { devbox: {} } })), /host "devbox" needs an "ssh" target/);
  assert.throws(() => H.loadHosts(file("not json")), /is not valid JSON/);
});

test("the file is re-read when it changes, not on every call", () => {
  const at = file({ self: "alpha", hosts: { devbox: { ssh: "box-a" } } });
  const first = H.loadHosts(at);
  assert.equal(first.hosts.devbox.ssh, "box-a");
  assert.equal(H.loadHosts(at), first, "an unchanged file is served from the cache");

  writeFileSync(at, JSON.stringify({ self: "alpha", hosts: { devbox: { ssh: "box-b" } } }));
  assert.equal(H.loadHosts(at).hosts.devbox.ssh, "box-b", "the same size, so only the mtime moved");

  const later = new Date(Date.now() + 5000);
  utimesSync(at, later, later);
  writeFileSync(at, JSON.stringify({ self: "alpha", hosts: { devbox: { ssh: "box-c" } } }));
  utimesSync(at, later, later);
  assert.equal(H.loadHosts(at).hosts.devbox.ssh, "box-c");
});

test("PI_AGENT_LINK_HOSTS picks the file", () => {
  const at = file({ hosts: {} });
  process.env.PI_AGENT_LINK_HOSTS = at;
  try {
    assert.equal(H.hostsFile(), at);
  } finally {
    delete process.env.PI_AGENT_LINK_HOSTS;
  }
});

test("a hostname becomes a host name", () => {
  assert.equal(H.defaultSelfName("Devbox.local"), "devbox");
  assert.equal(H.defaultSelfName("my_host.example.com"), "my-host");
  assert.equal(H.defaultSelfName("..."), "localhost");
  assert.match(H.defaultSelfName(), H.HOST_NAME);
});

test("splitRemote reads name@host and leaves a local name alone", () => {
  assert.deepEqual(H.splitRemote("triage@devbox"), { name: "triage", host: "devbox" });
  assert.deepEqual(H.splitRemote("*idle@devbox"), { name: "*idle", host: "devbox" });
  assert.deepEqual(H.splitRemote("a@b@devbox"), { name: "a@b", host: "devbox" });
  assert.equal(H.splitRemote("triage"), undefined);
  assert.equal(H.splitRemote("triage@Devbox"), undefined, "a host name is lowercase");
  assert.equal(H.splitRemote("triage@dev_box"), undefined);
  assert.equal(H.splitRemote("@devbox"), undefined);
  assert.equal(H.splitRemote(""), undefined);
  assert.equal(H.remoteLabel("triage", "devbox"), "triage@devbox");
});
