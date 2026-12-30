/**
 * The canvas daemon's guards: bad paths can't crash it (N4), no key but
 * loopback, the Host check, no CORS and the page's header and Origin on
 * POSTs (N5), and its files, folders and environment stay
 * private (N6). Every daemon here runs on a spare port with a temp root;
 * nothing touches ~/.pi/canvas or port 8790.
 */

import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, appendFileSync, closeSync, readFileSync, rmSync, statSync, symlinkSync, linkSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import { renderMarkdown } from "../extensions/canvas/render.mjs";

const ROOT_DIR = fileURLToPath(new URL("..", import.meta.url));
const DAEMON = join(ROOT_DIR, "extensions/canvas/daemon.mjs");

async function freePort() {
  const s = createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

// index.ts reads PI_CANVAS_PORT once, at import: point it at a port of this
// file's own before loading it, so nothing here can reach a real daemon.
const FAKE_PORT = await freePort();
process.env.PI_CANVAS_PORT = String(FAKE_PORT);
// And a root of its own for the whole file: a fire-and-forget ensureDaemon that
// outlives its test must never fall back to ~/.pi/canvas.
const FILE_ROOT = mkdtempSync(join(tmpdir(), "canvas-sec-file-"));
process.env.PI_CANVAS_ROOT = FILE_ROOT;
delete process.env.PI_SUBAGENT_CHILD;
delete process.env.PI_CANVAS;
const canvas = await import("../extensions/canvas/index.ts");
const daemon = await import("../extensions/canvas/daemon.mjs");
after(() => {
  // A daemon a stray ensureDaemon started there: stop exactly that pid.
  try {
    const { pid, port } = JSON.parse(readFileSync(join(FILE_ROOT, ".daemon.json"), "utf8"));
    if (port === FAKE_PORT && Number.isInteger(pid)) process.kill(pid, "SIGTERM");
  } catch {}
  rmSync(FILE_ROOT, { recursive: true, force: true });
});

function get(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

function post(port, path, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method: "POST", headers: { host: `127.0.0.1:${port}`, "content-type": "application/json", ...headers } }, (res) => {
      res.resume();
      res.on("end", () => resolve({ status: res.statusCode }));
    });
    req.on("error", reject);
    req.end(typeof body === "string" ? body : JSON.stringify(body));
  });
}

/** A daemon on a spare port with `root`; resolves once /health answers. */
async function startDaemon(root, version = "sec") {
  const port = await freePort();
  const child = spawn(process.execPath, [DAEMON, "--port", String(port), "--root", root, "--omarchy", join(root, "none"), "--meeting", join(root, "no-meeting"), "--version", version], { stdio: "ignore" });
  for (let i = 0; i < 50; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (await get(port, "/health").catch(() => undefined)) break;
  }
  const stop = () =>
    new Promise((r) => {
      if (child.exitCode !== null) return r();
      child.once("exit", r);
      child.kill();
    });
  return { port, child, stop };
}

function tempRoot() {
  const root = mkdtempSync(join(tmpdir(), "canvas-sec-"));
  mkdirSync(join(root, "s1"));
  writeFileSync(join(root, "s1", "meta.json"), JSON.stringify({ id: "s1", pid: process.pid, name: "secret session" }));
  writeFileSync(join(root, "s1", "sections.json"), JSON.stringify([{ id: "a", title: "A", kind: "markdown", file: "a.md" }]));
  writeFileSync(join(root, "s1", "a.md"), "# private");
  writeFileSync(join(root, "s1", "reply.json"), JSON.stringify({ text: "private reply" }));
  return root;
}

// ── N6 ──────────────────────────────────────────────────────────────────────

test("N6: a section file route serves a plain file only: a symlink, a hard link or a FIFO is a 404", { timeout: 30_000 }, async () => {
  const root = tempRoot();
  // Outside the session folder: what a planted link would reach.
  const secret = join(root, "secret.pem");
  writeFileSync(secret, "-----BEGIN PRIVATE KEY-----\n");
  symlinkSync(secret, join(root, "s1", "leak.txt"));
  linkSync(secret, join(root, "s1", "hard.txt"));
  execFileSync("mkfifo", [join(root, "s1", "pipe.txt")]);
  const d = await startDaemon(root);
  try {
    assert.equal((await get(d.port, "/s/s1/f/a.md")).body, "# private", "an ordinary file still serves");
    for (const [name, why] of [["leak.txt", "a symlink"], ["hard.txt", "a hard link (nlink 2)"], ["pipe.txt", "a FIFO"]]) {
      const r = await get(d.port, `/s/s1/f/${name}`);
      assert.equal(r.status, 404, `${name}: ${why} is not a section file`);
      assert.ok(!r.body.includes("PRIVATE KEY"), `${name}: nothing of the file behind it`);
    }
    assert.equal(d.child.exitCode, null, "still running");
    assert.equal((await get(d.port, "/health")).status, 200, "still serving");
  } finally {
    await d.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("N6: a hard link to a secret gets no diff and no copy onto the page", async () => {
  const dir = mkdtempSync(join(tmpdir(), "canvas-hard-"));
  try {
    const home = join(dir, "home");
    mkdirSync(join(home, ".ssh"), { recursive: true });
    writeFileSync(join(home, ".ssh", "id_ed25519"), "-----BEGIN PRIVATE KEY-----\nsekrit\n");
    mkdirSync(join(dir, "proj"));
    const d = join(dir, "sess");
    mkdirSync(d);
    const notes = join(dir, "proj", "notes.txt");
    writeFileSync(notes, "plain\n");
    // pi's first edit of an ordinary file: its base is what the file held then.
    canvas.snapshotBase(d, notes);
    // Then `ln ~/.ssh/id_ed25519 notes.txt`: the file's own name says nothing.
    rmSync(notes);
    linkSync(join(home, ".ssh", "id_ed25519"), notes);
    assert.equal(canvas.isSensitivePath(notes), false, "its name says nothing");
    // Refused under its own reason: a pnpm store file or a `cp -l` tree is a
    // hard link too, and calling that "sensitive" only puzzled the reader.
    assert.equal(canvas.diffSkipReason(notes), "hard link", "the file behind it has a second link");
    const out = await canvas.refreshFiles(d, canvas.tallyFiles({}, [{ tool: "edit", path: notes }], join(dir, "proj")), new Set([notes]), join(dir, "proj"));
    assert.deepEqual(out.copies[notes], { skip: "hard link" });
    assert.equal(existsSync(join(d, `cur-${canvas.fileId(notes)}.txt`)), false, "the key is never copied onto the page");
    // The patch is what the page shows, so that is what the claim is about: no
    // base-to-key diff either, just an empty patch and the skip reason.
    const patch = readFileSync(join(d, `diff-${canvas.fileId(notes)}.patch`), "utf8");
    assert.equal(patch, "", "an empty patch, not the key");
    assert.equal(out.diffs[notes].skip, "hard link");

    // An ordinary one-link file still gets both.
    const fine = join(dir, "proj", "plain.txt");
    writeFileSync(fine, "plain\n");
    canvas.snapshotBase(d, fine);
    writeFileSync(fine, "plain\nmore\n");
    const ok = await canvas.refreshFiles(d, canvas.tallyFiles({}, [{ tool: "edit", path: fine }], join(dir, "proj")), new Set([fine]), join(dir, "proj"));
    assert.equal(ok.copies[fine].file, `cur-${canvas.fileId(fine)}.txt`, "and it still gets a copy");
    assert.match(readFileSync(join(d, `diff-${canvas.fileId(fine)}.patch`), "utf8"), /^\+more$/m, "and a patch");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("N6: a link swapped in after the check is not read in the file's place", () => {
  const dir = mkdtempSync(join(tmpdir(), "canvas-swap-"));
  try {
    const outside = join(dir, "outside");
    mkdirSync(outside);
    const secret = join(outside, "private.txt");
    writeFileSync(secret, "-----BEGIN PRIVATE KEY-----\nsekrit\n");
    const proj = join(dir, "proj");
    mkdirSync(proj);
    const fine = join(proj, "plain.txt");
    writeFileSync(fine, "plain\n");
    // notes.txt was realpath'd to plain.txt, then swapped to the key before the
    // open: the descriptor is plain.txt, the path now names the key, and their
    // inodes differ, so nothing is read. "changed" rather than "sensitive", so the
    // label doesn't stick for the session: a later settle tries it again.
    const notes = join(proj, "notes.txt");
    symlinkSync(secret, notes);
    assert.deepEqual(canvas.openPageFile(notes, () => fine), { skip: "changed" }, "the descriptor is not the file the path names");
    // O_NOFOLLOW's own branch: resolving to the link itself, the open refuses it.
    assert.deepEqual(canvas.openPageFile(notes, () => notes), { skip: "unreadable" }, "a link opened as itself is refused, not followed");
    // A folder partway down the path swapped for a link to ~/.ssh after the open:
    // the first realpath names the plain file (which is opened and is the file the
    // path names), and the one after it names the key's folder.
    let calls = 0;
    const home = join(dir, "home");
    mkdirSync(join(home, ".ssh"), { recursive: true });
    writeFileSync(join(home, ".ssh", "config"), "IdentityFile ~/.ssh/id_ed25519\n");
    const swapped = () => (calls++ === 0 ? fine : join(home, ".ssh", "config"));
    assert.deepEqual(canvas.openPageFile(fine, swapped), { skip: "sensitive" }, "a folder swapped in between the open and the check");
    // A mismatch that is gone by the next read is judged again, not skipped.
    const other = join(proj, "other.txt");
    writeFileSync(other, "other\n");
    let tries = 0;
    const flaky = () => (tries++ === 0 ? other : fine);
    const got = canvas.openPageFile(fine, flaky);
    assert.ok("fd" in got, "the one retry read the file");
    closeSync(got.fd);
    // The same file, no swap: the link is read as what it points at.
    const plainLink = join(proj, "plain-link.txt");
    symlinkSync(fine, plainLink);
    assert.equal(canvas.diffSkipReason(plainLink), "", "an ordinary link still gets a diff");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("N6: a copy reads exactly the bytes its fstat measured, never past the base limit", () => {
  const dir = mkdtempSync(join(tmpdir(), "canvas-read-"));
  try {
    const file = join(dir, "grew.txt");
    writeFileSync(file, "0123456789");
    const fd = openSync(file, "r");
    try {
      // The file grows past the base limit after the checks: a whole-file read
      // would bring all of it in, and the cap would never be reached.
      appendFileSync(file, "x".repeat(2 * 1024 * 1024));
      assert.equal(canvas.readPageFile(fd, 10).toString(), "0123456789", "only the measured size");
      const capped = canvas.readPageFile(fd, 4 * 1024 * 1024);
      assert.equal(capped.length, 1024 * 1024, "the 1 MB base limit, reached and not passed");
      assert.ok(capped.length < statSync(file).size, "and not the whole file");
    } finally {
      closeSync(fd);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("N6: a session folder that is itself a symlink is not served", { timeout: 30_000 }, async () => {
  const root = tempRoot();
  const elsewhere = join(root, "elsewhere");
  mkdirSync(elsewhere);
  writeFileSync(join(elsewhere, "leak.md"), "# someone else's file");
  // ~/.pi/canvas/<id> as a link: O_NOFOLLOW only guards the last part of a path.
  symlinkSync(elsewhere, join(root, "linked"));
  const d = await startDaemon(root);
  try {
    const r = await get(d.port, "/s/linked/f/leak.md");
    assert.equal(r.status, 404, "a folder link is not a session folder");
    assert.ok(!r.body.includes("someone else"), "nothing of the folder behind it");
    assert.equal((await get(d.port, "/s/s1/f/a.md")).status, 200, "a real folder still serves");
    assert.equal((await get(d.port, "/health")).status, 200, "still serving");
  } finally {
    await d.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("N6: sections.json is read the guarded way too, so a symlinked one decides nothing", { timeout: 30_000 }, async () => {
  const root = tempRoot();
  // A plan outside the folder calls b.html an html section; only a real sections.json may.
  writeFileSync(join(root, "outside.json"), JSON.stringify([{ id: "b", title: "B", kind: "html", file: "b.html" }]));
  writeFileSync(join(root, "s1", "b.html"), "<p>b</p>");
  rmSync(join(root, "s1", "sections.json"));
  symlinkSync(join(root, "outside.json"), join(root, "s1", "sections.json"));
  mkdirSync(join(root, "s2"));
  writeFileSync(join(root, "s2", "meta.json"), JSON.stringify({ id: "s2", pid: process.pid, name: "plain" }));
  writeFileSync(join(root, "s2", "sections.json"), JSON.stringify([{ id: "b", title: "B", kind: "html", file: "b.html" }]));
  writeFileSync(join(root, "s2", "b.html"), "<p>b</p>");
  const d = await startDaemon(root);
  try {
    assert.equal((await get(d.port, "/s/s1/f/b.html")).body, "<p>b</p>", "through a link: the plain file, no kit");
    assert.match((await get(d.port, "/s/s2/f/b.html")).body, /<style id="canvas-kit">/, "a real sections.json still gets the kit");
  } finally {
    await d.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("N6: an aborted range stream closes its file descriptor", async () => {
  const dir = mkdtempSync(join(tmpdir(), "canvas-stream-"));
  try {
    const file = join(dir, "clip.mp4");
    writeFileSync(file, Buffer.alloc(256 * 1024, 0x41));
    const fd = openSync(file, "r");
    // A client that goes away mid-body: a paused read stream would hold its fd open.
    const res = new Writable({
      highWaterMark: 1,
      write(_chunk, _enc, done) {
        setTimeout(done, 10);
      },
    });
    res.writeHead = () => {};
    const stream = daemon.streamFile({ method: "GET", headers: { range: "bytes=0-" } }, res, { fd, size: 256 * 1024 }, { "Content-Type": "video/mp4" });
    await new Promise((r) => setTimeout(r, 30));
    res.destroy();
    // The stream's own close, not a poll of fstat: a reused fd number would make a
    // poll pass (or fail) for the wrong reason. pipeline may also error it, and the
    // close still comes, so wait for that one event.
    await new Promise((ok, no) => {
      const timer = setTimeout(() => no(new Error("the read stream never closed")), 5000);
      stream.once("close", () => {
        clearTimeout(timer);
        ok();
      });
      stream.on("error", () => {});
    });
    assert.throws(() => fstatSync(fd), /EBADF/, "the descriptor is closed once the client disconnects");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── N4 ──────────────────────────────────────────────────────────────────────

test("N4: a path that doesn't decode is a 400, and the daemon stays up", async () => {
  const root = tempRoot();
  const d = await startDaemon(root);
  try {
    assert.equal((await get(d.port, "/%E0")).status, 400, "a broken UTF-8 sequence (an <img src> on any web page could send it)");
    assert.equal((await get(d.port, "/s/%zz/f/a.md")).status, 400, "a bare %");
    assert.equal((await get(d.port, "/api/s/%E0%A4")).status, 400);
    const h = await get(d.port, "/health");
    assert.equal(h.status, 200, "still serving");
    assert.equal(d.child.exitCode, null, "still running");
  } finally {
    await d.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("N4: decodeParts returns null instead of throwing", () => {
  assert.deepEqual(daemon.decodeParts("/s/a%20b/f/x.md"), ["s", "a b", "f", "x.md"]);
  assert.equal(daemon.decodeParts("/%E0"), null);
  assert.equal(daemon.decodeParts("/s/%zz"), null);
});

function fakeRes() {
  const res = { headersSent: false, destroyed: false, code: 0 };
  res.writeHead = (code) => ((res.code = code), (res.headersSent = true));
  res.end = () => {};
  res.destroy = () => (res.destroyed = true);
  return res;
}

test("N4: safeHandler turns a throw or a rejection into a 500, never a crash", async () => {
  const errors = [];
  const was = console.error;
  console.error = (m) => errors.push(String(m));
  try {
    const a = fakeRes();
    daemon.safeHandler(() => {
      throw new Error("boom");
    })({}, a);
    assert.equal(a.code, 500);
    const b = fakeRes();
    daemon.safeHandler(async () => {
      throw new Error("async boom");
    })({}, b);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(b.code, 500, "an async route's rejection");
    const c = fakeRes();
    daemon.safeHandler((_req, res) => {
      res.writeHead(200);
      throw new Error("late");
    })({}, c);
    assert.equal(c.destroyed, true, "headers already out: drop the connection");
    assert.equal(errors.length, 3, "each one logged");
  } finally {
    console.error = was;
  }
});

// ── N5 ──────────────────────────────────────────────────────────────────────

test("N5: no key: every route answers without one, and POSTs still need the page's header and Origin", async () => {
  const root = tempRoot();
  const d = await startDaemon(root);
  try {
    const info = JSON.parse(readFileSync(join(root, ".daemon.json"), "utf8"));
    assert.deepEqual(Object.keys(info).sort(), ["pid", "port", "started", "version"], ".daemon.json holds no token");
    for (const path of ["/", "/s/s1", "/meeting", "/meetings", "/assets/page.mjs", "/health", "/api/sessions", "/api/s/s1", "/api/s/s1/info", "/s/s1/f/a.md", "/api/meetings", "/api/peers"]) {
      const r = await get(d.port, path);
      assert.equal(r.status, 200, `${path} needs no key`);
      assert.equal(r.headers["set-cookie"], undefined, `${path} sets no cookie`);
    }
    assert.equal(JSON.parse((await get(d.port, "/api/sessions")).body)[0].name, "secret session");
    assert.equal((await get(d.port, "/s/s1/f/a.md")).body, "# private");

    // POSTs: the page's header and, when sent, the daemon's own Origin.
    assert.equal((await post(d.port, "/s/s1/send", { text: "hi" }, { "x-canvas": "1" })).status, 200, "a local tool with the header (curl sends no Origin)");
    assert.equal((await post(d.port, "/s/s1/send", { text: "hi" }, { "x-canvas": "1", origin: `http://127.0.0.1:${d.port}` })).status, 200, "the page itself");
    for (const [path, body, header] of [["/s/s1/send", { text: "hi" }, "x-canvas"], ["/follow", { pane: "%1" }, "x-canvas"], ["/s/s1/focus", {}, "x-canvas"], ["/s/s1/clip", { file: "a.md" }, "x-canvas-clip"]]) {
      assert.equal((await post(d.port, path, body)).status, 403, `${path}: no header`);
      assert.equal((await post(d.port, path, body, { [header]: "0" })).status, 403, `${path}: the header must be 1`);
      assert.equal((await post(d.port, path, body, { [header]: "1", origin: "https://evil.example" })).status, 403, `${path}: a cross-origin POST`);
      assert.equal((await post(d.port, path, body, { [header]: "1", origin: `http://localhost:${d.port}` })).status, 403, `${path}: an Origin other than the Host`);
      assert.equal((await post(d.port, path, body, { [header]: "1", authorization: "Bearer anything", cookie: `canvas_k_${d.port}=x`, origin: "https://evil.example" })).status, 403, `${path}: an old key or cookie changes nothing`);
    }
    assert.equal((await post(d.port, "/s/s1/clip", { file: "a.md" }, { "x-canvas": "1" })).status, 403, "/clip needs its own header");
    assert.equal((await post(d.port, "/s/s1/nope", {}, { "x-canvas": "1" })).status, 405);
  } finally {
    await d.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("N5: what still guards it: loopback Host (421), no CORS headers, frame-ancestors 'none' on the page", async () => {
  const root = tempRoot();
  const d = await startDaemon(root);
  try {
    for (const host of ["evil.example", `evil.example:${d.port}`, `192.168.1.5:${d.port}`, `127.0.0.1:${d.port + 1}`, `localhost.evil.example:${d.port}`]) {
      const r = await get(d.port, "/api/sessions", { host });
      assert.equal(r.status, 421, `Host ${host}`);
      assert.doesNotMatch(r.body, /secret session/);
    }
    assert.equal((await get(d.port, "/api/sessions", { host: `localhost:${d.port}` })).status, 200, "localhost is fine");
    assert.equal((await post(d.port, "/s/s1/send", { text: "hi" }, { host: `evil.example:${d.port}`, "x-canvas": "1", origin: `http://evil.example:${d.port}` })).status, 421, "a rebinding POST, header, Origin and all");
    for (const path of ["/", "/s/s1", "/api/sessions", "/api/s/s1", "/api/s/s1/info", "/s/s1/f/a.md", "/api/meetings", "/health"]) {
      const r = await get(d.port, path, { origin: "https://evil.example" });
      assert.deepEqual(Object.keys(r.headers).filter((k) => k.startsWith("access-control-")), [], `${path}: no Access-Control-* headers`);
    }
    for (const path of ["/", "/s/s1", "/meeting", "/meetings"]) assert.match((await get(d.port, path)).headers["content-security-policy"], /frame-ancestors 'none'/, `${path} can't be framed`);
    // A preflight is never answered with CORS either.
    const pre = await new Promise((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: d.port, path: "/s/s1/send", method: "OPTIONS", headers: { host: `127.0.0.1:${d.port}`, origin: "https://evil.example", "access-control-request-method": "POST", "access-control-request-headers": "x-canvas" } }, (res) => (res.resume(), res.on("end", () => resolve(res))));
      req.on("error", reject);
      req.end();
    });
    assert.notEqual(pre.statusCode, 200);
    assert.deepEqual(Object.keys(pre.headers).filter((k) => k.startsWith("access-control-")), []);
  } finally {
    await d.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("N5: .daemon.json (600, root 700) holds pid, port and version, rewritten on a restart", async () => {
  const root = tempRoot();
  chmodSync(root, 0o755);
  let d = await startDaemon(root, "v1");
  try {
    const file = join(root, ".daemon.json");
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(root).mode & 0o777, 0o700, "an existing root is made private");
    const first = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(first.pid, d.child.pid);
    assert.equal(first.port, d.port);
    await d.stop();
    d = await startDaemon(root, "v2");
    const second = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(second.version, "v2");
    assert.equal(second.pid, d.child.pid);
    assert.equal("token" in second, false);
    assert.equal(statSync(file).mode & 0o777, 0o600);
  } finally {
    await d.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("N5: no key code is left: /canvas opens and prints the plain URL, the page has no locked state", () => {
  const page = readFileSync(join(ROOT_DIR, "extensions/canvas/page.mjs"), "utf8");
  const index = readFileSync(join(ROOT_DIR, "extensions/canvas/index.ts"), "utf8");
  const src = readFileSync(DAEMON, "utf8");
  for (const name of ["loadToken", "requestToken", "authorized", "cookieName"]) assert.equal(name in daemon, false, `daemon.mjs exports no ${name}`);
  for (const name of ["daemonToken", "keyedUrl"]) assert.equal(name in canvas, false, `index.ts exports no ${name}`);
  assert.doesNotMatch(src, /Set-Cookie|timingSafeEqual|randomBytes/);
  for (const f of ["page.mjs", "meeting-page.mjs", "meetings-page.mjs"]) assert.doesNotMatch(readFileSync(join(ROOT_DIR, "extensions/canvas", f), "utf8"), /Canvas \(locked\)|status === 401/, f);
  assert.doesNotMatch(index, /Canvas \(locked\)|keyedUrl/);
  assert.match(page, /if \(!r\.ok\) throw new Error/, "apiJson still fails on a real error");
  assert.match(page, /state = await apiJson\(`\/api\/s\//, "the session page's state goes through apiJson");
  assert.match(page, /sessions = await apiJson\("\/api\/sessions"\)/, "and the index's");
  assert.match(index, /OPEN_SCRIPT, url, \.\.\./, "Safari gets the plain URL");
  assert.match(index, /if \(arg === "url"\) \{\n\s*ctx\.ui\.notify\(url, "info"\);/, "/canvas url prints it");
});

test("N5: a legacy ?k= link just drops the key: any value, no cookie, never off-site", async () => {
  const root = tempRoot();
  const d = await startDaemon(root);
  try {
    for (const k of ["nope", "0".repeat(64), "%C3%A9".repeat(64), ""]) {
      const r = await get(d.port, `/s/s1?x=1&k=${k}`);
      assert.equal(r.status, 303, `k=${k}`);
      assert.equal(r.headers.location, "/s/s1?x=1", "the key leaves the URL");
      assert.equal(r.headers["set-cookie"], undefined, "and sets nothing");
    }
    assert.equal((await get(d.port, "/?k=abc")).headers.location, "/");
    assert.equal((await get(d.port, "/.//evil.com?k=abc")).headers.location, "/evil.com");
    for (const path of ["/.//evil.com", "//evil.com", "/./\\evil.com", "/.///evil.com/x"]) {
      const r = await get(d.port, `${path}?a=1&k=abc`);
      if (r.status !== 303) continue; // a path the daemon refuses outright is fine too
      assert.match(r.headers.location, /^\/(?![\/\\])/, `${path} -> ${r.headers.location}: one leading slash`);
      assert.ok(r.headers.location.endsWith("?a=1"));
    }
    assert.equal((await get(d.port, "/health")).status, 200, "still up");
  } finally {
    await d.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

// ── N6 ──────────────────────────────────────────────────────────────────────

test("N6: readBody resolves null on 'close' when the body is too big", async () => {
  const req = new EventEmitter();
  req.destroy = () => setImmediate(() => req.emit("close"));
  const p = daemon.readBody(req, 10);
  req.emit("data", "x".repeat(20));
  const got = await Promise.race([p, new Promise((r) => setTimeout(() => r("hung"), 500))]);
  assert.equal(got, null);
  const ok = new EventEmitter();
  const q = daemon.readBody(ok, 100);
  ok.emit("data", '{"a":1}');
  ok.emit("end");
  ok.emit("close");
  assert.deepEqual(await q, { a: 1 });
});

test("N6: an oversized POST (clip included) drops the connection, and the daemon carries on", async () => {
  const root = tempRoot();
  const d = await startDaemon(root);
  try {
    const big = JSON.stringify({ file: "a.md", pad: "x".repeat(4096) });
    for (const [path, header] of [["/s/s1/clip", "x-canvas-clip"], ["/follow", "x-canvas"]]) {
      const r = await post(d.port, path, big, { [header]: "1" }).catch((e) => e);
      assert.ok(r instanceof Error || r.status !== 200, `${path}: no answer for an oversized body`);
    }
    assert.equal((await get(d.port, "/health")).status, 200);
  } finally {
    await d.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("N6: the daemon gets a minimal environment, not pi's", () => {
  const env = canvas.daemonEnv({ PATH: "/bin", HOME: "/h", TMPDIR: "/t", OPENAI_API_KEY: "sk-x", ANTHROPIC_API_KEY: "a", PI_SUBAGENT_CHILD: "1", PI_CANVAS_PORT: "9", PI_CANVAS_THEME: "system", PI_MEETING_NOTES_FILE: "/n", MEETING_CAPTURE_STATE_DIR: "/m", PI_CODING_AGENT_DIR: "/a", GITHUB_TOKEN: "g" }, "/root");
  assert.deepEqual(env, { PATH: "/bin", HOME: "/h", TMPDIR: "/t", PI_CANVAS_PORT: "9", PI_CANVAS_THEME: "system", PI_MEETING_NOTES_FILE: "/n", MEETING_CAPTURE_STATE_DIR: "/m", PI_CODING_AGENT_DIR: "/a", PI_CANVAS_ROOT: "/root" });
  const index = readFileSync(join(ROOT_DIR, "extensions/canvas/index.ts"), "utf8");
  assert.match(index, /spawn\(node, \[DAEMON[^\n]*\n[^]*?env: daemonEnv\(process\.env, root\),/, "and startDaemon spawns with it");
  assert.doesNotMatch(index, /env: \{ \.\.\.process\.env, PI_CANVAS_ROOT/);
});

test("N6: makeRoot makes the canvas root private, new or not", () => {
  const base = mkdtempSync(join(tmpdir(), "canvas-sec-"));
  try {
    const fresh = canvas.makeRoot(join(base, "a", "canvas"));
    assert.equal(statSync(fresh).mode & 0o777, 0o700);
    const old = join(base, "old");
    mkdirSync(old, { mode: 0o755 });
    chmodSync(old, 0o755);
    canvas.makeRoot(old);
    assert.equal(statSync(old).mode & 0o777, 0o700);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

/** A stand-in for a daemon on FAKE_PORT: /health answers with `version` and `pid`. */
async function fakeHealth(info) {
  const s = createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(info));
  });
  await new Promise((r) => s.listen(FAKE_PORT, "127.0.0.1", r));
  return () => new Promise((r) => s.close(r));
}

test("N6: a session folder is created 700", async () => {
  const root = FILE_ROOT;
  // ensureDaemon finds a current daemon here and starts nothing.
  const close = await fakeHealth({ ok: true, version: canvas.daemonVersion(), pid: 1 });
  try {
    let tool;
    const pi = new Proxy({}, { get: (_, k) => (k === "registerTool" ? (t) => (tool = t) : k === "getSessionName" ? () => "" : () => {}) });
    await canvas.default(pi);
    const ctx = { cwd: root, sessionManager: { getSessionId: () => "sess-1", getBranch: () => [] }, ui: { notify() {}, setStatus() {} }, hasUI: false };
    await tool.execute("c1", { kind: "markdown", id: "a-fact", body: "a fact" }, undefined, undefined, ctx);
    // The tool's own ensureDaemon is in flight: let it finish while the fake still answers.
    assert.equal(await canvas.ensureDaemon(), true);
    assert.equal(statSync(join(root, "sess-1")).mode & 0o777, 0o700);
  } finally {
    await close();
  }
});

/** A process that only waits, standing in for whatever pid /health names. */
function sleeper() {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  return child;
}

async function runEnsureDaemon(root) {
  const script = `const { ensureDaemon } = await import(${JSON.stringify(join(ROOT_DIR, "extensions/canvas/index.ts"))}); console.log("RESULT " + (await ensureDaemon()));`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { cwd: ROOT_DIR, env: { PATH: process.env.PATH, HOME: process.env.HOME, PI_CANVAS_PORT: String(FAKE_PORT), PI_CANVAS_ROOT: root }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  await new Promise((r) => child.on("close", r));
  return out;
}

const alive = (child) => child.exitCode === null && child.signalCode === null;

/**
 * The daemon ensureDaemon spawns finds the fake holding the port and exits,
 * saying so in .daemon.log. Hold the port until then, or it would take it over.
 */
async function untilLostRace(root, n) {
  for (let i = 0; i < 100; i++) {
    try {
      if (readFileSync(join(root, ".daemon.log"), "utf8").split("is in use").length - 1 >= n) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
}

test("N6: startDaemon SIGTERMs only the pid its root recorded, never one /health alone names", async () => {
  const root = mkdtempSync(join(tmpdir(), "canvas-sec-"));
  const stranger = sleeper();
  const own = sleeper();
  try {
    // A stale daemon answers, naming a pid this root never recorded.
    let close = await fakeHealth({ ok: true, version: "old", pid: stranger.pid });
    try {
      await runEnsureDaemon(root);
      await untilLostRace(root, 1);
    } finally {
      await close();
    }
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(alive(stranger), "a pid only /health names is left alone");

    // The one this root recorded, and /health agrees: that one is stopped.
    writeFileSync(join(root, ".daemon.json"), JSON.stringify({ pid: own.pid, port: FAKE_PORT, version: "old" }));
    close = await fakeHealth({ ok: true, version: "old", pid: own.pid });
    try {
      await runEnsureDaemon(root);
      await untilLostRace(root, 2);
    } finally {
      await close();
    }
    for (let i = 0; i < 20 && alive(own); i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(own.signalCode, "SIGTERM", "the recorded daemon gets SIGTERM");
  } finally {
    stranger.kill();
    own.kill();
    // A daemon ensureDaemon started once the fake let go of the port: stop exactly that pid.
    try {
      const pid = JSON.parse(readFileSync(join(root, ".daemon.json"), "utf8")).pid;
      if (pid !== own.pid && pid !== stranger.pid && pid !== process.pid) process.kill(pid, "SIGTERM");
    } catch {}
    rmSync(root, { recursive: true, force: true });
  }
});

test("N6: scripts/test.mjs runs the tests without pi's PI_* variables", async () => {
  const dir = mkdtempSync(join(tmpdir(), "canvas-sec-"));
  try {
    const probe = join(dir, "env-probe.test.mjs");
    writeFileSync(probe, `import test from "node:test"; import assert from "node:assert/strict";\ntest("env", () => { for (const k of ["PI_SUBAGENT_CHILD", "PI_CANVAS", "PI_CANVAS_THEME", "PI_OFFLINE"]) assert.equal(process.env[k], undefined, k); assert.ok(process.env.PATH); });\n`);
    // Without NODE_TEST_CONTEXT: under node --test it makes the inner run report to this one and exit 0 whatever happens.
    const { NODE_TEST_CONTEXT: _ctx, ...outer } = process.env;
    const child = spawn(process.execPath, [join(ROOT_DIR, "scripts/test.mjs"), probe], { cwd: ROOT_DIR, env: { ...outer, PI_SUBAGENT_CHILD: "1", PI_CANVAS: "0", PI_CANVAS_THEME: "system", PI_OFFLINE: "1", TEST_RUNS_DIR: join(dir, "runs") }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    const code = await new Promise((r) => child.on("close", r));
    assert.equal(code, 0, out);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("N6: testEnv's root guard sees through symlinks and subfolders; a busy port is replaced", async () => {
  const { insideRealRoot, testEnv } = await import("../scripts/test-env.mjs");
  const { mkdtempSync, mkdirSync, symlinkSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { createServer } = await import("node:net");
  const base = mkdtempSync(join(tmpdir(), "pi-guard-"));
  try {
    const live = join(base, "live");
    mkdirSync(join(live, "sessions"), { recursive: true });
    symlinkSync(live, join(base, "link"));
    for (const p of [live, `${live}/`, join(live, "sessions"), join(live, "not-yet", "deeper"), join(base, "link"), join(base, "link", "sessions"), join(base, "x", "..", "live")]) {
      assert.equal(insideRealRoot(p, live), true, p);
    }
    for (const p of [base, join(base, "livex"), join(base, "other"), tmpdir()]) assert.equal(insideRealRoot(p, live), false, p);
    // a caller's port something already listens on (a daemon) is never kept
    const busy = createServer();
    await new Promise((done) => busy.listen(0, "127.0.0.1", done));
    const taken = busy.address().port;
    const { env, madeRoot } = await testEnv({ PI_CANVAS_ROOT: join(base, "other"), PI_CANVAS_PORT: String(taken) });
    await new Promise((done) => busy.close(done));
    assert.equal(madeRoot, undefined);
    assert.equal(env.PI_CANVAS_ROOT, join(base, "other"), "a safe root is kept");
    assert.notEqual(env.PI_CANVAS_PORT, String(taken), "a busy port is replaced");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("N6: testEnv never yields the live canvas root or port 8790", async () => {
  const { testEnv, REAL_CANVAS_ROOT } = await import("../scripts/test-env.mjs");
  assert.equal(REAL_CANVAS_ROOT, join(homedir(), ".pi", "canvas"));
  const made = [];
  try {
    for (const given of [{}, { PI_CANVAS: "0" }, { PI_CANVAS_ROOT: REAL_CANVAS_ROOT, PI_CANVAS_PORT: "8790" }, { PI_CANVAS_ROOT: `${homedir()}/.pi/./canvas/`, PI_CANVAS_PORT: "08790" }, { PI_CANVAS_PORT: "nope" }]) {
      const { env, madeRoot } = await testEnv({ PATH: "/bin", ...given });
      if (madeRoot) made.push(madeRoot);
      assert.ok(env.PI_CANVAS_ROOT && env.PI_CANVAS_ROOT !== REAL_CANVAS_ROOT, `root for ${JSON.stringify(given)}`);
      assert.equal(madeRoot, env.PI_CANVAS_ROOT, "a fresh folder of its own");
      assert.ok(existsSync(madeRoot));
      assert.match(env.PI_CANVAS_PORT, /^\d+$/);
      assert.notEqual(env.PI_CANVAS_PORT, "8790", `port for ${JSON.stringify(given)}`);
      assert.equal(env.PI_CANVAS, undefined, "other PI_* still cleared");
      assert.equal(env.PATH, "/bin");
    }
    // A caller's own (safe) root and port for the run are kept.
    const own = mkdtempSync(join(tmpdir(), "canvas-sec-"));
    made.push(own);
    const { env, madeRoot } = await testEnv({ PI_CANVAS_ROOT: own, PI_CANVAS_PORT: "45678" });
    assert.equal(madeRoot, undefined);
    assert.equal(env.PI_CANVAS_ROOT, own);
    assert.equal(env.PI_CANVAS_PORT, "45678");
  } finally {
    for (const dir of made) rmSync(dir, { recursive: true, force: true });
  }
});

test("/canvas opens Canvas.app when there is one, else drives Safari", async () => {
  const dir = mkdtempSync(join(tmpdir(), "canvas-sec-"));
  try {
    assert.deepEqual(canvas.canvasAppCandidates({}), [join(homedir(), "Applications", "Canvas.app"), "/Applications/Canvas.app"]);
    assert.deepEqual(canvas.canvasAppCandidates({ PI_CANVAS_APP: "" }), [], "empty turns it off");
    assert.deepEqual(canvas.canvasAppCandidates({ PI_CANVAS_APP: "/a.app:/b.app" }), ["/a.app", "/b.app"]);
    const app = join(dir, "Canvas.app");
    mkdirSync(app);
    const url = "http://127.0.0.1:1/s/x";
    let calls = [];
    const fake = async (cmd, args) => (calls.push([cmd, ...args]), cmd === "osascript" ? "opened\n" : "");
    assert.equal(await canvas.openInSafari(url, { apps: [join(dir, "Missing.app"), app], run: fake }), "opened in Canvas.app");
    assert.deepEqual(calls, [["open", "-a", app, url]], "open -a with the plain URL, no AppleScript");
    calls = [];
    assert.equal(await canvas.openInSafari(url, { apps: [join(dir, "Missing.app")], run: fake }), "opened");
    assert.deepEqual(calls.map((c) => c[0]), ["wrangle", "osascript"], "no app: the Safari path");
    assert.equal(calls[1][3], url, "osascript gets the plain URL");
    assert.equal(await canvas.openInSafari(url, { apps: [], run: async () => "" }), "failed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── one markdown renderer ────────────────────────────────────────────────────

function fakePrMarkdown(t, html, prOrigin = 'https://github.com') {
  const { window } = new JSDOM('', { url: 'https://canvas.test/cards/' });
  const { document } = window;
  Object.assign(globalThis, { window, document });
  t.after(() => { window.close(); delete globalThis.window; delete globalThis.document; });
  window.marked = { parse: source => source };
  window.DOMPurify = { sanitize(source, policy) {
    const tpl = document.createElement('template');
    tpl.innerHTML = source;
    for (const node of tpl.content.querySelectorAll('*')) {
      if (!policy.ALLOWED_TAGS?.includes(node.localName)) node.replaceWith(...node.childNodes);
    }
    return tpl.innerHTML;
  } };
  return renderMarkdown(html, { prOrigin });
}

test('fake PR writes only the checked absolute address on an unrelated HTTPS page', t => {
  const el = fakePrMarkdown(t, '<a href="HTTPS://GITHUB.COM:443/a/../b">ok</a><a href="https:github.com/x">short</a><a href="//github.com/x">host</a><a href="x">relative</a>');
  assert.deepEqual([...el.querySelectorAll('a')].map(a => [a.origin, a.getAttribute('href')]), [['https://github.com', 'https://github.com/b']]);
  assert.equal(el.textContent, 'okshort (https:github.com/x)host (//github.com/x)relative (x)');
});

test('fake PR drops active content and keeps unknown prose and image alt only', t => {
  const el = fakePrMarkdown(t, '<script>bad</script><style>bad</style><form><button>bad</button><input></form><video>bad</video><iframe>bad</iframe><unknown>ok</unknown><img src="/pixel" alt="picture"><img src="data:,x">');
  assert.equal(el.textContent, 'okpicture');
  assert.equal(el.querySelector('*'), null);
});

test('fake PR strips supplied widget attributes even from allowed tags', t => {
  const el = fakePrMarkdown(t, '<p class="cw-btn" id="x" name="y" style="display:none" role="button" aria-label="x" data-open="conv" onclick="bad()">words</p>');
  assert.equal(el.querySelector('p').outerHTML, '<p>words</p>');
});

for (const site of ['https://github.com', 'https://code.test']) test(`fake PR limits redirect rewriting and links for ${site}`, t => {
  const dest = 'https://redirect.github.com/o/r?q=1#part';
  const el = fakePrMarkdown(t, `<a href="${dest}">change</a><a href="https://user@github.com/x">user</a><a href="http://github.com/x">http</a><a href="https://other.test">https://other.test</a><a href="/relative">path</a><a href="javascript:void(0)">bad</a>`, site);
  assert.deepEqual([...el.querySelectorAll('a')].map(a => a.href), site === 'https://github.com' ? ['https://github.com/o/r?q=1#part'] : []);
  assert.equal(el.textContent, (site === 'https://github.com' ? 'change' : `change (${dest})`) + 'user (https://user@github.com/x)http (http://github.com/x)https://other.testpath (/relative)bad (javascript:void(0))');
});

test("page.mjs renders markdown through render.mjs: no sanitize policy of its own", () => {
  const page = readFileSync(join(ROOT_DIR, "extensions/canvas/page.mjs"), "utf8");
  assert.doesNotMatch(page, /marked\.parse\(/, "page.mjs never parses markdown itself");
  assert.doesNotMatch(page, /const HL_CLEAN\b/, "nor keeps its own highlight allow-list");
  assert.match(page, /renderMarkdown as renderMd\b[^;]*from "\.\/render\.mjs"/);
  assert.match(page, /renderMd\(text, \{[\s\S]*?mermaid: drawMermaid/);
  assert.ok(!existsSync(join(ROOT_DIR, "extensions/canvas/markdown.mjs")));
});

test("N7: a message's html has one path: the daemon signs it for the asking session, and the card sanitizes it once", () => {
  const render = readFileSync(join(ROOT_DIR, "extensions/canvas/render.mjs"), "utf8");
  assert.equal((render.match(/const EMAIL_CLEAN = \{/g) || []).length, 1, "one email sanitize policy, never a second");
  assert.equal((render.match(/renderSanitizedHtml\(/g) || []).length, 2, "one sanitizer, called from one place in the mail card");
  assert.match(render, /const richOf = \(html(?:, plain = st\.plain)?\) => \{[\s\S]{0,300}renderSanitizedHtml\(html, opts\)/, "a fetched html body is drawn through it");
  assert.match(render, /const html = r && r\.ok !== false && typeof r\.bodyHtml === "string" \? r\.bodyHtml : ""/, "and the page keeps only a string the daemon signed");
  const daemonSrc = readFileSync(join(ROOT_DIR, "extensions/canvas/daemon.mjs"), "utf8");
  assert.match(daemonSrc, /bodyHtmlForPage\(r\.bodyHtml, id\)/, "the daemon signs it with the page's own session id before answering");
  const actions = readFileSync(join(ROOT_DIR, "extensions/canvas/actions.mjs"), "utf8");
  assert.match(actions, /envelopesIn\(ctx, account, folder, \[\], timeout\)/, "the message's own row is asked of himalaya (its flags and its attachment count), never taken from the page");
  assert.match(actions, /chmodSync\(parent, 0o700\)/, "the export's temp folder is the owner's alone");
  assert.match(actions, /finally \{[\s\S]{0,400}rmSync\(dir, \{ recursive: true, force: true \}\)/, "and it is removed in a finally, whatever the export did");
});
