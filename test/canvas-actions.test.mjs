/**
 * Zero-LLM direct actions: the allowlist in actions.mjs (exact argv, nothing
 * refused ever reaches execFile), nav.mjs's postDirectAction, and the daemon's
 * POST /s/<id>/action on a spare port with a temp root and a fake himalaya.
 * Synthetic accounts and ids only.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { argvFor, himalayaBin, resetHimalayaBin, run } from "../extensions/canvas/actions.mjs";
import { postDirectAction } from "../extensions/canvas/nav.mjs";

const ROOT_DIR = fileURLToPath(new URL("..", import.meta.url));
const DAEMON = join(ROOT_DIR, "extensions/canvas/daemon.mjs");

async function freePort() {
  const s = createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

function http(port, method, path, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let said = "";
      res.on("data", (d) => (said += d));
      res.on("end", () => resolve({ status: res.statusCode, body: said }));
    });
    req.on("error", reject);
    if (body != null) req.end(body);
    else req.end();
  });
}

const get = (port, path) => http(port, "GET", path);
const postJson = (port, path, value, headers = { "x-canvas": "1" }) => http(port, "POST", path, JSON.stringify(value), headers);

test("the allowlist builds an exact argv and refuses anything else before execFile", async () => {
  const calls = [];
  const exec = (path, argv, opts, cb) => {
    calls.push({ path, argv, opts });
    cb(null, "", "");
  };
  assert.deepEqual(await run("mail.archive", { account: "acme", id: "42" }, { execFile: exec, bin: "/bin/himalaya" }), { ok: true });
  assert.deepEqual(calls[0].argv, ["message", "move", "-a", "acme", "Archive", "42"]);
  assert.equal(calls[0].path, "/bin/himalaya");
  assert.equal(calls[0].opts.timeout, 15_000);
  assert.equal(calls[0].opts.maxBuffer, 8 * 1024);

  assert.deepEqual(await run("mail.read", { account: "acme", id: 7 }, { execFile: exec, bin: "/bin/himalaya" }), { ok: true });
  assert.deepEqual(calls[1].argv, ["flag", "add", "-a", "acme", "7", "seen"], "a numeric id becomes argv text");

  assert.deepEqual(await run("mail.trash", { account: "acme", id: "42" }, { execFile: exec, bin: "/bin/himalaya" }), { ok: true });
  assert.deepEqual(calls[2].argv, ["message", "move", "-a", "acme", "Trash", "42"], "mail.trash moves to Trash");

  const before = calls.length;
  const refused = [
    ["mail.delete", { account: "acme", id: "4" }],
    ["mail.read", { account: "acme", id: "4", folder: "Trash" }],
    ["mail.trash", { account: "acme", id: "4", folder: "Archive" }],
    ["mail.trash", { account: "acme; rm -rf /", id: "4" }],
    ["mail.trash", { account: "acme", id: "4; rm -rf /" }],
    ["mail.trash", { account: "acme" }],
    ["mail.archive", { account: "acme", id: "4", folder: "Trash" }],
    ["mail.archive", { account: "acme; rm -rf /", id: "4" }],
    ["mail.archive", { account: "-c", id: "4" }],
    ["mail.archive", { account: "--config", id: "4" }],
    ["mail.archive", { account: "--help", id: "4" }],
    ["mail.archive", { account: "-f", id: "4" }],
    ["mail.archive", { account: "_acme", id: "4" }],
    ["mail.archive", { account: "acme", id: "4", "--": "x" }],
    ["mail.archive", { account: "acme", id: "4; rm -rf /" }],
    ["mail.archive", { account: "acme", id: "$(id)" }],
    ["mail.archive", { account: "acme", id: "4 5" }],
    ["mail.archive", { account: "acme", id: "12345678901" }],
    ["mail.archive", { account: "", id: "4" }],
    ["mail.archive", { account: "acme", id: "-1" }],
    ["mail.archive", "acme"],
    ["mail.archive", null],
    [undefined, { account: "acme", id: "4" }],
  ];
  for (const [op, args] of refused) {
    const r = await run(op, args, { execFile: exec, bin: "/bin/himalaya" });
    assert.equal(r.status, 400, `${op} ${JSON.stringify(args)}`);
    assert.equal(typeof r.error, "string");
  }
  assert.equal(calls.length, before, "a refused op never reached execFile");
  assert.equal(argvFor("mail.archive", { account: "_acme", id: "4" }).error, "account must be 1-32 letters, digits, _ or -, starting with a letter or digit", "the 400 names the real rule");

  for (const [op, args, status] of [
    ["mail.archive", { account: "acme", id: "42" }, undefined],
    ["mail.archive", { account: "acme" }, 400],
    ["mail.read", { account: "acme", id: "42" }, undefined],
    ["mail.trash", { account: "acme", id: "42" }, undefined],
    ["mail.trash", { account: "acme" }, 400],
  ]) {
    const r = argvFor(op, args);
    if (status) assert.equal(r.status, status);
    else assert.ok(Array.isArray(r.argv), `${op} builds argv`);
  }
  assert.equal(argvFor("mail.read", { account: "acme", id: "42" }).argv.join(" "), "flag add -a acme 42 seen");
  assert.equal(argvFor("mail.trash", { account: "acme", id: "42" }).argv.join(" "), "message move -a acme Trash 42");
});

test("a failing or missing himalaya is a fixed line per kind, and the daemon's detail never reaches the page", async () => {
  const exit = Object.assign(new Error("Command failed: himalaya"), { code: 1 });
  assert.deepEqual(await run("mail.read", { account: "acme", id: "1" }, { execFile: (_p, _a, _o, cb) => cb(exit, "", "No such folder:  Archive\n"), bin: "/bin/himalaya" }), {
    status: 502,
    error: "the mail command failed (exit 1)",
    kind: "exit",
    detail: "No such folder: Archive",
  });

  const killed = Object.assign(new Error("killed by SIGTERM"), { killed: true });
  assert.deepEqual(await run("mail.read", { account: "acme", id: "1" }, { execFile: (_p, _a, _o, cb) => cb(killed, "", "home dir is /home/example/.config/himalaya\n"), bin: "/bin/himalaya" }), {
    status: 504,
    error: "the mail command timed out",
    kind: "timeout",
    detail: "home dir is /home/example/.config/himalaya",
  });

  // A maxBuffer overflow also kills the child, so it must not read as a timeout.
  const flushed = Object.assign(new Error("stdout maxBuffer length exceeded"), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", killed: true });
  assert.deepEqual(await run("mail.archive", { account: "acme", id: "9" }, { execFile: (_p, _a, _o, cb) => cb(flushed, "", ""), bin: "/bin/himalaya" }), {
    status: 502,
    error: "the mail command printed too much output",
    kind: "output",
    detail: "stdout maxBuffer length exceeded",
  });

  const old = process.env.CANVAS_HIMALAYA_BIN;
  process.env.CANVAS_HIMALAYA_BIN = join(tmpdir(), "no-such-himalaya-for-tests");
  resetHimalayaBin();
  assert.equal(himalayaBin(), "");
  assert.deepEqual(await run("mail.read", { account: "acme", id: "1" }), { status: 503, error: "himalaya not found", kind: "notfound" });
  if (old === undefined) delete process.env.CANVAS_HIMALAYA_BIN;
  else process.env.CANVAS_HIMALAYA_BIN = old;
  resetHimalayaBin();
});

test("himalayaBin wants a regular executable file, absolute PATH entries only, and never caches a miss", () => {
  const dir = mkdtempSync(join(tmpdir(), "canvas-bin-"));
  const oldPath = process.env.PATH;
  const oldPin = process.env.CANVAS_HIMALAYA_BIN;
  const oldCwd = process.cwd();
  try {
    delete process.env.CANVAS_HIMALAYA_BIN;
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const path = join(bin, "himalaya");
    writeFileSync(path, "#!/bin/sh\nexit 0\n");
    chmodSync(path, 0o644);
    process.env.PATH = bin;
    resetHimalayaBin();
    assert.equal(himalayaBin(), "", "a file without the execute bit is not himalaya");

    rmSync(path);
    mkdirSync(path);
    resetHimalayaBin();
    assert.equal(himalayaBin(), "", "a directory named himalaya is not himalaya");
    rmSync(path, { recursive: true });

    process.env.PATH = "/nonexistent-canvas-path-for-tests";
    resetHimalayaBin();
    assert.equal(himalayaBin(), "", "a miss");

    writeFileSync(path, "#!/bin/sh\nexit 0\n");
    chmodSync(path, 0o755);
    process.chdir(bin);
    process.env.PATH = ".";
    assert.equal(himalayaBin(), "", "a relative PATH entry is ignored");

    process.env.PATH = bin;
    assert.equal(himalayaBin(), path, "a later install is found without a restart");

    process.env.CANVAS_HIMALAYA_BIN = path;
    resetHimalayaBin();
    assert.equal(himalayaBin(), path, "the pin wins when it is runnable");
    process.env.CANVAS_HIMALAYA_BIN = bin;
    resetHimalayaBin();
    assert.equal(himalayaBin(), "", "a pin that is not a file is not himalaya");
  } finally {
    process.chdir(oldCwd);
    if (oldPath === undefined) delete process.env.PATH;
    else process.env.PATH = oldPath;
    if (oldPin === undefined) delete process.env.CANVAS_HIMALAYA_BIN;
    else process.env.CANVAS_HIMALAYA_BIN = oldPin;
    resetHimalayaBin();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("himalayaBin re-checks a cached hit and stops using a binary that is gone", () => {
  const dir = mkdtempSync(join(tmpdir(), "canvas-bin-"));
  const oldPath = process.env.PATH;
  const oldPin = process.env.CANVAS_HIMALAYA_BIN;
  try {
    delete process.env.CANVAS_HIMALAYA_BIN;
    const path = join(dir, "himalaya");
    writeFileSync(path, "#!/bin/sh\nexit 0\n");
    chmodSync(path, 0o755);
    process.env.PATH = dir;
    resetHimalayaBin();
    assert.equal(himalayaBin(), path, "a hit is remembered");
    chmodSync(path, 0o644);
    assert.equal(himalayaBin(), "", "a cached hit that lost its execute bit is not used");
    chmodSync(path, 0o755);
    assert.equal(himalayaBin(), path, "and it comes back with the execute bit");
    rmSync(path);
    assert.equal(himalayaBin(), "", "a cached hit that was removed is not used");
  } finally {
    if (oldPath === undefined) delete process.env.PATH;
    else process.env.PATH = oldPath;
    if (oldPin === undefined) delete process.env.CANVAS_HIMALAYA_BIN;
    else process.env.CANVAS_HIMALAYA_BIN = oldPin;
    resetHimalayaBin();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("postDirectAction POSTs to /s/<session>/action with the page's header and reports the answer", async () => {
  const seen = [];
  const okFetch = async (url, init) => {
    seen.push([url, init]);
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  assert.deepEqual(await postDirectAction({ api: "", session: "s-1" }, { op: "mail.read", account: "acme", id: "4" }, { itemId: "ev-1", label: "Mark read" }, okFetch), { ok: true });
  assert.equal(seen[0][0], "/s/s-1/action");
  assert.equal(seen[0][1].method, "POST");
  assert.deepEqual(seen[0][1].headers, { "x-canvas": "1", "content-type": "application/json" });
  assert.equal(seen[0][1].keepalive, true, "the POST survives the page unloading");
  assert.deepEqual(JSON.parse(seen[0][1].body), { direct: { op: "mail.read", account: "acme", id: "4" }, itemId: "ev-1", label: "Mark read" });

  const bad = async () => ({ ok: false, status: 400, text: async () => "unknown action" });
  assert.deepEqual(await postDirectAction({ api: "", session: "s-1" }, { op: "no.op" }, {}, bad), { ok: false, message: "unknown action" });
  const down = async () => {
    throw new Error("socket closed");
  };
  assert.deepEqual(await postDirectAction({ api: "", session: "s-1" }, { op: "no.op" }, {}, down), { ok: false, message: "socket closed" });
  assert.deepEqual(await postDirectAction({ api: "", session: "" }, { op: "no.op" }, {}, okFetch), { ok: false, message: "Nothing to run" });
  assert.equal(seen.length, 1, "no session means no request");
});

test("POST /s/<id>/action needs the page's header, a real session, and an allowlisted op", async () => {
  const root = mkdtempSync(join(tmpdir(), "canvas-action-"));
  const session = join(root, "s-act");
  mkdirSync(session, { recursive: true });
  writeFileSync(join(session, "meta.json"), JSON.stringify({ name: "act", pid: process.pid, started: new Date().toISOString() }));
  const argsLog = join(root, "himalaya-args.txt");
  const bin = join(root, "himalaya");
  writeFileSync(
    bin,
    `#!/bin/sh\nprintf '%s\\n' "$@" > '${argsLog}'\ncase "$*" in *" 13") echo "cannot open /home/example/.config/himalaya/config.toml" >&2; exit 3;; esac\n`,
  );
  chmodSync(bin, 0o755);
  const daemonLog = join(root, "daemon.log");
  const logFd = openSync(daemonLog, "a");
  const port = await freePort();
  const child = spawn(process.execPath, [DAEMON, "--port", String(port), "--root", root, "--omarchy", join(root, "none"), "--peers", join(root, "peers"), "--version", "ta"], {
    stdio: ["ignore", "ignore", logFd],
    env: { ...process.env, CANVAS_HIMALAYA_BIN: bin },
  });
  try {
    let up = false;
    for (let i = 0; i < 60 && !up; i++) {
      await new Promise((r) => setTimeout(r, 100));
      up = Boolean(await get(port, "/health").catch(() => null));
    }
    assert.ok(up, "the daemon is up");

    assert.equal((await postJson(port, "/s/s-act/action", { direct: { op: "mail.read", account: "acme", id: "4" } }, {})).status, 403);
    assert.equal((await postJson(port, "/s/nope/action", { direct: { op: "mail.read", account: "acme", id: "4" } })).status, 404);
    assert.equal((await postJson(port, "/s/s-act/action", { direct: { op: "mail.delete", account: "acme", id: "4" } })).status, 400);
    assert.equal((await postJson(port, "/s/s-act/action", { direct: { op: "mail.archive", account: "acme", id: "4; rm -rf /" } })).status, 400);
    assert.equal((await postJson(port, "/s/s-act/action", { direct: { op: "mail.archive", account: "--help", id: "4" } })).status, 400);
    assert.equal((await postJson(port, "/s/s-act/action", { direct: "mail.read" })).status, 400);
    assert.equal((await postJson(port, "/s/s-act/action", {})).status, 400);

    // An ended or dead session takes nothing, exactly like /s/<id>/send.
    const ended = join(root, "s-ended");
    mkdirSync(ended, { recursive: true });
    writeFileSync(join(ended, "meta.json"), JSON.stringify({ name: "gone", pid: process.pid, ended: new Date().toISOString() }));
    assert.equal((await postJson(port, "/s/s-ended/action", { direct: { op: "mail.read", account: "acme", id: "4" } })).status, 409);
    const stale = join(root, "s-stale");
    mkdirSync(stale, { recursive: true });
    writeFileSync(join(stale, "meta.json"), JSON.stringify({ name: "stale", pid: 9_000_000_000 }));
    assert.equal((await postJson(port, "/s/s-stale/action", { direct: { op: "mail.read", account: "acme", id: "4" } })).status, 409);

    const good = await postJson(port, "/s/s-act/action", { direct: { op: "mail.archive", account: "acme", id: "42" }, itemId: "ev-1", label: "Archive" });
    assert.equal(good.status, 200);
    assert.deepEqual(JSON.parse(good.body), { ok: true });
    assert.deepEqual(readFileSync(argsLog, "utf8").trim().split("\n"), ["message", "move", "-a", "acme", "Archive", "42"]);

    const read = await postJson(port, "/s/s-act/action", { direct: { op: "mail.read", account: "acme", id: "7" } });
    assert.equal(read.status, 200);
    assert.deepEqual(readFileSync(argsLog, "utf8").trim().split("\n"), ["flag", "add", "-a", "acme", "7", "seen"]);

    // A failure is a fixed line for the page; himalaya's own words stay in the log.
    const failed = await postJson(port, "/s/s-act/action", { direct: { op: "mail.archive", account: "acme", id: "13" } });
    assert.equal(failed.status, 502);
    assert.equal(failed.body, "the mail command failed (exit 3)");
    assert.doesNotMatch(failed.body, /config\.toml|\/home\/example/);

    const said = readFileSync(daemonLog, "utf8");
    assert.match(said, /canvas action: mail\.archive acme 42 ok/);
    assert.match(said, /canvas action: mail\.read acme 7 ok/);
    assert.match(said, /canvas action: mail\.delete acme 4 error 400/);
    assert.match(said, /canvas action: mail\.archive acme 13 error 502 \(/);
    assert.doesNotMatch(said, /rm -rf/, "a refused value never reaches the log as typed");
  } finally {
    child.kill();
    closeSync(logFd);
    rmSync(root, { recursive: true, force: true });
  }
});
