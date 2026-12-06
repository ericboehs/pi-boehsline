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

import { argvFor, himalayaBin, resetHimalayaBin, resetUndoStore, run, UNDO_TTL_MS } from "../extensions/canvas/actions.mjs";
import { recordDone } from "../extensions/canvas/daemon.mjs";
import { postDirectAction, postUndone } from "../extensions/canvas/nav.mjs";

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

const UNDO_TOKEN_RE = /^[A-Za-z0-9_-]{16,64}$/;
const TOKEN = "undoTokenForTests0123";
const HEADERS_OUT = "Message-ID: <abc.123@example.com>\nSubject: Release 4.16\nFrom: Dana Park <dana@example.com>\n\nBody here.\n";

function fakeHimalaya(state = {}) {
  const calls = [];
  const exec = (_path, argv, _opts, cb) => {
    calls.push(argv);
    const [first, second] = argv;
    if (first === "message" && second === "read") {
      const folder = argv.includes("-f") ? argv[argv.indexOf("-f") + 1] : "";
      const id = argv.at(-1);
      if (state.readFails) return cb(Object.assign(new Error("exit 1"), { code: 1 }), "", "cannot read");
      if (!folder) return cb(null, state.headers ?? HEADERS_OUT, "");
      return cb(null, id === "9" || (state.secondPage && id === "7") ? HEADERS_OUT : "Message-ID: <other.999@example.com>\n\nBody here.\n", "");
    }
    if (first === "envelope") {
      if (state.empty) return cb(null, "[]", "");
      if (argv.includes("from")) return cb(null, JSON.stringify([{ id: "7", subject: "Release 4.16", from: { addr: "dana@example.com" } }]), "");
      if (state.secondPage) return cb(null, JSON.stringify([{ id: "8", subject: "Something else", from: { addr: "other@example.com" } }]), "");
      return cb(null, JSON.stringify([{ id: "8", subject: "Release 4.16", from: { addr: "dana@example.com" } }, { id: "9", subject: "Release 4.16", from: { addr: "dana@example.com" } }]), "");
    }
    if (state.undoMoveFails && argv.includes("-f")) return cb(Object.assign(new Error("exit 5"), { code: 5 }), "", "cannot move");
    if (state.moveFails) return cb(Object.assign(new Error("exit 5"), { code: 5 }), "", "cannot move");
    return cb(null, "", "");
  };
  return { calls, exec };
}

test("the allowlist builds an exact argv and refuses anything else before execFile", async () => {
  const calls = [];
  const exec = (path, argv, opts, cb) => {
    calls.push({ path, argv, opts });
    cb(null, "", "");
  };
  assert.deepEqual(await run("mail.archive", { account: "acme", id: "42" }, { execFile: exec, bin: "/bin/himalaya" }), { ok: true });
  assert.deepEqual(calls[0].argv, ["message", "read", "--preview", "-H", "Message-ID", "-H", "Subject", "-H", "From", "-a", "acme", "42"], "the Message-ID is read before the move, so it can be undone");
  assert.deepEqual(calls[1].argv, ["message", "move", "-a", "acme", "Archive", "42"]);
  assert.equal(calls[0].path, "/bin/himalaya");
  assert.equal(calls[0].opts.timeout, 15_000);
  assert.equal(calls[1].opts.maxBuffer, 8 * 1024);

  assert.deepEqual(await run("mail.read", { account: "acme", id: 7 }, { execFile: exec, bin: "/bin/himalaya" }), { ok: true });
  assert.deepEqual(calls[2].argv, ["flag", "add", "-a", "acme", "7", "seen"], "a numeric id becomes argv text");

  assert.deepEqual(await run("mail.trash", { account: "acme", id: "42" }, { execFile: exec, bin: "/bin/himalaya" }), { ok: true });
  assert.deepEqual(calls[4].argv, ["message", "move", "-a", "acme", "Trash", "42"], "mail.trash moves to Trash");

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
    ["mail.undo", { account: "acme", token: "short" }],
    ["mail.undo", { account: "acme", token: "x".repeat(65) }],
    ["mail.undo", { account: "acme", token: "bad token with spaces!" }],
    ["mail.undo", { account: "acme", token: "$(id)$(id)$(id)$(id)" }],
    ["mail.undo", { account: "acme" }],
    ["mail.undo", { account: "acme", token: TOKEN, id: "4" }],
    ["mail.undo", { account: "acme", token: TOKEN, folder: "Archive" }],
    ["mail.undo", { account: "acme; rm -rf /", token: TOKEN }],
    ["mail.undo", { account: "--help", token: TOKEN }],
    ["mail.undo", { account: "acme", token: 12345678901234567890 }],
  ];
  for (const [op, args] of refused) {
    const r = await run(op, args, { execFile: exec, bin: "/bin/himalaya" });
    assert.equal(r.status, 400, `${op} ${JSON.stringify(args)}`);
    assert.equal(typeof r.error, "string");
  }
  assert.equal(calls.length, before, "a refused op never reached execFile");
  assert.equal(argvFor("mail.archive", { account: "_acme", id: "4" }).error, "account must be 1-32 letters, digits, _ or -, starting with a letter or digit", "the 400 names the real rule");
  assert.equal(argvFor("mail.undo", { account: "acme", token: "short" }).error, "token must be 16-64 letters, digits, _ or -");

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
  assert.deepEqual(argvFor("mail.undo", { account: "acme", token: TOKEN }).undo, { account: "acme", token: TOKEN }, "undo builds no argv of its own: it looks the token up");
  assert.equal(argvFor("mail.undo", { account: "acme", token: TOKEN }).argv, undefined);
});

test("a move hands back a token, and Undo moves the message back by Message-ID", async () => {
  resetUndoStore();
  const { calls, exec } = fakeHimalaya();
  const opts = { execFile: exec, bin: "/bin/himalaya", session: "s-1" };
  const archived = await run("mail.archive", { account: "acme", id: "42" }, opts);
  assert.equal(archived.ok, true);
  assert.match(archived.undo, UNDO_TOKEN_RE, "the token is 16-64 url-safe text");

  assert.deepEqual(await run("mail.undo", { account: "acme", token: archived.undo }, opts), { ok: true });
  assert.ok(
    calls.some((argv) => argv.includes("envelope") && argv.join(" ") === "envelope list -a acme -f Archive --page-size 200 --output json"),
    "the moved folder is listed, 200 envelopes at most",
  );
  assert.deepEqual(calls.at(-1), ["message", "move", "-a", "acme", "-f", "Archive", "INBOX", "9"], "back to INBOX from Archive, the envelope whose Message-ID matches, not the first with that subject");
});

test("an undo token is single use, session-scoped and expires, each with its own fixed line", async (t) => {
  resetUndoStore();
  const { calls, exec } = fakeHimalaya();
  const s1 = { execFile: exec, bin: "/bin/himalaya", session: "s-1" };
  const s2 = { execFile: exec, bin: "/bin/himalaya", session: "s-2" };

  const one = await run("mail.archive", { account: "acme", id: "42" }, s1);
  assert.deepEqual(await run("mail.undo", { account: "acme", token: one.undo }, s1), { ok: true });
  const moved = calls.length;
  assert.deepEqual(await run("mail.undo", { account: "acme", token: one.undo }, s1), { status: 404, error: "that undo has expired" }, "a token is single use");
  assert.equal(calls.length, moved, "and a spent token never reaches himalaya");

  const two = await run("mail.archive", { account: "acme", id: "42" }, s1);
  assert.deepEqual(await run("mail.undo", { account: "acme", token: two.undo }, s2), { status: 404, error: "that undo has expired" }, "another canvas session cannot use it");
  assert.deepEqual(await run("mail.undo", { account: "other", token: two.undo }, s1), { status: 404, error: "that undo has expired" }, "nor can another account");
  assert.deepEqual(await run("mail.undo", { account: "acme", token: two.undo }, s1), { ok: true }, "the session that ran it still can");

  const three = await run("mail.archive", { account: "acme", id: "42" }, s1);
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"] });
  t.mock.timers.setTime(now);
  t.mock.timers.tick(UNDO_TTL_MS);
  assert.deepEqual(await run("mail.undo", { account: "acme", token: three.undo }, s1), { status: 404, error: "that undo has expired" }, "the token is good for ten minutes");
});

test("an undo of a message that is no longer there says so and keeps the token", async () => {
  resetUndoStore();
  const gone = fakeHimalaya({ empty: true });
  const opts = { execFile: gone.exec, bin: "/bin/himalaya", session: "s-1" };
  const archived = await run("mail.archive", { account: "acme", id: "42" }, opts);
  assert.deepEqual(await run("mail.undo", { account: "acme", token: archived.undo }, opts), { status: 404, error: "the message is not in Archive any more" });
  const listed = gone.calls.length;
  assert.deepEqual(await run("mail.undo", { account: "acme", token: archived.undo }, opts), { status: 404, error: "the message is not in Archive any more" }, "a miss does not spend the token");
  assert.ok(gone.calls.length > listed, "it looks again");
});

test("a failed undo move is a fixed line and leaves the token usable, and a move with no Message-ID has no Undo", async () => {
  resetUndoStore();
  const stuck = fakeHimalaya({ undoMoveFails: true });
  const opts = { execFile: stuck.exec, bin: "/bin/himalaya", session: "s-1" };
  const trashed = await run("mail.trash", { account: "acme", id: "42" }, opts);
  assert.equal(trashed.ok, true);
  assert.deepEqual(await run("mail.undo", { account: "acme", token: trashed.undo }, opts), { status: 502, error: "the mail command failed (exit 5)", kind: "exit", detail: "cannot move" });
  assert.deepEqual(stuck.calls.at(-1), ["message", "move", "-a", "acme", "-f", "Trash", "INBOX", "9"], "a trash undo comes back from Trash");
  assert.equal((await run("mail.undo", { account: "acme", token: trashed.undo }, opts)).status, 502, "the token survives a failed move");

  resetUndoStore();
  const blind = fakeHimalaya({ readFails: true });
  const alone = { execFile: blind.exec, bin: "/bin/himalaya", session: "s-1" };
  assert.deepEqual(await run("mail.archive", { account: "acme", id: "42" }, alone), { ok: true }, "no readable Message-ID still archives, just without an Undo");
  assert.equal(blind.calls.length, 2, "the failed read, then the move");
});

test("an undo whose message fell off the newest page lists the folder again, filtered by its sender", async () => {
  resetUndoStore();
  const { calls, exec } = fakeHimalaya({ secondPage: true });
  const opts = { execFile: exec, bin: "/bin/himalaya", session: "s-1" };
  const archived = await run("mail.archive", { account: "acme", id: "42" }, opts);
  assert.deepEqual(await run("mail.undo", { account: "acme", token: archived.undo }, opts), { ok: true });
  const lists = calls.filter((argv) => argv[0] === "envelope");
  assert.equal(lists.length, 2, "the plain page, then one narrowed to the sender");
  assert.deepEqual(lists[1], ["envelope", "list", "-a", "acme", "-f", "Archive", "--page-size", "200", "--output", "json", "from", "dana@example.com"]);
  assert.deepEqual(calls.at(-1), ["message", "move", "-a", "acme", "-f", "Archive", "INBOX", "7"], "and that page's Message-ID match comes back");

  resetUndoStore();
  const odd = fakeHimalaya({ secondPage: true, headers: "Message-ID: <abc.123@example.com>\nSubject: Release 4.16\nFrom: Dana Park\n\nBody here.\n" });
  const loose = { execFile: odd.exec, bin: "/bin/himalaya", session: "s-1" };
  const another = await run("mail.archive", { account: "acme", id: "42" }, loose);
  assert.deepEqual(await run("mail.undo", { account: "acme", token: another.undo }, loose), { status: 404, error: "the message is not in Archive any more" }, "a sender that is not an address is never a query");
  assert.equal(odd.calls.filter((argv) => argv[0] === "envelope").length, 1, "so the folder is listed once");
});

test("an undo needs the session that ran the action, and the store keeps at most 500 tokens", async () => {
  resetUndoStore();
  const { calls, exec } = fakeHimalaya();
  const anon = { execFile: exec, bin: "/bin/himalaya" };
  assert.deepEqual(await run("mail.archive", { account: "acme", id: "42" }, anon), { ok: true }, "a move outside a canvas session offers no Undo");
  const before = calls.length;
  assert.deepEqual(await run("mail.undo", { account: "acme", token: TOKEN }, anon), { status: 404, error: "that undo has expired" });
  assert.equal(calls.length, before, "an empty session never reaches himalaya");

  resetUndoStore();
  const opts = { execFile: exec, bin: "/bin/himalaya", session: "s-1" };
  const first = await run("mail.archive", { account: "acme", id: "42" }, opts);
  for (let i = 0; i < 500; i++) assert.equal((await run("mail.archive", { account: "acme", id: "42" }, opts)).ok, true);
  assert.deepEqual(await run("mail.undo", { account: "acme", token: first.undo }, opts), { status: 404, error: "that undo has expired" }, "the oldest token is dropped at 500");
  const newest = await run("mail.archive", { account: "acme", id: "42" }, opts);
  assert.deepEqual(await run("mail.undo", { account: "acme", token: newest.undo }, opts), { ok: true }, "and the newest one still works");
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
  assert.deepEqual(await postDirectAction({ api: "", session: "s-1" }, { op: "mail.undo", account: "acme", token: TOKEN }, {}, async () => ({ ok: true, status: 200, json: async () => ({ ok: true, undo: TOKEN }) })), { ok: true, undo: TOKEN }, "the undo token comes back to the page");
  assert.deepEqual(await postDirectAction({ api: "", session: "s-1" }, { op: "mail.undo", account: "acme", token: TOKEN }, {}, async () => ({ ok: true, status: 200, json: async () => ({ ok: true, undo: "<b>not a token</b>" }) })), { ok: true }, "anything but the token shape is dropped");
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
    `#!/bin/sh\nprintf '%s\\n' "$@" > '${argsLog}'\nif [ "$1" = message ] && [ "$2" = read ]; then\n  printf 'Message-ID: <abc.123@example.com>\\nSubject: Release 4.16\\nFrom: Dana Park <dana@example.com>\\n\\nBody here.\\n'\n  exit 0\nfi\nif [ "$1" = envelope ]; then\n  printf '[{"id":"9","subject":"Release 4.16","from":{"name":"Dana Park","addr":"dana@example.com"}}]\\n'\n  exit 0\nfi\ncase "$*" in *" 13") echo "cannot open /home/example/.config/himalaya/config.toml" >&2; exit 3;; esac\n`,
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
    const archived = JSON.parse(good.body);
    assert.equal(archived.ok, true);
    assert.match(archived.undo, UNDO_TOKEN_RE, "the move hands the page an undo token");
    assert.deepEqual(readFileSync(argsLog, "utf8").trim().split("\n"), ["message", "move", "-a", "acme", "Archive", "42"]);

    const read = await postJson(port, "/s/s-act/action", { direct: { op: "mail.read", account: "acme", id: "7" } });
    assert.equal(read.status, 200);
    assert.deepEqual(readFileSync(argsLog, "utf8").trim().split("\n"), ["flag", "add", "-a", "acme", "7", "seen"]);

    const other = join(root, "s-other");
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, "meta.json"), JSON.stringify({ name: "other", pid: process.pid, started: new Date().toISOString() }));
    assert.equal((await postJson(port, "/s/s-other/action", { direct: { op: "mail.undo", account: "acme", token: archived.undo } })).status, 404, "another session's page cannot undo it");
    assert.equal((await postJson(port, "/s/s-act/action", { direct: { op: "mail.undo", account: "acme", token: "short" } })).status, 400);

    const undone = await postJson(port, "/s/s-act/action", { direct: { op: "mail.undo", account: "acme", token: archived.undo } });
    assert.equal(undone.status, 200);
    assert.deepEqual(JSON.parse(undone.body), { ok: true });
    assert.deepEqual(readFileSync(argsLog, "utf8").trim().split("\n"), ["message", "move", "-a", "acme", "-f", "Archive", "INBOX", "9"], "back to INBOX, by the id that matched the Message-ID");
    assert.equal((await postJson(port, "/s/s-act/action", { direct: { op: "mail.undo", account: "acme", token: archived.undo } })).status, 404, "and the token is spent");

    // A failure is a fixed line for the page; himalaya's own words stay in the log.
    const failed = await postJson(port, "/s/s-act/action", { direct: { op: "mail.archive", account: "acme", id: "13" } });
    assert.equal(failed.status, 502);
    assert.equal(failed.body, "the mail command failed (exit 3)");
    assert.doesNotMatch(failed.body, /config\.toml|\/home\/example/);

    const said = readFileSync(daemonLog, "utf8");
    assert.match(said, /canvas action: mail\.archive acme 42 ok/);
    assert.match(said, /canvas action: mail\.undo acme - ok/);
    assert.match(said, /canvas action: mail\.undo acme - error 404/);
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

test("postDirectAction names the section it was drawn in, and postUndone asks for the id to be forgotten", async () => {
  const seen = [];
  const okFetch = async (url, init) => {
    seen.push([url, init]);
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  const cfg = { api: "", session: "s-1" };
  await postDirectAction(cfg, { op: "mail.read", account: "acme", id: "4" }, { itemId: "ev-1", label: "Mark read", section: "inbox" }, okFetch);
  assert.deepEqual(JSON.parse(seen[0][1].body), { direct: { op: "mail.read", account: "acme", id: "4" }, itemId: "ev-1", label: "Mark read", section: "inbox" });
  for (const bad of ["bad section!", "x".repeat(65), "", "a/b"]) {
    await postDirectAction(cfg, { op: "mail.read", account: "acme", id: "4" }, { itemId: "ev-1", section: bad }, okFetch);
    assert.equal(JSON.parse(seen.at(-1)[1].body).section, undefined, `${JSON.stringify(bad)} is not a section the daemon would take`);
  }

  assert.deepEqual(await postUndone(cfg, { itemId: "ev-1", section: "inbox" }, okFetch), { ok: true });
  assert.deepEqual(JSON.parse(seen.at(-1)[1].body), { undone: true, itemId: "ev-1", section: "inbox" });
  const before = seen.length;
  assert.deepEqual(await postUndone(cfg, { section: "inbox" }, okFetch), { ok: false, message: "Nothing to run" });
  assert.deepEqual(await postUndone({ api: "", session: "" }, { itemId: "ev-1" }, okFetch), { ok: false, message: "Nothing to run" });
  assert.equal(seen.length, before, "no item or no session means no request");

  for (const odd of ["caf\u00e9", "x".repeat(41), "ev\t1"]) {
    await postDirectAction(cfg, { op: "mail.read", account: "acme", id: "4" }, { itemId: odd, section: "inbox" }, okFetch);
    assert.equal(JSON.parse(seen.at(-1)[1].body).itemId, undefined, `${JSON.stringify(odd)} is not an id the daemon would record`);
    assert.equal(JSON.parse(seen.at(-1)[1].body).section, "inbox", "the section still rides along");
  }
  assert.deepEqual(await postUndone(cfg, { itemId: "caf\u00e9", section: "inbox" }, okFetch), { ok: false, message: "Nothing to run" }, "an id the daemon would refuse is never sent as an undone");
  await postDirectAction(cfg, { op: "mail.read", account: "acme", id: "4" }, { itemId: 7, section: "inbox" }, okFetch);
  assert.equal(JSON.parse(seen.at(-1)[1].body).itemId, "7", "a number rides along as the string the daemon takes");
});

const WIDGET_SECTIONS = [{ id: "inbox", title: "Inbox", kind: "widget", file: "inbox.widget", at: "2026-01-01T00:00:00.000Z" }];

test("recordDone writes under the root it is given, never the daemon's own", () => {
  const root = mkdtempSync(join(tmpdir(), "canvas-done-root-"));
  try {
    mkdirSync(join(root, "s-1"), { recursive: true });
    writeFileSync(join(root, "s-1", "sections.json"), JSON.stringify(WIDGET_SECTIONS, null, 2));
    assert.equal(recordDone(root, "s-1", { section: "inbox", item: "ev-1", op: "mail.archive" }), true);
    assert.deepEqual(doneOf(root, "s-1"), [{ id: "ev-1", op: "mail.archive" }]);
    assert.equal(recordDone(root, "nope", { section: "inbox", item: "ev-2", op: "mail.archive" }), false, "a session that isn't there records nothing");
    assert.equal(recordDone(join(root, "nowhere"), "s-1", { section: "inbox", item: "ev-3", op: "mail.archive" }), false, "a session outside that root records nothing");
    assert.deepEqual(doneOf(root, "s-1"), [{ id: "ev-1", op: "mail.archive" }], "and writes nothing");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function doneRoot() {
  const root = mkdtempSync(join(tmpdir(), "canvas-done-"));
  for (const id of ["s-done", "s-other"]) {
    const dir = join(root, id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "meta.json"), JSON.stringify({ name: id, pid: process.pid, started: new Date().toISOString() }));
    writeFileSync(join(dir, "sections.json"), JSON.stringify(WIDGET_SECTIONS, null, 2));
    writeFileSync(join(dir, "inbox.widget"), JSON.stringify({ type: "triage-deck", items: [{ id: "ev-1", source: "email", title: "Sign-off" }] }));
  }
  const bin = join(root, "himalaya");
  writeFileSync(bin, `#!/bin/sh\ncase "$*" in *" 13") exit 3;; esac\nexit 0\n`);
  chmodSync(bin, 0o755);
  return { root, bin };
}

async function daemonOn(root, bin) {
  const logFd = openSync(join(root, "daemon.log"), "a");
  const port = await freePort();
  const child = spawn(process.execPath, [DAEMON, "--port", String(port), "--root", root, "--omarchy", join(root, "none"), "--peers", join(root, "peers"), "--version", "ta"], {
    stdio: ["ignore", "ignore", logFd],
    env: { ...process.env, CANVAS_HIMALAYA_BIN: bin },
  });
  let up = false;
  for (let i = 0; i < 60 && !up; i++) {
    await new Promise((r) => setTimeout(r, 100));
    up = Boolean(await get(port, "/health").catch(() => null));
  }
  closeSync(logFd);
  return { port, up, stop: () => child.kill() };
}

const doneOf = (root, id) => JSON.parse(readFileSync(join(root, id, "sections.json"), "utf8")).find((s) => s.id === "inbox")?.done;
const sectionsOf = (root, id) => JSON.parse(readFileSync(join(root, id, "sections.json"), "utf8"));

function waitFor(fn, ms = 3000) {
  return new Promise((ok) => {
    const until = Date.now() + ms;
    const tick = () => {
      if (fn()) return ok(true);
      if (Date.now() > until) return ok(false);
      setTimeout(tick, 50);
    };
    tick();
  });
}
test("the daemon records a handled item in its own section, only on success, capped and per session", async () => {
  const { root, bin } = doneRoot();
  const d = await daemonOn(root, bin);
  try {
    assert.ok(d.up, "the daemon is up");
    const action = (body) => postJson(d.port, "/s/s-done/action", { direct: { op: "mail.archive", account: "acme", id: "42" }, ...body });

    assert.equal((await action({ itemId: "ev-1", section: "bad section!" })).status, 200);
    assert.equal(doneOf(root, "s-done"), undefined, "a section id that isn't shaped like one records nothing");
    assert.equal((await action({ itemId: "ev-1", section: "nope" })).status, 200);
    assert.equal(doneOf(root, "s-done"), undefined, "a section this session does not have records nothing");
    assert.equal((await action({ itemId: 7, section: "inbox" })).status, 200);
    assert.equal(doneOf(root, "s-done"), undefined, "an item id that isn't a string records nothing");
    assert.equal((await action({ itemId: "x".repeat(41), section: "inbox" })).status, 200);
    assert.equal(doneOf(root, "s-done"), undefined, "an item id over 40 characters records nothing");

    const failed = await postJson(d.port, "/s/s-done/action", { direct: { op: "mail.archive", account: "acme", id: "13" }, itemId: "ev-2", section: "inbox" });
    assert.equal(failed.status, 502);
    assert.equal(doneOf(root, "s-done"), undefined, "a failed action records nothing");

    assert.equal((await action({ itemId: "ev-1", section: "inbox" })).status, 200);
    assert.deepEqual(doneOf(root, "s-done"), [{ id: "ev-1", op: "mail.archive" }]);
    assert.deepEqual(JSON.parse(readFileSync(join(root, "s-done", "inbox.widget"), "utf8")).items, [{ id: "ev-1", source: "email", title: "Sign-off" }], "the spec is never touched");

    await action({ itemId: "ev-1", section: "inbox" });
    assert.deepEqual(doneOf(root, "s-done"), [{ id: "ev-1", op: "mail.archive" }], "the same id is recorded once");

    await postJson(d.port, "/s/s-other/action", { direct: { op: "mail.read", account: "acme", id: "9" }, itemId: "ev-9", section: "inbox" });
    assert.deepEqual(doneOf(root, "s-other"), [{ id: "ev-9", op: "mail.read" }]);
    assert.deepEqual(doneOf(root, "s-done"), [{ id: "ev-1", op: "mail.archive" }], "a done item stays with its own session");

    const many = Array.from({ length: 500 }, (_, i) => ({ id: `d-${i}`, op: "mail.read" }));
    writeFileSync(join(root, "s-done", "sections.json"), JSON.stringify([{ ...WIDGET_SECTIONS[0], done: many }], null, 2));
    await action({ itemId: "newest", section: "inbox" });
    const capped = doneOf(root, "s-done");
    assert.equal(capped.length, 500, "the done list keeps 500 entries");
    assert.equal(capped[0].id, "d-1", "the oldest makes room for the newest");
    assert.deepEqual(capped.at(-1), { id: "newest", op: "mail.archive" });

    assert.equal((await postJson(d.port, "/s/s-done/action", { undone: true, section: "inbox" })).status, 400, "undone needs an itemId");
    assert.equal((await postJson(d.port, "/s/s-done/action", { undone: true, itemId: "newest", section: "inbox" })).status, 200);
    assert.equal(doneOf(root, "s-done").some((x) => x.id === "newest"), false, "an undone id leaves the list");

    writeFileSync(join(root, "s-done", "sections.json"), JSON.stringify([{ ...WIDGET_SECTIONS[0], at: "2026-01-02T00:00:00.000Z" }], null, 2));
    await action({ itemId: "again", section: "inbox" });
    assert.deepEqual(doneOf(root, "s-done"), [{ id: "again", op: "mail.archive" }], "a re-post starts the list empty");
    assert.equal(sectionsOf(root, "s-done")[0].at, "2026-01-02T00:00:00.000Z", "a done write is not a re-post: it keeps the entry's own stamp");
  } finally {
    d.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a recorded item reaches a live page as a section change, once, and an undone one does too", async () => {
  const { root, bin } = doneRoot();
  const d = await daemonOn(root, bin);
  const stream = { said: "", close: () => {} };
  try {
    assert.ok(d.up, "the daemon is up");
    const req = request({ host: "127.0.0.1", port: d.port, path: "/api/s/s-done/events", method: "GET", headers: { host: `127.0.0.1:${d.port}` } }, (res) => {
      res.setEncoding("utf8");
      res.on("data", (chunk) => (stream.said += chunk));
    });
    req.on("error", () => {});
    req.end();
    stream.close = () => req.destroy();
    assert.ok(await waitFor(() => stream.said.includes("event: hello")), "the page is subscribed");

    await postJson(d.port, "/s/s-done/action", { direct: { op: "mail.archive", account: "acme", id: "42" }, itemId: "ev-1", section: "inbox" });
    assert.ok(await waitFor(() => stream.said.includes("event: changed")), "the page hears that its section changed");
    await new Promise((r) => setTimeout(r, 300));
    const first = stream.said.split("event: changed").length - 1;
    assert.equal(first, 1, "one write is one change");

    await postJson(d.port, "/s/s-done/action", { undone: true, itemId: "ev-1", section: "inbox" });
    assert.ok(await waitFor(() => stream.said.split("event: changed").length - 1 === 2), "undoing it is a change too");
    await new Promise((r) => setTimeout(r, 300));
    const second = stream.said.split("event: changed").length - 1;
    await postJson(d.port, "/s/s-done/action", { undone: true, itemId: "ev-1", section: "inbox" });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(stream.said.split("event: changed").length - 1, second, "an undone id that was never recorded is no change at all");
  } finally {
    stream.close();
    d.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
