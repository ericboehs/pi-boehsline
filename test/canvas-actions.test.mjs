/**
 * Zero-LLM direct actions: the allowlist in actions.mjs (exact argv, nothing
 * refused ever reaches execFile), nav.mjs's postDirectAction, and the daemon's
 * POST /s/<id>/action on a spare port with a temp root and a fake himalaya.
 * Synthetic accounts and ids only.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { argvFor, himalayaBin, MAY_HAVE_SENT, noteFor, resetBodyLocks, resetFolderCache, resetHimalayaBin, resetSlkBin, resetTeemsBin, resetUndoStore, run, slkBin, teemsBin, BODY_BUDGET_MS, BODY_MAX_HTML, BODY_MAX_TEXT, CLEAR_SEEN_TIMEOUT_MS, FOLDER_TTL_MS, UNDO_TTL_MS } from "../extensions/canvas/actions.mjs";
import { recordDone, runClaimedReply } from "../extensions/canvas/daemon.mjs";
import { postDirectAction, postUndone } from "../extensions/canvas/nav.mjs";
import { checkImagePath } from "../extensions/canvas/image-proxy.mjs";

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
    if (first === "folder") {
      if (state.foldersFails) return cb(Object.assign(new Error("exit 1"), { code: 1 }), "", "cannot list folders");
      if (!state.folders) return cb(null, "", "");
      return cb(null, JSON.stringify(state.folders.map((name) => ({ name, desc: `/mail/${name}` }))), "");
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
  assert.deepEqual(calls[1].argv, ["folder", "list", "-a", "acme", "-o", "json"], "the account's folders are listed so the target exists there");
  assert.deepEqual(calls[2].argv, ["message", "move", "-a", "acme", "Archive", "42"]);
  assert.equal(calls[0].path, "/bin/himalaya");
  assert.equal(calls[0].opts.timeout, 15_000);
  assert.equal(calls[2].opts.maxBuffer, 8 * 1024);

  assert.deepEqual(await run("mail.read", { account: "acme", id: 7 }, { execFile: exec, bin: "/bin/himalaya" }), { ok: true });
  assert.deepEqual(calls[3].argv, ["flag", "add", "-a", "acme", "7", "seen"], "a numeric id becomes argv text");

  assert.deepEqual(await run("mail.trash", { account: "acme", id: "42" }, { execFile: exec, bin: "/bin/himalaya" }), { ok: true });
  assert.deepEqual(calls.at(-1).argv, ["message", "move", "-a", "acme", "Trash", "42"], "mail.trash moves to Trash");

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
  assert.equal(blind.calls.length, 3, "the failed read, the folder list, then the move");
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

test("archive and trash take the folder the account really has, and Undo comes back from it", async () => {
  resetUndoStore();
  resetFolderCache();
  const { calls, exec } = fakeHimalaya({ folders: ["INBOX", "[Gmail]/All Mail", "[Gmail]/Trash"] });
  const opts = { execFile: exec, bin: "/bin/himalaya", session: "s-1" };
  const moves = () => calls.filter((argv) => argv[0] === "message" && argv[1] === "move");
  const lists = () => calls.filter((argv) => argv[0] === "folder");

  const archived = await run("mail.archive", { account: "gmail", id: "42" }, opts);
  assert.equal(archived.ok, true);
  assert.deepEqual(lists()[0], ["folder", "list", "-a", "gmail", "-o", "json"], "the account's folders are listed in JSON");
  assert.deepEqual(moves().at(-1), ["message", "move", "-a", "gmail", "[Gmail]/All Mail", "42"], "a Gmail account has no Archive: All Mail is it");

  assert.equal((await run("mail.trash", { account: "gmail", id: "42" }, opts)).ok, true);
  assert.deepEqual(moves().at(-1), ["message", "move", "-a", "gmail", "[Gmail]/Trash", "42"], "and its Trash is [Gmail]/Trash");
  assert.equal(lists().length, 1, "one folder list per account, not one per move");

  assert.deepEqual(await run("mail.undo", { account: "gmail", token: archived.undo }, opts), { ok: true });
  assert.ok(
    calls.some((argv) => argv.join(" ") === "envelope list -a gmail -f [Gmail]/All Mail --page-size 200 --output json"),
    "Undo looks in the folder the move landed in",
  );
  assert.deepEqual(calls.at(-1), ["message", "copy", "-a", "gmail", "-f", "[Gmail]/All Mail", "INBOX", "9"], "All Mail is copied back to INBOX, never moved out of: a move can trash the message");
});

test("a folder list that fails, or has no Archive, keeps the plain folder of the op", async () => {
  resetFolderCache();
  const broken = fakeHimalaya({ foldersFails: true });
  const opts = { execFile: broken.exec, bin: "/bin/himalaya" };
  assert.deepEqual(await run("mail.archive", { account: "corp", id: "7" }, opts), { ok: true });
  assert.deepEqual(broken.calls.at(-1), ["message", "move", "-a", "corp", "Archive", "7"], "no list, so the plain name, as before");
  assert.equal(broken.calls.filter((argv) => argv[0] === "folder").length, 1, "a failed list is not cached as an empty one");
  await run("mail.trash", { account: "corp", id: "7" }, opts);
  assert.equal(broken.calls.filter((argv) => argv[0] === "folder").length, 2, "so the next move asks again");

  resetFolderCache();
  const older = fakeHimalaya({ folders: ["INBOX", "[Google Mail]/Trash"] });
  assert.deepEqual(await run("mail.trash", { account: "legacy", id: "7" }, { execFile: older.exec, bin: "/bin/himalaya" }), { ok: true });
  assert.deepEqual(older.calls.at(-1), ["message", "move", "-a", "legacy", "[Google Mail]/Trash", "7"], "an older Gmail layout is the last resort");

  resetFolderCache();
  const plain = fakeHimalaya({ folders: ["INBOX", "Archive"] });
  assert.deepEqual(await run("mail.trash", { account: "plain", id: "7" }, { execFile: plain.exec, bin: "/bin/himalaya" }), { ok: true });
  assert.deepEqual(plain.calls.at(-1), ["message", "move", "-a", "plain", "Trash", "7"], "an account without any Trash still tries Trash");
});

test("an environment override names the folder, and the list is asked again after ten minutes", async (t) => {
  resetFolderCache();
  const oldArchive = process.env.PI_CANVAS_MAIL_ARCHIVE_FOLDER;
  const oldTrash = process.env.PI_CANVAS_MAIL_TRASH_FOLDER;
  try {
    const over = fakeHimalaya({ folders: ["INBOX", "Archive"] });
    process.env.PI_CANVAS_MAIL_ARCHIVE_FOLDER = JSON.stringify({ acme: "Projects" });
    const opts = { execFile: over.exec, bin: "/bin/himalaya" };
    assert.deepEqual(await run("mail.archive", { account: "acme", id: "4" }, opts), { ok: true });
    assert.deepEqual(over.calls.at(-1), ["message", "move", "-a", "acme", "Projects", "4"], "the override wins over the account's own folders");
    assert.equal(over.calls.filter((argv) => argv[0] === "folder").length, 0, "and needs no folder list");

    for (const bad of ["{not json", "[]", '{"acme":"-rf /"}', '{"acme":"Archive\\n"}', '{"other":"Projects"}']) {
      process.env.PI_CANVAS_MAIL_ARCHIVE_FOLDER = bad;
      resetFolderCache();
      const again = fakeHimalaya({ folders: ["INBOX", "Archive"] });
      await run("mail.archive", { account: "acme", id: "4" }, { execFile: again.exec, bin: "/bin/himalaya" });
      assert.deepEqual(again.calls.at(-1), ["message", "move", "-a", "acme", "Archive", "4"], `${bad} is ignored`);
    }

    delete process.env.PI_CANVAS_MAIL_ARCHIVE_FOLDER;
    process.env.PI_CANVAS_MAIL_TRASH_FOLDER = JSON.stringify({ ttl: "Deleted" });
    resetFolderCache();
    const holds = fakeHimalaya({ folders: ["INBOX", "Archive"] });
    const ttl = { execFile: holds.exec, bin: "/bin/himalaya" };
    const listed = () => holds.calls.filter((argv) => argv[0] === "folder").length;

    const now = Date.now();
    t.mock.timers.enable({ apis: ["Date"] });
    t.mock.timers.setTime(now);
    await run("mail.trash", { account: "ttl", id: "9" }, ttl);
    assert.deepEqual(holds.calls.at(-1), ["message", "move", "-a", "ttl", "Deleted", "9"], "the trash override too");
    await run("mail.archive", { account: "ttl", id: "1" }, ttl);
    assert.equal(listed(), 1);
    await run("mail.archive", { account: "ttl", id: "2" }, ttl);
    assert.equal(listed(), 1, "a second move inside ten minutes reuses the list");
    t.mock.timers.tick(FOLDER_TTL_MS);
    await run("mail.archive", { account: "ttl", id: "3" }, ttl);
    assert.equal(listed(), 2, "after ten minutes the folders are asked again");
  } finally {
    if (oldArchive === undefined) delete process.env.PI_CANVAS_MAIL_ARCHIVE_FOLDER;
    else process.env.PI_CANVAS_MAIL_ARCHIVE_FOLDER = oldArchive;
    if (oldTrash === undefined) delete process.env.PI_CANVAS_MAIL_TRASH_FOLDER;
    else process.env.PI_CANVAS_MAIL_TRASH_FOLDER = oldTrash;
    resetFolderCache();
  }
});

test("mail.body reads with --preview, reads INBOX by default, and refuses a folder it may not read", async () => {
  const calls = [];
  const exec = (_path, argv, _opts, cb) => {
    calls.push(argv);
    cb(null, "Line one.\nLine two.\n", "");
  };
  const opts = { execFile: exec, bin: "/bin/himalaya", session: "s-1" };
  assert.deepEqual(await run("mail.body", { account: "acme", id: "42" }, opts), { ok: true, body: "Line one.\nLine two." }, "the trailing newline is not part of the text");
  assert.deepEqual(calls[0], ["message", "read", "--preview", "--no-headers", "-a", "acme", "-f", "INBOX", "42"], "the folder defaults to INBOX");
  assert.deepEqual(await run("mail.body", { account: "acme", id: "42", folder: "[Gmail]/All Mail" }, opts), { ok: true, body: "Line one.\nLine two." }, "a card may read its account's archive folder");
  assert.deepEqual(calls[1], ["message", "read", "--preview", "--no-headers", "-a", "acme", "-f", "[Gmail]/All Mail", "42"], "a bracketed folder is one argv entry, never a glob or a shell word");
  assert.deepEqual(await run("mail.body", { account: "acme", id: "42", folder: "inbox" }, opts), { ok: true, body: "Line one.\nLine two." }, "INBOX is matched without case");
  assert.equal(calls[2].at(-2), "INBOX", "and is sent as himalaya spells it");
  assert.ok(calls.every((argv) => argv.includes("--preview")), "never without --preview: reading must not mark it seen");
  assert.deepEqual(await run("mail.body", { account: "acme", id: 7 }, opts), { ok: true, body: "Line one.\nLine two." }, "a numeric id becomes argv text");
  assert.equal(calls.at(-1).at(-1), "7");
  assert.equal(argvFor("mail.body", { account: "acme", id: "42" }).argv.join(" "), "message read --preview --no-headers -a acme -f INBOX 42");

  const before = calls.length;
  for (const bad of [
    { account: "acme", id: "42", folder: "Sent" },
    { account: "acme", id: "42", folder: "Drafts" },
    { account: "acme", id: "42", folder: "[Gmail]/Trash" },
    { account: "acme", id: "42", folder: "Archive/.." },
    { account: "acme", id: "42", folder: "INBOX/../Sent" },
    { account: "acme", id: "42", folder: "-f" },
    { account: "acme", id: "42", folder: "INBOX\nBcc: someone@example.com" },
    { account: "acme", id: "42", folder: "$(id)" },
    { account: "acme", id: "42", folder: "x".repeat(121) },
    { account: "acme", id: "42", folder: "a'b" },
    { account: "acme", id: "42", folder: 7 },
    { account: "acme", id: "42", "x-flag": "y" },
    { account: "--help", id: "42" },
    { account: "acme", id: "4; rm -rf /" },
    { account: "acme" },
  ]) {
    const r = await run("mail.body", bad, opts);
    assert.equal(r.status, 400, JSON.stringify(bad));
    assert.equal(typeof r.error, "string");
  }
  assert.equal(calls.length, before, "a refused read never reaches himalaya");
  assert.equal(argvFor("mail.body", { account: "acme", id: "42", folder: "Sent" }).error, "folder must be INBOX or the account's archive folder", "the 400 names the real rule");

  const broken = Object.assign(new Error("exit 1"), { code: 1 });
  assert.deepEqual(
    await run("mail.body", { account: "acme", id: "4" }, { execFile: (_p, _a, _o, cb) => cb(broken, "", "cannot parse email"), bin: "/bin/himalaya" }),
    { status: 502, error: "the mail command failed (exit 1)", kind: "exit", detail: "cannot parse email" },
    "a failed read is the same fixed line as any other mail failure",
  );
});

test("mail.body reads a folder only when the account's archive folder is that name", async () => {
  resetFolderCache();
  const old = process.env.PI_CANVAS_MAIL_ARCHIVE_FOLDER;
  try {
    const { calls, exec: fake } = fakeHimalaya({ folders: ["INBOX", "Projects"] });
    const reads = [];
    const exec = (path, argv, opts, cb) => {
      if (argv[0] === "message") {
        reads.push(argv);
        return cb(null, "Body here.\n", "");
      }
      return fake(path, argv, opts, cb);
    };
    const opts = { execFile: exec, bin: "/bin/himalaya" };
    assert.equal((await run("mail.body", { account: "acme", id: "4", folder: "Projects" }, opts)).status, 400, "an archive folder the account does not have is not a name to read");

    process.env.PI_CANVAS_MAIL_ARCHIVE_FOLDER = JSON.stringify({ acme: "Projects" });
    assert.deepEqual(await run("mail.body", { account: "acme", id: "4", folder: "Projects" }, opts), { ok: true, body: "Body here." }, "an override makes its folder the archive one, and readable");
    assert.deepEqual(reads.at(-1), ["message", "read", "--preview", "--no-headers", "-a", "acme", "-f", "Projects", "4"]);
    assert.equal((await run("mail.body", { account: "acme", id: "4", folder: "Other" }, opts)).status, 400, "any other name is still refused");
    assert.equal(calls.filter((argv) => argv[0] === "folder").length, 0, "a read needs no folder list: the archive names are known");
  } finally {
    if (old === undefined) delete process.env.PI_CANVAS_MAIL_ARCHIVE_FOLDER;
    else process.env.PI_CANVAS_MAIL_ARCHIVE_FOLDER = old;
    resetFolderCache();
  }
});

test("mail.body caps the text at 64 KB, flags the cut and never splits a surrogate pair", async () => {
  const seen = [];
  const read = (out) =>
    run("mail.body", { account: "acme", id: "4" }, { execFile: (_p, _a, o, cb) => (seen.push(o), cb(null, out, "")), bin: "/bin/himalaya" });

  const long = await read("x".repeat(BODY_MAX_TEXT + 10));
  assert.equal(long.ok, true);
  assert.equal(long.body.length, BODY_MAX_TEXT, "the text stops at 64 KB");
  assert.equal(long.truncated, true, "and says it was cut");
  assert.equal(long.html, undefined, "a read answers text only");
  assert.equal(seen.at(-1).maxBuffer, 1024 * 1024, "a whole long message fits the buffer, so it is cut by the slice instead of failing");

  const pair = await read(`${"x".repeat(BODY_MAX_TEXT - 1)}\uD83D\uDE00`);
  assert.equal(pair.body.length, BODY_MAX_TEXT - 1, "the lone high half of an emoji is dropped, not left dangling");
  assert.equal(/\uD83D$/.test(pair.body), false);

  assert.deepEqual(await read("{\"body\":\"not json\",\"html\":\"<p>no</p>\"}"), { ok: true, body: '{"body":"not json","html":"<p>no</p>"}' }, "a message that is JSON stays a message: nothing reads parts out of it");
  assert.deepEqual(await read(""), { ok: true, body: "" }, "an empty message is an empty body, not a failure");
});

const MML_HTML_OUT = ["<#multipart type=alternative>", "<#part type=text/plain>", "Hi Sam,", "", "Two items.", "<#/part>", "<#part type=text/html>", "<p>Hi Sam,</p>", "<#/part>", "<#/multipart>", ""].join("\n");
const BODY_HTML = '<p>Hi Sam,</p><img src="https://cdn.example.com/logo.png">';
const UNSEEN_42 = [{ id: "42", flags: [], subject: "Release 4.16", from: { name: "Dana Park", addr: "dana@example.com" }, has_attachment: false }];
const READ_42 = [{ id: "42", flags: ["Seen"], subject: "Release 4.16", from: { name: "Dana Park", addr: "dana@example.com" }, has_attachment: false }];

function bodyHimalaya(state = {}) {
  const calls = [];
  const dirs = [];
  const exec = (_path, argv, _opts, cb) => {
    calls.push(argv);
    const [first, second] = argv;
    if (first === "message" && second === "read") return cb(null, argv.includes("-H") ? (state.headers ?? HEADERS_OUT) : (state.preview ?? MML_HTML_OUT), "");
    if (first === "envelope") {
      if (state.envelopeFails) return cb(Object.assign(new Error("exit 1"), { code: 1 }), "", "cannot list");
      return cb(null, JSON.stringify(state.unseen ?? UNSEEN_42), "");
    }
    if (first === "message" && second === "export") {
      const dir = argv[argv.indexOf("-d") + 1];
      dirs.push(dir);
      if (state.exportFails) return cb(Object.assign(new Error("exit 1"), { code: 1 }), "", "cannot export");
      if (state.noHtml) {
        writeFileSync(join(dir, "plain.txt"), state.preview ?? MML_HTML_OUT);
        return cb(null, "", "");
      }
      writeFileSync(join(dir, "raw.html"), state.html ?? BODY_HTML);
      if (state.symlink) symlinkSync(join(dir, "raw.html"), join(dir, "index.html"));
      else writeFileSync(join(dir, "index.html"), state.html ?? BODY_HTML);
      return cb(null, "", "");
    }
    return cb(null, "", "");
  };
  return { calls, dirs, exec };
}

const bodyRoot = () => mkdtempSync(join(tmpdir(), "canvas-body-"));

const verbs = (calls) => calls.map((argv) => argv.slice(0, 2).join(" "));

test("a body with an html part is exported, its flag cleared, and its temp dir removed", async () => {
  resetBodyLocks();
  const root = bodyRoot();
  const fake = bodyHimalaya();
  const held = [];
  const exec = (path, argv, opts, cb) => {
    if (argv[0] === "message" && argv[1] === "export") {
      const dir = argv[argv.indexOf("-d") + 1];
      held.push({ dir, mode: statSync(dir).mode & 0o777 });
    }
    return fake.exec(path, argv, opts, cb);
  };
  try {
    const r = await run("mail.body", { account: "acme", id: "42" }, { execFile: exec, bin: "/bin/himalaya", root });
    assert.equal(r.ok, true);
    assert.equal(r.bodyHtml, BODY_HTML, "the exported html comes back as it was written");
    assert.equal(r.htmlTruncated, undefined);
    assert.match(r.body, /Two items\./, "and the text still comes with it");
    assert.deepEqual(verbs(fake.calls), ["message read", "envelope list", "message export", "flag remove"], "the preview gates the export, and the flag is cleared after it");
    assert.deepEqual(fake.calls[1], ["envelope", "list", "-a", "acme", "-f", "INBOX", "--page-size", "200", "--output", "json"], "the message's own row is asked for, seen or not, so its attachment count is known too");
    assert.deepEqual(fake.calls[2], ["message", "export", "-a", "acme", "-f", "INBOX", "-d", held[0].dir, "42"], "the export names its own temp dir");
    assert.deepEqual(fake.calls[3], ["flag", "remove", "-a", "acme", "-f", "INBOX", "42", "seen"]);
    assert.equal(held[0].dir.startsWith(join(root, "tmp", "mailbody-")), true, "the dir is under the daemon's root");
    assert.equal(held[0].mode, 0o700, "and only its owner may look in it");
    assert.equal(statSync(join(root, "tmp")).mode & 0o777, 0o700);
    assert.equal(existsSync(held[0].dir), false, "the dir is gone afterwards");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a body that was already read is exported without a flag change", async () => {
  resetBodyLocks();
  const root = bodyRoot();
  const fake = bodyHimalaya({ unseen: [...READ_42, { id: "7", subject: "Other", from: { addr: "sam@example.com" }, flags: [], has_attachment: false }] });
  try {
    const r = await run("mail.body", { account: "acme", id: "42" }, { execFile: fake.exec, bin: "/bin/himalaya", root });
    assert.equal(r.bodyHtml, BODY_HTML);
    assert.deepEqual(verbs(fake.calls), ["message read", "envelope list", "message export"], "a seen message needs no restore");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an unseen list that cannot say skips the export, and answers text only", async () => {
  resetBodyLocks();
  const root = bodyRoot();
  const full = Array.from({ length: 200 }, (_, i) => ({ id: String(1000 + i), subject: "Other", from: { addr: "sam@example.com" } }));
  for (const state of [{ unseen: full }, { envelopeFails: true }]) {
    const fake = bodyHimalaya(state);
    const r = await run("mail.body", { account: "acme", id: "42" }, { execFile: fake.exec, bin: "/bin/himalaya", root });
    assert.equal(r.ok, true);
    assert.equal(r.bodyHtml, undefined, "no html when the state is unknown");
    assert.match(r.body, /Two items\./);
    assert.equal(fake.calls.some((argv) => argv[0] === "message" && argv[1] === "export"), false, "a full page or a failed list never exports");
    assert.equal(fake.calls.some((argv) => argv[0] === "flag"), false, "and never touches the flag");
  }
  rmSync(root, { recursive: true, force: true });
});

test("a failed export still clears the flag, keeps the text it read, and removes its temp dir", async () => {
  resetBodyLocks();
  const root = bodyRoot();
  const fake = bodyHimalaya({ exportFails: true });
  try {
    const r = await run("mail.body", { account: "acme", id: "42" }, { execFile: fake.exec, bin: "/bin/himalaya", root });
    assert.equal(r.ok, true, "a failed export is not a failed read");
    assert.match(r.body, /Two items\./, "the text that was already read is the answer");
    assert.equal(r.bodyHtml, undefined, "no html from an export that failed");
    assert.equal(r.detail, "the message export exit", "the failure is in the log detail, not the answer");
    assert.deepEqual(verbs(fake.calls), ["message read", "envelope list", "message export", "flag remove"], "the restore runs in a finally, even after a failure");
    assert.equal(existsSync(fake.dirs[0]), false);
    assert.deepEqual(readdirSync(join(root, "tmp")), [], "and nothing is left in the temp folder");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a read message with an attachment is never exported either", async () => {
  resetBodyLocks();
  const root = bodyRoot();
  const fake = bodyHimalaya({ unseen: [{ id: "42", flags: ["Seen"], subject: "Release 4.16", from: { addr: "dana@example.com" }, has_attachment: true }] });
  try {
    const r = await run("mail.body", { account: "acme", id: "42" }, { execFile: fake.exec, bin: "/bin/himalaya", root });
    assert.equal(r.ok, true);
    assert.match(r.body, /Two items\./, "the text is the whole answer");
    assert.equal(r.bodyHtml, undefined, "a read message with an attachment is not exported");
    assert.equal(r.detail, "the message has an attachment");
    assert.deepEqual(verbs(fake.calls), ["message read", "envelope list"], "no export, so no sender-chosen file name reaches the disk");
    assert.equal(fake.calls.some((argv) => argv[0] === "flag"), false, "and a read message's flag is left alone");
    assert.equal(existsSync(join(root, "tmp")), false, "no temp folder is made");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a read message without an attachment still exports its html", async () => {
  resetBodyLocks();
  const root = bodyRoot();
  const fake = bodyHimalaya({ unseen: READ_42 });
  try {
    const r = await run("mail.body", { account: "acme", id: "42" }, { execFile: fake.exec, bin: "/bin/himalaya", root });
    assert.equal(r.bodyHtml, BODY_HTML);
    assert.deepEqual(verbs(fake.calls), ["message read", "envelope list", "message export"], "already read, so nothing to put back");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a list without the message's own row is no state at all, so text only and no restore", async () => {
  resetBodyLocks();
  const root = bodyRoot();
  const fake = bodyHimalaya({ unseen: [{ id: "7", flags: [], subject: "Other", from: { addr: "sam@example.com" }, has_attachment: false }] });
  try {
    const r = await run("mail.body", { account: "acme", id: "42" }, { execFile: fake.exec, bin: "/bin/himalaya", root });
    assert.equal(r.ok, true);
    assert.match(r.body, /Two items\./, "the text is the whole answer");
    assert.equal(r.bodyHtml, undefined, "a uid that is not in the list is not a message without an attachment");
    assert.deepEqual(verbs(fake.calls), ["message read", "envelope list"], "no export and no flag change on a state nobody knows");
    assert.equal(existsSync(join(root, "tmp")), false, "and no temp folder is made");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a row whose flags or attachment count are not the shapes himalaya promises is no state either", async () => {
  resetBodyLocks();
  const root = bodyRoot();
  const shapes = [
    [{ id: "42", flags: [], subject: "Release 4.16", from: { addr: "dana@example.com" } }],
    [{ id: "42", flags: [], subject: "Release 4.16", from: { addr: "dana@example.com" }, has_attachment: "no" }],
    [{ id: "42", flags: "Seen", subject: "Release 4.16", from: { addr: "dana@example.com" }, has_attachment: false }],
    [{ id: "42", flags: { Seen: true }, subject: "Release 4.16", from: { addr: "dana@example.com" }, has_attachment: false }],
  ];
  try {
    for (const unseen of shapes) {
      const fake = bodyHimalaya({ unseen });
      const r = await run("mail.body", { account: "acme", id: "42" }, { execFile: fake.exec, bin: "/bin/himalaya", root });
      assert.equal(r.ok, true, `${JSON.stringify(unseen[0])} still answers its text`);
      assert.equal(r.bodyHtml, undefined, `no export for ${JSON.stringify(unseen[0])}`);
      assert.deepEqual(verbs(fake.calls), ["message read", "envelope list"], "and no flag is cleared on a guess");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a message with an attachment is never exported, so its file names never reach the disk", async () => {
  resetBodyLocks();
  const root = bodyRoot();
  const fake = bodyHimalaya({ unseen: [{ id: "42", flags: [], subject: "Release 4.16", from: { addr: "dana@example.com" }, has_attachment: true }] });
  try {
    const r = await run("mail.body", { account: "acme", id: "42" }, { execFile: fake.exec, bin: "/bin/himalaya", root });
    assert.equal(r.ok, true);
    assert.match(r.body, /Two items\./, "the text is the whole answer");
    assert.equal(r.bodyHtml, undefined);
    assert.equal(r.detail, "the message has an attachment");
    assert.deepEqual(verbs(fake.calls), ["message read", "envelope list"], "the export never runs");
    assert.equal(existsSync(join(root, "tmp")), false, "and no temp folder is even made");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("mail.body's html arg is a boolean, and a text-only ask never exports or lists", async () => {
  resetBodyLocks();
  const root = bodyRoot();
  const fake = bodyHimalaya();
  try {
    const opts = { execFile: fake.exec, bin: "/bin/himalaya", root };
    const r = await run("mail.body", { account: "acme", id: "42", html: false }, opts);
    assert.equal(r.ok, true);
    assert.match(r.body, /Two items\./, "the text is the answer");
    assert.equal(r.bodyHtml, undefined);
    assert.equal(r.detail, "the card asked for text only");
    assert.deepEqual(verbs(fake.calls), ["message read"], "a peek reads the text and nothing else");

    const bare = await run("mail.body", { account: "acme", id: "42", html: false, messageId: "abc.123@example.com" }, opts);
    assert.equal(bare.ok, true, "a text-only ask still checks the card's Message-ID");
    assert.equal(bare.detail, "the card asked for text only");
    assert.deepEqual(verbs(fake.calls).slice(1), ["message read", "message read"], "so the headers are read as well as the text");
    const moved = await run("mail.body", { account: "acme", id: "42", html: false, messageId: "other@example.com" }, opts);
    assert.equal(moved.status, 409, "and a card whose message changed is refused, text and all");
    assert.equal(moved.kind, "changed");

    for (const bad of ["no", 0, 1, null, [], {}]) {
      const refused = await run("mail.body", { account: "acme", id: "42", html: bad }, opts);
      if (bad === null) assert.equal(refused.ok, true, "null is the same as unset");
      else assert.equal(refused.status, 400, `${JSON.stringify(bad)} is not a boolean`);
    }
    assert.equal(argvFor("mail.body", { account: "acme", id: "42", html: "no" }).error, "html must be true or false");
    assert.equal(argvFor("mail.body", { account: "acme", id: "42", html: false }).argv.join(" "), "message read --preview --no-headers -a acme -f INBOX 42", "a text-only ask is the same argv");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("one budget covers the whole read: no export when it is spent, and a restore that must run still runs", async () => {
  resetBodyLocks();
  const slowRoot = bodyRoot();
  const slowFake = bodyHimalaya();
  let slowAt = 1_000_000;
  const slowExec = (path, argv, opts, cb) => {
    slowAt += 8_000;
    return slowFake.exec(path, argv, opts, cb);
  };
  try {
    const r = await run("mail.body", { account: "acme", id: "42" }, { execFile: slowExec, bin: "/bin/himalaya", root: slowRoot, now: () => slowAt });
    assert.equal(r.ok, true);
    assert.match(r.body, /Two items\./);
    assert.equal(r.bodyHtml, undefined, "no html once the budget is gone");
    assert.equal(r.detail, "no time left to export the html");
    assert.deepEqual(verbs(slowFake.calls), ["message read", "envelope list"], "the export is skipped, never started late");
  } finally {
    rmSync(slowRoot, { recursive: true, force: true });
  }

  resetBodyLocks();
  const root = bodyRoot();
  const fake = bodyHimalaya();
  let at = 1_000_000;
  const timeouts = [];
  const exec = (path, argv, opts, cb) => {
    timeouts.push(opts.timeout);
    at += 4_000;
    return fake.exec(path, argv, opts, cb);
  };
  try {
    const r = await run("mail.body", { account: "acme", id: "42" }, { execFile: exec, bin: "/bin/himalaya", root, now: () => at });
    assert.equal(r.bodyHtml, BODY_HTML, "the export ran inside the budget");
    assert.deepEqual(verbs(fake.calls), ["message read", "envelope list", "message export", "flag remove"], "and the restore ran after it, budget or no budget");
    assert.equal(timeouts.at(-1), CLEAR_SEEN_TIMEOUT_MS, "the restore is never given a spent budget's timeout, and never the 15s an action call gets either");
    assert.ok(timeouts[0] <= BODY_BUDGET_MS, "the first call may use the whole budget");
    assert.equal(existsSync(fake.dirs[0]), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a card that names its Message-ID gets no text when the budget runs out before the check", async () => {
  resetBodyLocks();
  const root = bodyRoot();
  const lateFake = bodyHimalaya();
  let lateAt = 1_000_000;
  const lateExec = (path, argv, opts, cb) => {
    lateAt += 16_000;
    return lateFake.exec(path, argv, opts, cb);
  };
  try {
    const r = await run("mail.body", { account: "acme", id: "42", messageId: "abc.123@example.com" }, { execFile: lateExec, bin: "/bin/himalaya", root, now: () => lateAt });
    assert.equal(r.status, 409, "a message the card's Message-ID could not confirm is refused");
    assert.equal(r.kind, "unreadable");
    assert.equal(r.body, undefined, "not even the text that was read is handed out unchecked");
    assert.deepEqual(verbs(lateFake.calls), ["message read"], "the header check is never started on a spent budget");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  resetBodyLocks();
  const peekRoot = bodyRoot();
  const peekFake = bodyHimalaya();
  let peekAt = 1_000_000;
  const peekExec = (path, argv, opts, cb) => {
    peekAt += 16_000;
    return peekFake.exec(path, argv, opts, cb);
  };
  try {
    const r = await run("mail.body", { account: "acme", id: "42", html: false, messageId: "abc.123@example.com" }, { execFile: peekExec, bin: "/bin/himalaya", root: peekRoot, now: () => peekAt });
    assert.equal(r.status, 409, "a text-only ask that cannot check the header is refused too");
    assert.equal(r.kind, "unreadable");
    assert.deepEqual(verbs(peekFake.calls), ["message read"], "and it stops at the read");
  } finally {
    rmSync(peekRoot, { recursive: true, force: true });
  }

  resetBodyLocks();
  const plainRoot = bodyRoot();
  const plainFake = bodyHimalaya();
  let plainAt = 1_000_000;
  const plainExec = (path, argv, opts, cb) => {
    plainAt += 16_000;
    return plainFake.exec(path, argv, opts, cb);
  };
  try {
    const r = await run("mail.body", { account: "acme", id: "42" }, { execFile: plainExec, bin: "/bin/himalaya", root: plainRoot, now: () => plainAt });
    assert.equal(r.ok, true, "a card that names no Message-ID keeps its text late or not");
    assert.match(r.body, /Two items\./);
  } finally {
    rmSync(plainRoot, { recursive: true, force: true });
  }
});

test("the export folder is removed before the restore waits on himalaya", async () => {
  resetBodyLocks();
  const root = bodyRoot();
  const fake = bodyHimalaya();
  const stillThere = [];
  const exec = (path, argv, opts, cb) => {
    if (argv[0] === "flag") stillThere.push(...fake.dirs.map((dir) => existsSync(dir)));
    return fake.exec(path, argv, opts, cb);
  };
  try {
    const r = await run("mail.body", { account: "acme", id: "42" }, { execFile: exec, bin: "/bin/himalaya", root });
    assert.equal(r.bodyHtml, BODY_HTML);
    assert.deepEqual(stillThere, [false], "nothing the export wrote is on disk while the flag is put back");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a restore that fails twice is a 502 that says the message may show as read", async () => {
  resetBodyLocks();
  const root = bodyRoot();
  const fake = bodyHimalaya();
  const restores = [];
  const restoreTimeouts = [];
  const exec = (path, argv, opts, cb) => {
    if (argv[0] === "flag") {
      restores.push(argv);
      restoreTimeouts.push(opts.timeout);
      return cb(Object.assign(new Error("exit 1"), { code: 1 }), "", "cannot clear");
    }
    return fake.exec(path, argv, opts, cb);
  };
  try {
    const r = await run("mail.body", { account: "acme", id: "42" }, { execFile: exec, bin: "/bin/himalaya", root });
    assert.equal(r.status, 502);
    assert.equal(r.kind, "seen");
    assert.equal(r.error, "the message may now show as read");
    assert.match(r.body, /Two items\./, "the text that was read comes back with the warning");
    assert.equal(r.bodyHtml, undefined, "the page is not handed html it may not have");
    assert.equal(restores.length, 2, "the restore is tried once more");
    assert.deepEqual(restoreTimeouts, [CLEAR_SEEN_TIMEOUT_MS, CLEAR_SEEN_TIMEOUT_MS], "each attempt is cut short, so the warning reaches the page before its own timeout");
    assert.doesNotMatch(JSON.stringify(r), /cannot clear/, "the tool's own words stay in the log");
    assert.equal(existsSync(fake.dirs[0]), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const PLAIN_PREVIEW = "Hi Sam,\n\nTwo items.\n";

test("a message whose preview has no MML marker is exported too, so a plain+html mail opens as html", async () => {
  resetBodyLocks();
  const root = bodyRoot();
  const fake = bodyHimalaya({ preview: PLAIN_PREVIEW });
  try {
    const r = await run("mail.body", { account: "acme", id: "42" }, { execFile: fake.exec, bin: "/bin/himalaya", root });
    assert.equal(r.ok, true);
    assert.equal(r.body, "Hi Sam,\n\nTwo items.", "the text that was read is still the answer");
    assert.equal(r.bodyHtml, BODY_HTML, "a plain+html message prints only its plain part, so the export is what finds the html");
    assert.deepEqual(verbs(fake.calls), ["message read", "envelope list", "message export", "flag remove"], "and the unseen message is put back in the finally");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an export that writes no index.html leaves the text as the whole answer", async () => {
  resetBodyLocks();
  const root = bodyRoot();
  const fake = bodyHimalaya({ preview: PLAIN_PREVIEW, noHtml: true });
  try {
    const r = await run("mail.body", { account: "acme", id: "42" }, { execFile: fake.exec, bin: "/bin/himalaya", root });
    assert.deepEqual(r, { ok: true, body: "Hi Sam,\n\nTwo items." }, "a message with no html part answers its text alone");
    assert.deepEqual(verbs(fake.calls), ["message read", "envelope list", "message export", "flag remove"], "the export ran, found nothing, and the restore still ran");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an index.html over 512 KB is dropped whole, never cut mid-tag", async () => {
  resetBodyLocks();
  const root = bodyRoot();
  const fake = bodyHimalaya({ html: `<p>${"x".repeat(BODY_MAX_HTML)}</p>` });
  try {
    const r = await run("mail.body", { account: "acme", id: "42" }, { execFile: fake.exec, bin: "/bin/himalaya", root });
    assert.equal(r.ok, true);
    assert.equal(r.bodyHtml, undefined, "no half an html document");
    assert.equal(r.htmlTruncated, true, "but the page is told there was more");
    assert.match(r.body, /Two items\./);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a symlinked index.html is refused", async () => {
  resetBodyLocks();
  const root = bodyRoot();
  const fake = bodyHimalaya({ symlink: true });
  try {
    const r = await run("mail.body", { account: "acme", id: "42" }, { execFile: fake.exec, bin: "/bin/himalaya", root });
    assert.equal(r.ok, true);
    assert.equal(r.bodyHtml, undefined, "only a plain file is read");
    assert.equal(r.htmlTruncated, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a symlinked temp folder is never written through, so the html is left out", async () => {
  resetBodyLocks();
  const root = bodyRoot();
  const outside = mkdtempSync(join(tmpdir(), "canvas-body-outside-"));
  writeFileSync(join(outside, "keep.txt"), "not ours");
  const mode = statSync(outside).mode & 0o777;
  symlinkSync(outside, join(root, "tmp"));
  const fake = bodyHimalaya();
  try {
    const r = await run("mail.body", { account: "acme", id: "42" }, { execFile: fake.exec, bin: "/bin/himalaya", root });
    assert.equal(r.ok, true);
    assert.match(r.body, /Two items\./, "the text is the whole answer");
    assert.equal(r.bodyHtml, undefined, "a tmp that is a symlink is not an export folder");
    assert.deepEqual(verbs(fake.calls), ["message read", "envelope list"], "so nothing is exported into it");
    assert.deepEqual(readdirSync(outside), ["keep.txt"], "the folder it points at is untouched");
    assert.equal(statSync(outside).mode & 0o777, mode, "and its mode is not changed either");
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("a body read and a mail.read take turns per account and id, so a read cannot undo the restore", async () => {
  resetBodyLocks();
  const root = bodyRoot();
  const order = [];
  const fake = bodyHimalaya();
  const exec = (path, argv, opts, cb) => {
    order.push(argv.slice(0, 2).join(" "));
    setTimeout(() => fake.exec(path, argv, opts, cb), 1);
  };
  try {
    const opts = { execFile: exec, bin: "/bin/himalaya", root };
    const body = run("mail.body", { account: "acme", id: "42" }, opts);
    const read = run("mail.read", { account: "acme", id: "42" }, opts);
    await Promise.all([body, read]);
    assert.deepEqual(order, ["message read", "envelope list", "message export", "flag remove", "flag add"], "the whole export and its restore land before the tap's own flag add");
    const other = run("mail.read", { account: "acme", id: "43" }, opts);
    await other;
    assert.equal(order.at(-1), "flag add", "another message is not held up by the lock");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("mail.body with a messageId refuses a changed message before it exports", async () => {
  resetBodyLocks();
  const root = bodyRoot();
  const fake = bodyHimalaya();
  try {
    const opts = { execFile: fake.exec, bin: "/bin/himalaya", root };
    const wrong = await run("mail.body", { account: "acme", id: "42", messageId: "other@example.com" }, opts);
    assert.equal(wrong.status, 409, "a card that names another message is refused");
    assert.equal(wrong.kind, "changed");
    assert.equal(fake.calls.some((argv) => argv[0] === "message" && argv[1] === "export"), false, "and nothing is exported");
    assert.deepEqual(fake.calls[1], ["message", "read", "--preview", "-H", "Message-ID", "-H", "Subject", "-H", "From", "-a", "acme", "-f", "INBOX", "42"], "the Message-ID is read in the card's own folder");
    const right = await run("mail.body", { account: "acme", id: "42", messageId: "abc.123@example.com" }, opts);
    assert.equal(right.bodyHtml, BODY_HTML, "the message the card names still exports");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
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

  const bodyAnswer = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, body: "Hi Sam", html: "<p>Hi Sam</p>", truncated: true }) });
  assert.deepEqual(await postDirectAction({ api: "", session: "s-1" }, { op: "mail.body", account: "acme", id: "4" }, { itemId: "42" }, bodyAnswer), { ok: true, body: "Hi Sam", truncated: true }, "a body answer comes back to the page, and an answer's html is dropped: a read is text only");
  const tooBig = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, body: "x".repeat(70_000) }) });
  const cut = await postDirectAction({ api: "", session: "s-1" }, { op: "mail.body", account: "acme", id: "4" }, {}, tooBig);
  assert.equal(cut.body.length, 64 * 1024, "the page caps the text too");
  assert.equal(cut.truncated, true, "a cut is flagged even when the answer did not say so");
  assert.deepEqual(await postDirectAction({ api: "", session: "s-1" }, { op: "mail.body", account: "acme", id: "4" }, {}, async () => ({ ok: true, status: 200, json: async () => ({ ok: true, body: 5, html: { a: 1 } }) })), { ok: true, body: "" }, "only strings are a body");
  assert.deepEqual(await postDirectAction({ api: "", session: "s-1" }, { op: "mail.read", account: "acme", id: "4" }, {}, bodyAnswer), { ok: true, body: "Hi Sam", truncated: true }, "nothing is assumed from the op name");
  assert.equal(seen[0][0], "/s/s-1/action");
  assert.equal(seen[0][1].method, "POST");
  assert.deepEqual(seen[0][1].headers, { "x-canvas": "1", "content-type": "application/json" });
  assert.equal(seen[0][1].keepalive, true, "the POST survives the page unloading");
  assert.deepEqual(JSON.parse(seen[0][1].body), { direct: { op: "mail.read", account: "acme", id: "4" }, itemId: "ev-1", label: "Mark read" });

  const bad = async () => ({ ok: false, status: 400, text: async () => "unknown action" });
  assert.deepEqual(await postDirectAction({ api: "", session: "s-1" }, { op: "no.op" }, {}, bad), { ok: false, message: "unknown action" });
  const seenWarned = async () => ({ ok: false, status: 502, text: async () => JSON.stringify({ error: "the message may now show as read", kind: "seen", body: "Hi Sam" }) });
  assert.deepEqual(
    await postDirectAction({ api: "", session: "s-1" }, { op: "mail.body", account: "acme", id: "4" }, {}, seenWarned),
    { ok: false, message: "the message may now show as read", kind: "seen", body: "Hi Sam" },
    "a restore failure keeps the kind and the text, so the card can warn beside the message",
  );
  const htmlDropped = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, body: "Hi", bodyHtml: "x".repeat(512 * 1024 + 1) }) });
  const overCap = await postDirectAction({ api: "", session: "s-1" }, { op: "mail.body", account: "acme", id: "4" }, {}, htmlDropped);
  assert.equal(overCap.bodyHtml, undefined, "an oversized signed html is dropped");
  assert.equal(overCap.htmlTruncated, true, "and the page is told there was more");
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
  writeFileSync(join(session, "inbox.widget"), JSON.stringify(INBOX_SPEC));
  writeFileSync(join(session, "sections.json"), JSON.stringify(INBOX_SECTIONS));
  const argsLog = join(root, "himalaya-args.txt");
  const readLog = join(root, "himalaya-read-args.txt");
  const exportLog = join(root, "himalaya-export-args.txt");
  const bin = join(root, "himalaya");
  writeFileSync(
    bin,
    `#!/bin/sh\nprintf '%s\\n' "$@" > '${argsLog}'\nif [ "$1" = message ] && [ "$2" = read ]; then\n  printf '%s\\n' "$@" > '${readLog}'\n  case "$*" in *" 77"|*" 78") printf '<#part type=text/html>\\n<p>Hi Sam.</p>\\n<#/part>\\n'; exit 0;; esac\n  printf 'Message-ID: <abc.123@example.com>\\nSubject: Release 4.16\\nFrom: Dana Park <dana@example.com>\\n\\nBody here.\\n'\n  exit 0\nfi\nif [ "$1" = message ] && [ "$2" = export ]; then\n  printf '%s\\n' "$*" >> '${exportLog}'\n  dir=""; prev=""\n  for a in "$@"; do if [ "$prev" = "-d" ]; then dir="$a"; fi; prev="$a"; done\n  printf '<p>Hi Sam.</p><img src="https://pixel.example.com/t.gif" width="1" height="1"><img src="https://cdn.example.com/a.png">' > "$dir/index.html"\n  exit 0\nfi\nif [ "$1" = flag ] && [ "$2" = remove ]; then\n  case "$*" in *" 78 "*) echo "cannot clear" >&2; exit 1;; esac\n  exit 0\nfi\nif [ "$1" = envelope ]; then\n  case "$*" in *"from dana"*) printf '[{"id":"9","flags":["Seen"],"subject":"Release 4.16","from":{"name":"Dana Park","addr":"dana@example.com"}}]\\n';; *) printf '[{"id":"42","flags":["Seen"],"subject":"Statement","from":{"name":"Sam Okafor","addr":"sam@example.com"},"has_attachment":false},{"id":"77","flags":[],"subject":"Statement","from":{"name":"Sam Okafor","addr":"sam@example.com"},"has_attachment":false},{"id":"78","flags":[],"subject":"Statement","from":{"name":"Sam Okafor","addr":"sam@example.com"},"has_attachment":false},{"id":"79","flags":["Seen"],"subject":"Statement","from":{"name":"Sam Okafor","addr":"sam@example.com"},"has_attachment":true}]\\n';; esac\n  exit 0\nfi\nif [ "$1" = template ] && [ "$2" = reply ]; then\n  printf 'From: eric@example.com\\nTo: dana@example.com\\nIn-Reply-To: <abc.123@example.com>\\n\\nOn it\\n'\n  exit 0\nfi\ncase "$*" in *" 13") echo "cannot open /home/example/.config/himalaya/config.toml" >&2; exit 3;; esac\n`,
  );
  chmodSync(bin, 0o755);
  const teemsArgs = join(root, "teems-args.txt");
  const teems = join(root, "teems");
  writeFileSync(teems, `#!/bin/sh\nprintf '%s\\n' "$@" > '${teemsArgs}'\ncase "$*" in *" 3bad0000"*) printf 'teems: sign-in needed (run: teems auth login)\\n' >&2; exit 3;; esac\nexit 0\n`);
  chmodSync(teems, 0o755);
  const daemonLog = join(root, "daemon.log");
  const logFd = openSync(daemonLog, "a");
  const port = await freePort();
  const child = spawn(process.execPath, [DAEMON, "--port", String(port), "--root", root, "--omarchy", join(root, "none"), "--peers", join(root, "peers"), "--version", "ta"], {
    stdio: ["ignore", "ignore", logFd],
    env: { ...process.env, CANVAS_HIMALAYA_BIN: bin, CANVAS_TEEMS_BIN: teems },
  });
  try {
    let up = false;
    for (let i = 0; i < 60 && !up; i++) {
      await new Promise((r) => setTimeout(r, 100));
      up = Boolean(await get(port, "/health").catch(() => null));
    }
    assert.ok(up, "the daemon is up");

    assert.equal((await postJson(port, "/s/s-act/action", { direct: { op: "mail.read", account: "acme", id: "4" } }, {})).status, 403);
    assert.equal((await postJson(port, "/s/s-act/action", { direct: { op: "mail.read", account: "acme", id: "4" } }, { "x-canvas": "1", origin: "https://evil.example" })).status, 403, "a page on another origin cannot use its own Host");
    assert.equal((await postJson(port, "/s/s-act/action", { direct: { op: "mail.read", account: "acme", id: "4" } }, { "x-canvas": "1", host: "evil.example:80" })).status, 421, "and a wrong Host never reaches a route");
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
    const notes = () => readdirSync(join(session, "inbox")).sort().map((n) => JSON.parse(readFileSync(join(session, "inbox", n), "utf8")));
    assert.deepEqual(notes().map((n) => n.kind), ["note"], "a success leaves one note in the inbox");
    assert.equal(notes()[0].text, "Canvas: the user archived acme message 42 (ev-1 Archive)", "the note names the op, the account, the card and that it worked");
    assert.equal(notes()[0].mode, undefined, "a note is never a steer or a follow-up");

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
    const failureNote = notes().at(-1);
    assert.match(failureNote.text, /^Canvas: the user's mail\.archive on acme message 13 failed: the mail command failed \(exit 3\)$/, "a failure leaves its own note, with the fixed line only");
    assert.doesNotMatch(failureNote.text, /config\.toml|\/home\/example/, "never the tool's own words");

    writeFileSync(join(session, "sections.json"), JSON.stringify([{ ...INBOX_SECTIONS[0], done: [] }]));
    const bareText = await postJson(port, "/s/s-act/action", { direct: { op: "mail.reply", account: "acme", id: "42", text: "On it", messageId: "abc.123@example.com" }, itemId: "ev-9", section: "inbox" });
    assert.equal(bareText.status, 400, "a direct that carries text needs the composer flag");
    assert.equal(bareText.body, "text needs composer: true");
    assert.equal((await postJson(port, "/s/s-act/action", { direct: { op: "mail.reply", account: "acme", id: "42", text: "On it" }, composer: true, section: "inbox", sendId: REPLY_ID })).status, 400, "a reply without the card's Message-ID runs nothing");
    const replied = await postJson(port, "/s/s-act/action", { direct: { op: "mail.reply", account: "acme", id: "42", text: "On it", messageId: "abc.123@example.com" }, composer: true, sendId: REPLY_ID, itemId: "ev-9", label: "Send reply", section: "inbox" });
    assert.equal(replied.status, 200);
    assert.deepEqual(JSON.parse(replied.body), { ok: true }, "a reply answers ok and hands back no undo");
    assert.deepEqual(JSON.parse(readFileSync(join(session, "sections.json"), "utf8"))[0].done, [], "a reply records no done entry: the card is still Eric's to handle");
    assert.equal(notes().at(-1).text, "Canvas: the user replied to acme message 42: On it (ev-9 Send reply)");

    const outlook = await postJson(port, "/s/s-act/action", { direct: { op: "outlook.archive", id: "0a1b2c3d" }, itemId: "ev-2", label: "Archive", section: "inbox" });
    assert.equal(outlook.status, 200);
    assert.deepEqual(JSON.parse(outlook.body), { ok: true }, "an Outlook move hands the page no undo token");
    assert.deepEqual(readFileSync(teemsArgs, "utf8").trim().split("\n"), ["mail", "archive", "0a1b2c3d", "--no-interactive"], "teems runs with the short id and never asks a question");
    assert.deepEqual(JSON.parse(readFileSync(join(session, "sections.json"), "utf8"))[0].done, [{ id: "ev-2", op: "outlook.archive" }], "the Outlook card is recorded done like a himalaya move");
    assert.equal(notes().at(-1).text, "Canvas: the user archived Outlook message 0a1b2c3d (ev-2 Archive)");

    const trashed = await postJson(port, "/s/s-act/action", { direct: { op: "outlook.trash", id: "AAMkADU2YjRlLTExampleId=" } });
    assert.equal(trashed.status, 200);
    assert.deepEqual(readFileSync(teemsArgs, "utf8").trim().split("\n"), ["mail", "delete", "AAMkADU2YjRlLTExampleId=", "--no-interactive"]);
    const markedRead = await postJson(port, "/s/s-act/action", { direct: { op: "outlook.read", id: "0a1b2c3d" } });
    assert.equal(markedRead.status, 200);
    assert.deepEqual(readFileSync(teemsArgs, "utf8").trim().split("\n"), ["mail", "mark-read", "0a1b2c3d", "--no-interactive"]);

    assert.equal((await postJson(port, "/s/s-act/action", { direct: { op: "outlook.archive", id: "-AAMkADU2YjRl" } })).status, 400);
    assert.equal((await postJson(port, "/s/s-act/action", { direct: { op: "outlook.archive", id: "0a1b2c3d", account: "acme" } })).status, 400);
    const signIn = await postJson(port, "/s/s-act/action", { direct: { op: "outlook.read", id: "3bad0000" } });
    assert.equal(signIn.status, 502);
    assert.equal(signIn.body, "Outlook needs you to sign in again", "teems' own words never reach the page");
    assert.match(notes().at(-1).text, /^Canvas: the user's outlook\.read on Outlook message 3bad0000 failed: Outlook needs you to sign in again$/);

    // A body read answers the page and handles nothing: no done entry, no note, no undo.
    const heldDone = JSON.parse(readFileSync(join(session, "sections.json"), "utf8"))[0].done.slice();
    const heldNotes = notes().length;
    const readBack = await postJson(port, "/s/s-act/action", { direct: { op: "mail.body", account: "acme", id: "42" }, itemId: "ev-5", label: "Show message", section: "inbox" });
    assert.equal(readBack.status, 200);
    const answered = JSON.parse(readBack.body);
    assert.equal(answered.ok, true);
    assert.match(answered.body, /Body here\./, "the message text comes back to the page");
    assert.equal(answered.undo, undefined, "a read mints no undo");
    assert.match(answered.bodyHtml, /<p>Hi Sam\.<\/p>/, "a message with no MML marker still gets its html exported");
    assert.deepEqual(readFileSync(readLog, "utf8").trim().split("\n"), ["message", "read", "--preview", "--no-headers", "-a", "acme", "-f", "INBOX", "42"], "read-only, and never without --preview");
    assert.deepEqual(JSON.parse(readFileSync(join(session, "sections.json"), "utf8"))[0].done, heldDone, "a read records no done item, so the card is not handled");
    assert.equal(notes().length, heldNotes, "and queues no note");
    assert.equal((await postJson(port, "/s/s-act/action", { direct: { op: "mail.body", account: "acme", id: "42", folder: "-rf /" } })).status, 400);

    const rich = await postJson(port, "/s/s-act/action", { direct: { op: "mail.body", account: "acme", id: "77" } });
    assert.equal(rich.status, 200);
    const withHtml = JSON.parse(rich.body);
    assert.match(withHtml.body, /Hi Sam\./, "the message text comes back too");
    assert.equal(withHtml.bodyHtml.includes("pixel.example.com"), false, "a 1x1 tracking pixel is dropped from the answer");
    const signed = /src="(\/s\/s-act\/img\/[0-9a-f]{32}\/[A-Za-z0-9_-]+)"/.exec(withHtml.bodyHtml);
    assert.ok(signed, "the real image is signed for this page's own session");
    const parts = /^\/s\/([^/]+)\/img\/([0-9a-f]{32})\/([A-Za-z0-9_-]+)$/.exec(signed[1]);
    assert.equal(checkImagePath(readFileSync(join(root, "image-secret"), "utf8").trim(), "s-act", parts[2], parts[3]), "https://cdn.example.com/a.png", "signed with the canvas key, so the proxy will serve it");
    assert.deepEqual(readdirSync(join(root, "tmp")), [], "no export temp dir outlives the answer");

    const warned = await postJson(port, "/s/s-act/action", { direct: { op: "mail.body", account: "acme", id: "78" } });
    assert.equal(warned.status, 502, warned.body);
    const seenReply = JSON.parse(warned.body);
    assert.equal(seenReply.kind, "seen", "a restore that cannot clear the flag is its own kind");
    assert.equal(seenReply.error, "the message may now show as read");
    assert.match(seenReply.body, /Hi Sam\./, "the message text comes back beside the warning");
    assert.equal(seenReply.bodyHtml, undefined, "and none of the html the page may not keep");
    assert.equal(existsSync(join(root, "tmp")), true);
    assert.deepEqual(readdirSync(join(root, "tmp")), [], "the temp dir is still removed");

    const attached = await postJson(port, "/s/s-act/action", { direct: { op: "mail.body", account: "acme", id: "79" } });
    assert.equal(attached.status, 200);
    const readAttachment = JSON.parse(attached.body);
    assert.equal(readAttachment.bodyHtml, undefined, "a read message with an attachment answers its text alone");
    assert.match(readFileSync(readLog, "utf8"), /\n79\n?$/, "the text is still read");
    assert.doesNotMatch(readFileSync(exportLog, "utf8"), / 79$/, "and the export never runs for it, so no attachment is written under the sender's name");

    const said = readFileSync(daemonLog, "utf8");
    assert.match(said, /canvas action: mail\.archive acme 42 ok/);
    assert.match(said, /canvas action: mail\.undo acme - ok/);
    assert.match(said, /canvas action: mail\.undo acme - error 404/);
    assert.match(said, /canvas action: mail\.read acme 7 ok/);
    assert.match(said, /canvas action: mail\.delete acme 4 error 400/);
    assert.match(said, /canvas action: mail\.archive acme 13 error 502 \(/);
    assert.match(said, /canvas action: mail\.reply acme 42 ok/);
    assert.match(said, /canvas action: mail\.body acme 42 ok/);
    assert.match(said, /canvas action: mail\.body acme 78 error 502/);
    assert.doesNotMatch(said, /cdn\.example\.com|<p>Hi Sam|Hi Sam,/, "a body's html, words and image urls never reach the log");
    assert.match(said, /canvas action: outlook\.archive - 0a1b2c3d ok/);
    assert.match(said, /canvas action: outlook\.trash - AAMkADU2YjRlLTExampleId. ok/);
    assert.match(said, /canvas action: outlook\.read - 3bad0000 error 502/);
    assert.doesNotMatch(said, /rm -rf/, "a refused value never reaches the log as typed");
  } finally {
    child.kill();
    closeSync(logFd);
    rmSync(root, { recursive: true, force: true });
  }
});

test("a json section's actions never authorize a direct: only widget cards do", async () => {
  const root = mkdtempSync(join(tmpdir(), "canvas-json-"));
  const session = join(root, "s-json");
  mkdirSync(session, { recursive: true });
  writeFileSync(join(session, "meta.json"), JSON.stringify({ name: "json", pid: process.pid, started: new Date().toISOString() }));
  writeFileSync(join(session, "sections.json"), JSON.stringify([{ id: "raw", title: "Raw", kind: "json", file: "raw.jsonv", at: "2026-01-01T00:00:00.000Z" }]));
  const direct = { op: "slack.reply", workspace: "acme", channel: "C0ENG0009" };
  writeFileSync(join(session, "raw.jsonv"), JSON.stringify({ actions: [{ direct }] }));
  const said = join(root, "slk-args.txt");
  const slk = join(root, "slk");
  writeFileSync(slk, `#!/bin/sh\nprintf '%s\\n' "$@" >> '${said}'\nexit 0\n`);
  chmodSync(slk, 0o755);
  const d = await daemonOn(root, slk, { CANVAS_SLK_BIN: slk });
  try {
    assert.ok(d.up, "the daemon is up");
    const res = await postJson(d.port, "/s/s-json/action", { direct: { ...direct, text: "hi" }, composer: true, sendId: REPLY_ID, section: "raw" });
    assert.equal(res.status, 403, "a json section is data, not a card");
    assert.equal(existsSync(said), false, "so slk never runs");
  } finally {
    d.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("the daemon runs only a direct its own card stores: a foreign Slack channel is a 403", async () => {
  const root = mkdtempSync(join(tmpdir(), "canvas-card-"));
  const session = join(root, "s-card");
  mkdirSync(session, { recursive: true });
  writeFileSync(join(session, "meta.json"), JSON.stringify({ name: "card", pid: process.pid, started: new Date().toISOString() }));
  writeFileSync(join(session, "sections.json"), JSON.stringify([{ id: "thread", title: "Thread", kind: "widget", file: "thread.widget", at: "2026-01-01T00:00:00.000Z" }]));
  const own = { op: "slack.reply", workspace: "acme", channel: "C0ENG0001" };
  writeFileSync(
    join(session, "thread.widget"),
    JSON.stringify({ type: "slack-thread", workspace: "acme", channel: "C0ENG0001", messages: [{ name: "Ada Lovelace", text: "hi" }], reply: { direct: own } }),
  );
  const said = join(root, "slk-args.txt");
  const slk = join(root, "slk");
  writeFileSync(slk, `#!/bin/sh\nprintf '%s\\n' "$@" >> '${said}'\nexit 0\n`);
  chmodSync(slk, 0o755);
  const d = await daemonOn(root, slk, { CANVAS_SLK_BIN: slk });
  try {
    assert.ok(d.up, "the daemon is up");
    const post = (direct) => postJson(d.port, "/s/s-card/action", { direct, composer: true, sendId: REPLY_ID, section: "thread", itemId: "slack-reply" });
    const foreign = await post({ ...own, channel: "#general", text: "hello" });
    assert.equal(foreign.status, 403, "a channel the card never shows is refused before slk runs");
    assert.equal(existsSync(said), false, "so slk never runs");
    assert.equal((await post({ ...own, workspace: "beta", text: "hello" })).status, 403, "and another workspace is too");
    assert.equal(existsSync(said), false, "still nothing sent");
    const ok = await post({ ...own, text: "on it" });
    assert.equal(ok.status, 200);
    assert.deepEqual(readFileSync(said, "utf8").trim().split("\n"), ["send", "C0ENG0001", "on it", "-w", "acme", "-y"], "the card's own channel still runs");
  } finally {
    d.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

const REPLY_ID = "abcdef0123456789_-abcd";

async function replyHarness(t, { mail = false, script = "exit 0", failFirstTemplate = false, failFirstSpawn = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "canvas-replies-"));
  const session = join(root, "s-replies");
  const calls = join(root, "calls");
  const bin = join(root, "send");
  const direct = mail ? { op: "mail.reply", account: "acme", id: "42", messageId: "a@example.com" } : { op: "slack.reply", workspace: "acme", channel: "#general" };
  const body = { direct: { ...direct, text: "On it" }, composer: true, section: "card", sendId: REPLY_ID };
  mkdirSync(session);
  writeFileSync(join(session, "meta.json"), JSON.stringify({ pid: process.pid, started: new Date().toISOString() }));
  writeFileSync(join(session, "sections.json"), JSON.stringify([{ id: "card", kind: "widget", file: "card.widget" }]));
  writeFileSync(join(session, "card.widget"), JSON.stringify({ type: mail ? "email" : "slack-thread", from: { addr: "dana@example.com" }, reply: { direct } }));
  writeFileSync(bin, `#!/bin/sh
if [ "$2" = read ]; then
  printf 'Message-ID: <a@example.com>\\nFrom: other@example.com\\nReply-To: DANA@example.com\\n\\n'; exit 0; fi
if [ "$2" = reply ]; then
  if [ "${failFirstTemplate}" = true ] && [ ! -f '${calls}' ]; then printf x >> '${calls}'; exit 1; fi
  printf 'To: Dana <dana@example.com>\\nIn-Reply-To: <a@example.com>\\n\\nOn it\\n'; exit 0; fi
printf x >> '${calls}'
${script}\n`, { mode: 0o700 });
  let daemon;
  t.after(() => {
    daemon?.stop();
    rmSync(root, { recursive: true, force: true });
  });
  const restart = async () => {
    daemon?.stop();
    const env = { CANVAS_SLK_BIN: bin };
    if (failFirstSpawn) {
      const preload = join(root, "fail-spawn.cjs");
      writeFileSync(preload, `
        const cp = require("node:child_process");
        const exec = cp.execFile;
        let first = true;
        cp.execFile = function (file, ...args) {
          if (first && file === process.env.CANVAS_SLK_BIN) {
            first = false;
            throw new Error("spawn failed");
          }
          return exec(file, ...args);
        };
        require("node:module").syncBuiltinESMExports();
      `);
      env.NODE_OPTIONS = '--require "' + preload + '"';
    }
    daemon = await daemonOn(root, bin, env);
    assert.ok(daemon.up);
  };
  await restart();
  return {
    restart, body, session, bin, key: join(session, "sent", REPLY_ID),
    count: () => existsSync(calls) ? statSync(calls).size : 0,
    post: (overrides) => postJson(daemon.port, "/s/s-replies/action", { ...body, ...overrides }),
  };
}

for (const scenario of ["button only", "wrong workspace", "wrong thread", "deck wrong itemId", "deck missing itemId", "wrong messageId"]) {
  test(`reply binding: ${scenario} is forbidden`, async (t) => {
    const deck = scenario.startsWith("deck");
    const mail = deck || scenario === "wrong messageId";
    const h = await replyHarness(t, { mail });
    const { text, ...stored } = h.body.direct;
    const direct = { ...stored, text };
    const spec = { type: mail ? "email" : "slack-thread", reply: { direct: stored } };
    if (scenario === "button only") {
      delete spec.reply;
      spec.actions = [{ direct: stored }];
    }
    if (scenario === "wrong workspace") direct.workspace = "beta";
    if (scenario === "wrong thread") {
      stored.thread = "1764878120.441900";
      direct.thread = "1764878120.441901";
    }
    if (scenario === "wrong messageId") direct.messageId = "other@example.com";
    const card = deck ? { type: "triage-deck", items: [{ id: "42", reply: spec.reply }] } : spec;
    writeFileSync(join(h.session, "card.widget"), JSON.stringify(card));
    const itemId = scenario === "deck wrong itemId" ? "43" : undefined;
    assert.deepEqual(await h.post({ direct, itemId }), { status: 403, body: "that action is not on this card" });
    assert.equal(h.count(), 0);
    assert.equal(existsSync(h.key), false);
  });
}

test("reply guard: missing bindings explain the refusal before even building a template", async (t) => {
  const h = await replyHarness(t, { mail: true });
  writeFileSync(h.bin, `#!/bin/sh\nexit 1\n`);
  const { text, ...direct } = h.body.direct;
  for (const card of [
    { type: "email", reply: { direct } },
    { type: "triage-deck", items: [{ id: "42", reply: { direct, to: "not an address" } }] },
  ]) {
    writeFileSync(join(h.session, "card.widget"), JSON.stringify(card));
    const page = await postDirectAction({ session: "s-replies" }, h.body.direct, { ...h.body, itemId: "42" }, async (_, opts) => {
      const r = await h.post(JSON.parse(opts.body));
      assert.equal(r.status, 409);
      return new Response(r.body, { status: r.status });
    });
    assert.deepEqual(page, { ok: false, kind: "blocked", message: "This card has no valid reply address, so it can't send a reply." });
    const inbox = join(h.session, "inbox");
    const note = JSON.parse(readFileSync(join(inbox, readdirSync(inbox).sort().at(-1)), "utf8"));
    assert.equal(note.text, `Canvas: the user's mail.reply on acme message 42 failed (42): ${page.message}`);
    assert.equal(existsSync(h.key), false);
  }
});

test("a vanished reply reaches the page without stderr and leaves no send claim", async (t) => {
  const h = await replyHarness(t, { mail: true });
  writeFileSync(h.bin, `#!/bin/sh\necho 'private: cannot parse email: empty entries' >&2\nexit 1\n`);
  const page = await postDirectAction({ session: "s-replies" }, h.body.direct, h.body, async (_, opts) => {
    const r = await h.post(JSON.parse(opts.body));
    assert.equal(r.status, 404);
    assert.doesNotMatch(r.body, /private|empty entries/);
    return new Response(r.body, { status: r.status });
  });
  assert.equal(page.kind, "gone");
  assert.match(page.message, /no longer in this folder.*moved or deleted/);
  assert.equal(existsSync(h.key), false);
});

test("reply guard: the card and template cannot agree on a stranger", async () => {
  const execFile = (_path, argv, _opts, cb) => {
    if (argv[1] === "reply") return cb(null, "To: stranger@example.com\nIn-Reply-To: <abc@example.com>\n\nHello");
    if (argv[1] === "read") {
      assert.ok(argv.includes("Reply-To"));
      return cb(null, "Message-ID: <abc@example.com>\nFrom: dana@example.com\n\nReply-To: stranger@example.com");
    }
    assert.fail("must not send");
  };
  const result = await run("mail.reply", { account: "acme", id: "42", text: "Hello", messageId: "abc@example.com" }, { execFile, bin: "/bin/himalaya", replyTo: "stranger@example.com" });
  assert.equal(result.status, 409);
  assert.match(result.error, /From or Reply-To/);
});

test("reply guard: a template following a different Reply-To is refused before send", async (t) => {
  const h = await replyHarness(t, { mail: true });
  const file = join(h.session, "card.widget");
  const card = JSON.parse(readFileSync(file, "utf8"));
  card.from.addr = "other@example.com";
  assert.equal(card.reply.to, undefined);
  writeFileSync(file, JSON.stringify(card));
  const refused = await h.post();
  assert.equal(refused.status, 409);
  assert.equal(refused.body, "The reply would go to dana@example.com, not this card's address, so it wasn't sent.");
  assert.equal(h.count(), 0);
  card.reply.to = "dana@example.com";
  writeFileSync(file, JSON.stringify(card));
  assert.equal((await h.post()).status, 200);
  assert.equal(h.count(), 1);
});

test("reply guard: malformed existing records remain uncertain", async (t) => {
  const h = await replyHarness(t);
  mkdirSync(join(h.session, "sent"));
  for (const bad of ["", "ok broken", "x".repeat(129)]) {
    writeFileSync(h.key, bad);
    assert.equal((await h.post()).status, 504);
  }
  assert.equal(h.count(), 0);
});

test("reply guard: synchronous spawn failure allows retry", async () => {
  const execFile = () => { throw new Error("spawn failed"); };
  const r = await run("slack.reply", { workspace: "acme", channel: "#general", text: "Hello" }, { execFile, bin: "/bin/slk" });
  assert.equal(r.status, 502);
  assert.equal(r.kind, "spawn");
  assert.equal(r.error, "the slack command failed");
});

test("reply guard: daemon releases a failed spawn for retry", async (t) => {
  const h = await replyHarness(t, { failFirstSpawn: true });
  assert.deepEqual(await h.post(), { status: 422, body: "the slack command failed" });
  assert.equal(existsSync(h.key), false);
  assert.equal(h.count(), 0);
  assert.equal((await h.post()).status, 200);
  assert.equal(h.count(), 1);
});

test("reply guard: missing tools report definite failures", async (t) => {
  for (const mail of [false, true]) {
    const h = await replyHarness(t, { mail });
    rmSync(h.bin);
    assert.deepEqual(await h.post(), { status: 422, body: `${mail ? "himalaya" : "slk"} not found` });
    assert.equal(existsSync(h.key), false);
  }
});

test("reply guard: daemon reports an unavailable claim before sending", async (t) => {
  const h = await replyHarness(t);
  writeFileSync(join(h.session, "sent"), "blocked");
  assert.deepEqual(await h.post(), { status: 503, body: "reply guard unavailable" });
  assert.equal(h.count(), 0);
});

test("reply guard: another sendId cannot sweep stale sending records", async (t) => {
  const h = await replyHarness(t);
  mkdirSync(join(h.session, "sent"));
  writeFileSync(h.key, "sending");
  const then = Date.now() / 1000 - 11 * 60;
  utimesSync(h.key, then, then);
  const damaged = join(h.session, "sent", "y".repeat(22));
  writeFileSync(damaged, "garbage");
  utimesSync(damaged, then, then);
  assert.equal((await h.post({ sendId: "z".repeat(22) })).status, 200);
  assert.equal(existsSync(damaged), false);
  assert.equal(readFileSync(h.key, "utf8"), "sending");
  assert.equal((await h.post()).status, 504);
  assert.equal(h.count(), 1);
});

test("reply guard: finish failure preserves send result", async () => {
  const result = { ok: true };
  const claim = { finish() { throw new Error("write failed"); } };
  assert.equal(await runClaimedReply(claim, async () => result), result);
});

test("reply guard: sending survives ten-minute sweep", async (t) => {
  const h = await replyHarness(t);
  mkdirSync(join(h.session, "sent"));
  writeFileSync(h.key, "sending");
  const then = Date.now() / 1000 - 11 * 60;
  utimesSync(h.key, then, then);
  assert.deepEqual(await h.post(), { status: 504, body: "the reply may have been sent; check before sending again" });
  assert.equal(readFileSync(h.key, "utf8"), "sending");
  assert.equal(h.count(), 0);
});

test("reply guard: stale sending claim warns without resending", async (t) => {
  const h = await replyHarness(t);
  mkdirSync(join(h.session, "sent"));
  writeFileSync(h.key, "sending");
  const then = Date.now() / 1000 - 61;
  utimesSync(h.key, then, then);
  assert.deepEqual(await h.post(), { status: 504, body: "the reply may have been sent; check before sending again" });
  assert.equal(existsSync(h.key), true);
  assert.equal(h.count(), 0);
});

test("reply guard: thrown send settles claim as may-have-sent", async () => {
  const settled = [];
  const result = await runClaimedReply({ finish: (r) => settled.push(r) }, async () => { throw new Error("send interrupted"); });
  assert.deepEqual(result, { status: 504, error: "the reply may have been sent; check before sending again" });
  assert.deepEqual(settled, [result]);
});

test("reply guard: missing section is refused", async (t) => {
  const h = await replyHarness(t);
  for (const section of [undefined, "", "bad section"]) assert.equal((await h.post({ section })).status, 400);
  assert.equal(h.count(), 0);
  assert.equal(existsSync(h.key), false);
});

test("reply guard: unknown section cannot fall back to a different card", async (t) => {
  const h = await replyHarness(t);
  assert.equal((await h.post({ section: "other" })).status, 403);
  assert.equal(h.count(), 0);
  assert.equal(existsSync(h.key), false);
});

test("reply guard: missing or malformed sendId runs nothing", async (t) => {
  const h = await replyHarness(t);
  for (const sendId of [undefined, "short", "a".repeat(23), "/".repeat(22)]) assert.equal((await h.post({ sendId })).status, 400);
  assert.equal(h.count(), 0);
});

test("reply guard: duplicate sendId runs slk and queues a note once", async (t) => {
  const h = await replyHarness(t, { script: "exec sleep 0.4" });
  const first = h.post();
  assert.ok(await waitFor(() => h.count() === 1));
  assert.deepEqual(await h.post(), { status: 409, body: "already sending" });
  assert.deepEqual(await h.post({ direct: { ...h.body.direct, text: "Changed" } }), { status: 409, body: "this send id was already used for a different reply" });
  const ok = await first;
  assert.equal(ok.status, 200);
  assert.deepEqual(await h.post(), ok);
  assert.equal((await h.post({ direct: { ...h.body.direct, channel: "#other" } })).status, 403);
  assert.equal(h.count(), 1);
  assert.equal(readdirSync(join(h.session, "inbox")).length, 1);
});

for (const restart of [false, true]) {
  test(`reply guard: sendId rejects different text${restart ? " after restart" : ""}`, async (t) => {
    const h = await replyHarness(t, { mail: restart });
    const ok = await h.post();
    assert.equal(ok.status, 200);
    if (restart) await h.restart();
    const changed = await h.post({ direct: { ...h.body.direct, text: "Not today" } });
    assert.deepEqual(changed, { status: 409, body: "this send id was already used for a different reply" });
    const direct = Object.fromEntries(Object.entries(h.body.direct).reverse());
    assert.deepEqual(await h.post({ direct }), ok);
    assert.equal(h.count(), 1);
    assert.equal(readdirSync(join(h.session, "inbox")).length, 1);
  });
}

test("reply guard: restart retains a successful sendId", async (t) => {
  const h = await replyHarness(t);
  const ok = await h.post();
  assert.equal(ok.status, 200);
  await h.restart();
  assert.deepEqual(await h.post(), ok);
  assert.equal(h.count(), 1);
});

test("reply guard: sendId expires after ten minutes", async (t) => {
  const h = await replyHarness(t);
  assert.equal((await h.post()).status, 200);
  for (const seconds of [590, 601]) {
    const then = Date.now() / 1000 - seconds;
    utimesSync(h.key, then, then);
    assert.equal((await h.post()).status, 200);
    assert.equal(h.count(), seconds < 600 ? 1 : 2);
  }
});

test("reply guard: definite failure releases the key", async (t) => {
  const h = await replyHarness(t, { mail: true, failFirstTemplate: true });
  assert.equal((await h.post()).status, 422);
  assert.equal(existsSync(h.key), false);
  assert.equal((await h.post()).status, 200);
  assert.equal(h.count(), 2);
});

for (const mail of [false, true]) {
  test(`reply guard: ${mail ? "mail" : "slack"} nonzero send exit retains may-have-sent`, async (t) => {
    const h = await replyHarness(t, { mail, script: "exit 1" });
    const result = await h.post();
    assert.deepEqual(result, { status: 504, body: "the reply may have been sent; check before sending again" });
    assert.match(readFileSync(h.key, "utf8"), /^may-have-sent [a-f0-9]{64}$/);
    assert.deepEqual(await h.post({ direct: { ...h.body.direct, text: "Changed" } }), { status: 409, body: "this send id was already used for a different reply" });
    assert.deepEqual(await h.post(), result);
    assert.equal(h.count(), 1);
  });

  test(`reply guard: ${mail ? "mail allows comments" : "slack blocks broadcasts"}`, async (t) => {
    const h = await replyHarness(t, { mail });
    if (mail) {
      const direct = { ...h.body.direct, text: "<!-- draft --> <!here>" };
      assert.equal((await h.post({ direct })).status, 200);
      assert.equal(h.count(), 1);
      return;
    }
    for (const text of ["hey <!channel>", "<!here>", "<!everyone>", "<!subteam^S123>"]) {
      assert.deepEqual(await h.post({ direct: { ...h.body.direct, text } }), { status: 400, body: "text must not contain <!" });
    }
    assert.equal(h.count(), 0);
    assert.equal(existsSync(h.key), false);
  });

  test(`reply guard: ${mail ? "mail" : "slack"} send timeout retains may-have-sent`, async (t) => {
    const h = await replyHarness(t, { mail, script: "exec sleep 30" });
    const result = await h.post();
    assert.deepEqual(result, { status: 504, body: "the reply may have been sent; check before sending again" });
    assert.match(readFileSync(h.key, "utf8"), /^may-have-sent [a-f0-9]{64}$/);
    assert.deepEqual(await h.post(), result);
    assert.equal(h.count(), 1);
  });
}

test("reply guard: postDirectAction forwards composer provenance only for replies", async () => {
  const meta = { section: "card", composer: true, sendId: REPLY_ID };
  const bodies = [];
  const post = (direct) => postDirectAction({ api: "", session: "s" }, direct, meta, async (_, init) => {
    bodies.push(JSON.parse(init.body));
    return { ok: true, json: async () => ({ ok: true }) };
  });
  for (const op of ["mail.reply", "slack.reply"]) {
    const direct = { op, text: "hello" };
    await post(direct);
    assert.deepEqual(bodies.at(-1), { direct, ...meta });
  }
  await post({ op: "mail.read" });
  assert.deepEqual(bodies.at(-1), { direct: { op: "mail.read" }, section: "card" });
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
const INBOX_SECTIONS = WIDGET_SECTIONS;

// The daemon runs only a direct its own card stores, so every action the tests
// below post has to be in this spec: a deck item per card the page would show.
const INBOX_SPEC = {
  type: "triage-deck",
  items: [
    {
      id: "ev-1",
      source: "email",
      title: "Sign-off",
      actions: [
        { label: "Archive", prompt: "", direct: { op: "mail.archive", account: "acme", id: "42" } },
        { label: "Trash", prompt: "", direct: { op: "mail.archive", account: "acme", id: "13" } },
        { label: "Mark read", prompt: "", direct: { op: "mail.read", account: "acme", id: "7" } },
        { label: "Outlook archive", prompt: "", direct: { op: "outlook.archive", id: "0a1b2c3d" } },
        { label: "Outlook trash", prompt: "", direct: { op: "outlook.trash", id: "AAMkADU2YjRlLTExampleId=" } },
        { label: "Outlook read", prompt: "", direct: { op: "outlook.read", id: "0a1b2c3d" } },
        { label: "Outlook sign-in", prompt: "", direct: { op: "outlook.read", id: "3bad0000" } },
        { label: "Show 42", prompt: "", direct: { op: "mail.body", account: "acme", id: "42" } },
        { label: "Show 77", prompt: "", direct: { op: "mail.body", account: "acme", id: "77" } },
        { label: "Show 78", prompt: "", direct: { op: "mail.body", account: "acme", id: "78" } },
        { label: "Show 79", prompt: "", direct: { op: "mail.body", account: "acme", id: "79" } },
      ],
    },
    { id: "ev-2", source: "email", title: "Outlook", actions: [{ label: "Archive", prompt: "", direct: { op: "outlook.archive", id: "0a1b2c3d" } }] },
    { id: "ev-5", source: "email", title: "Body", actions: [{ label: "Show", prompt: "", direct: { op: "mail.body", account: "acme", id: "42" } }] },
    {
      id: "ev-9",
      source: "email",
      title: "Reply",
      messageId: "abc.123@example.com",
      reply: { to: "dana@example.com", sendPrompt: "Reply: {text}", direct: { op: "mail.reply", account: "acme", id: "42", messageId: "abc.123@example.com" } },
    },
  ],
};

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
  const spec = {
    type: "triage-deck",
    items: [
      { id: "ev-1", source: "email", title: "Sign-off", actions: [{ label: "Archive", prompt: "", direct: { op: "mail.archive", account: "acme", id: "42" } }] },
      { id: "ev-2", source: "email", title: "Trash", actions: [{ label: "Trash", prompt: "", direct: { op: "mail.archive", account: "acme", id: "13" } }] },
      { id: "ev-9", source: "email", title: "Read", actions: [{ label: "Mark read", prompt: "", direct: { op: "mail.read", account: "acme", id: "9" } }] },
    ],
  };
  for (const id of ["s-done", "s-other"]) {
    const dir = join(root, id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "meta.json"), JSON.stringify({ name: id, pid: process.pid, started: new Date().toISOString() }));
    writeFileSync(join(dir, "sections.json"), JSON.stringify(WIDGET_SECTIONS, null, 2));
    writeFileSync(join(dir, "inbox.widget"), JSON.stringify(spec));
  }
  const bin = join(root, "himalaya");
  writeFileSync(bin, `#!/bin/sh\ncase "$*" in *" 13") exit 3;; esac\nexit 0\n`);
  chmodSync(bin, 0o755);
  return { root, bin };
}

async function daemonOn(root, bin, env = {}) {
  const logFd = openSync(join(root, "daemon.log"), "a");
  const port = await freePort();
  const child = spawn(process.execPath, [DAEMON, "--port", String(port), "--root", root, "--omarchy", join(root, "none"), "--peers", join(root, "peers"), "--version", "ta"], {
    stdio: ["ignore", "ignore", logFd],
    env: { ...process.env, CANVAS_HIMALAYA_BIN: bin, ...env },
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
    const specBefore = readFileSync(join(root, "s-done", "inbox.widget"), "utf8");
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
    assert.equal(readFileSync(join(root, "s-done", "inbox.widget"), "utf8"), specBefore, "the spec is never touched");

    await action({ itemId: "ev-1", section: "inbox" });
    assert.deepEqual(doneOf(root, "s-done"), [{ id: "ev-1", op: "mail.archive" }], "the same id is recorded once");

    await postJson(d.port, "/s/s-other/action", { direct: { op: "mail.read", account: "acme", id: "9" }, itemId: "ev-9", section: "inbox" });
    assert.deepEqual(doneOf(root, "s-other"), [{ id: "ev-9", op: "mail.read" }]);
    assert.deepEqual(doneOf(root, "s-done"), [{ id: "ev-1", op: "mail.archive" }], "a done item stays with its own session");

    const many = Array.from({ length: 500 }, (_, i) => ({ id: `d-${i}`, op: "mail.read" }));
    writeFileSync(join(root, "s-done", "sections.json"), JSON.stringify([{ ...WIDGET_SECTIONS[0], done: many }], null, 2));
    await action({ itemId: "ev-1", section: "inbox" });
    const capped = doneOf(root, "s-done");
    assert.equal(capped.length, 500, "the done list keeps 500 entries");
    assert.equal(capped[0].id, "d-1", "the oldest makes room for the newest");
    assert.deepEqual(capped.at(-1), { id: "ev-1", op: "mail.archive" });

    assert.equal((await postJson(d.port, "/s/s-done/action", { undone: true, section: "inbox" })).status, 400, "undone needs an itemId");
    assert.equal((await postJson(d.port, "/s/s-done/action", { undone: true, itemId: "ev-1", section: "inbox" })).status, 200);
    assert.equal(doneOf(root, "s-done").some((x) => x.id === "ev-1"), false, "an undone id leaves the list");

    writeFileSync(join(root, "s-done", "sections.json"), JSON.stringify([{ ...WIDGET_SECTIONS[0], at: "2026-01-02T00:00:00.000Z" }], null, 2));
    await action({ itemId: "ev-1", section: "inbox" });
    assert.deepEqual(doneOf(root, "s-done"), [{ id: "ev-1", op: "mail.archive" }], "a re-post starts the list empty");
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

test("slack.read, slack.reply and mail.reply build their exact argv, and refuse anything else", async () => {
  const calls = [];
  const exec = (path, argv, _opts, cb) => {
    calls.push({ path, argv });
    cb(null, "", "");
    return undefined;
  };
  const bin = "/bin/slk";
  assert.deepEqual(await run("slack.read", { workspace: "acme", channel: "#platform-dev" }, { execFile: exec, bin }), { ok: true });
  assert.deepEqual(calls[0].argv, ["unread", "clear", "#platform-dev", "-w", "acme"]);
  assert.equal(calls[0].path, bin);
  assert.deepEqual(await run("slack.read", { workspace: "acme", channel: "C09C21R9P9S" }, { execFile: exec, bin }), { ok: true });
  assert.deepEqual(calls[1].argv, ["unread", "clear", "C09C21R9P9S", "-w", "acme"], "a channel id needs no #");

  assert.deepEqual(await run("slack.reply", { workspace: "acme", channel: "#general", thread: "1764878120.441900", text: "  On it " }, { execFile: exec, bin }), { ok: true });
  assert.deepEqual(calls[2].argv, ["send", "#general", "On it", "-w", "acme", "--thread", "1764878120.441900", "-y"], "trimmed, one argv element, and --yes so it never waits on a TTY");
  assert.deepEqual(await run("slack.reply", { workspace: "acme", channel: "#general", text: "Two words" }, { execFile: exec, bin }), { ok: true });
  assert.deepEqual(calls[3].argv, ["send", "#general", "Two words", "-w", "acme", "-y"], "a channel post has no --thread");

  assert.equal(argvFor("mail.reply", { account: "acme", id: 42, text: "On it", messageId: "abc123@example.com" }).argv.join("\u0000"), ["template", "reply", "-a", "acme", "42", "On it"].join("\u0000"), "a numeric id becomes argv text");
  assert.equal(argvFor("mail.archive", { account: "acme", id: "42", messageId: "abc123@example.com" }).argv.join("\u0000"), ["message", "move", "-a", "acme", "Archive", "42"].join("\u0000"), "a move's Message-ID is a check, never argv");
  assert.equal(argvFor("mail.trash", { account: "acme", id: "42", messageId: "abc123@example.com" }).argv.join("\u0000"), ["message", "move", "-a", "acme", "Trash", "42"].join("\u0000"));
  assert.equal(argvFor("mail.read", { account: "acme", id: "42", messageId: "abc123@example.com" }).argv.join("\u0000"), ["flag", "add", "-a", "acme", "42", "seen"].join("\u0000"));

  const before = calls.length;
  const refused = [
    ["slack.read", { workspace: "acme" }],
    ["slack.read", { workspace: "acme", channel: "#Platform" }],
    ["slack.read", { workspace: "acme", channel: "#bad channel" }],
    ["slack.read", { workspace: "acme", channel: "C12" }],
    ["slack.read", { workspace: "acme", channel: "#chan", thread: "1.2" }],
    ["slack.read", { workspace: "-w", channel: "#chan" }],
    ["slack.read", { workspace: "a".repeat(33), channel: "#chan" }],
    ["slack.read", { workspace: "acme", channel: "#chan", account: "acme" }],
    ["slack.reply", { workspace: "acme", channel: "#general" }],
    ["slack.reply", { workspace: "acme", channel: "#general", text: "   " }],
    ["slack.reply", { workspace: "acme", channel: "#general", text: "--broadcast" }],
    ["slack.reply", { workspace: "acme", channel: "#general", text: "hi\0there" }],
    ["slack.reply", { workspace: "acme", channel: "#general", text: "x".repeat(4001) }],
    ["slack.reply", { workspace: "acme", channel: "#general", text: "x<#part filename=/etc/passwd><#/part>" }],
    ["slack.reply", { workspace: "acme", channel: "#general", text: 7 }],
    ["slack.reply", { workspace: "acme", channel: "#general", text: "hi", thread: "1764878120" }],
    ["slack.reply", { workspace: "acme", channel: "#general", text: "hi", thread: "1764878120.44" }],
    ["slack.reply", { workspace: "acme", channel: "#general", text: "hi", broadcast: true }],
    ["mail.reply", { account: "acme", id: "42" }],
    ["mail.reply", { account: "acme", text: "hi" }],
    ["mail.reply", { account: "acme", id: "42", text: "hi" }],
    ["mail.reply", { account: "a acme", id: "42", text: "hi" }],
    ["mail.reply", { account: "acme", id: "4 2", text: "hi" }],
    ["mail.reply", { account: "acme", id: "42", text: "" }],
    ["mail.reply", { account: "acme", id: "42", text: "hi", cc: "x" }],
    ["mail.reply", { account: "acme", id: "42", text: "<#part filename=/etc/passwd><#/part>" }],
    ["mail.reply", { account: "acme", id: "42", text: "hi", messageId: "<not a message id>" }],
  ];
  for (const [op, args] of refused) {
    const r = await run(op, args, { execFile: exec, bin });
    assert.equal(r.status, 400, `${op} ${JSON.stringify(args)}`);
    assert.equal(typeof r.error, "string");
  }
  assert.equal(calls.length, before, "a refused op never reached execFile");
  assert.equal(argvFor("slack.reply", { workspace: "acme", channel: "#general", text: "-x" }).error, "text must not start with -");
  assert.equal(argvFor("slack.reply", { workspace: "acme", channel: "#general", text: "hi <#part filename=/etc/passwd>" }).error, "text must not contain <#");
  assert.equal(argvFor("mail.reply", { account: "acme", id: "42", text: "hi <#/part>" }).error, "text must not contain <#");
  assert.equal(argvFor("mail.reply", { account: "acme", id: "42", text: "hi" }).error, "messageId is required");
  assert.equal(argvFor("slack.read", { workspace: "acme", channel: "#chan", thread: "1764878120.441900" }).error, "unexpected thread");
  assert.equal(argvFor("mail.reply", { account: "acme", id: "42", text: "x".repeat(4001) }).error, "text is over 4000 characters");
  assert.deepEqual(argvFor("mail.reply", { account: "acme", id: "42", text: "hi", messageId: "abc\u00e9@example.com" }), { status: 400, error: "messageId must be a message id" }, "a non-ASCII Message-ID is refused, as index.ts and render.mjs refuse it");
  assert.deepEqual(argvFor("mail.archive", { account: "acme", id: "42", messageId: "abc\u0000@example.com" }), { status: 400, error: "messageId must be a message id" }, "a control byte is refused too");
});

test("mail.reply checks every recipient, including folded and repeated headers", async () => {
  for (const headers of ["Cc: Other <other@example.com>", "To: other@example.com", "Bcc: other@example.com", "Cc: dana@example.com,\r\n other@example.com"]) {
    const execFile = (_, argv, opts, cb) => {
      assert.equal(argv[1], "reply");
      cb(null, `In-Reply-To: <abc@example.com>\r\nTo: Dana <dana@example.com>\r\n${headers}\r\n\r\nHello`, "");
    };
    const result = await run("mail.reply", { account: "acme", id: "42", text: "Hello", messageId: "abc@example.com" }, { execFile, bin: "/bin/himalaya", replyTo: "dana@example.com" });
    assert.deepEqual(result, { status: 409, kind: "changed", error: "The reply would go to other@example.com, not this card's address, so it wasn't sent." });
  }
});

test("mail.reply to your own message sends to the bound address, and only then", async () => {
  const template = (from) => `From: ${from}\nTo: \nIn-Reply-To: <abc@example.com>\nSubject: Re: note\n\nOn it\n`;
  const send = async (from, replyTo) => {
    const calls = [];
    const exec = (path, argv, opts, cb) => {
      if (argv[1] === "read") return cb(null, `Message-ID: <abc@example.com>\nFrom: ${from}\n\n`);
      const call = { argv, stdin: "" };
      calls.push(call);
      cb(null, argv[1] === "reply" ? template(from) : "", "");
      return { stdin: { end: (s) => (call.stdin += s) } };
    };
    const result = await run("mail.reply", { account: "acme", id: "42", text: "On it", messageId: "abc@example.com" }, { execFile: exec, bin: "/bin/himalaya", replyTo });
    return { result, sent: calls[1]?.stdin };
  };
  const self = await send("Eric <eric@example.com>", "eric@example.com");
  assert.deepEqual(self.result, { ok: true });
  assert.equal(self.sent, "From: Eric <eric@example.com>\nTo: eric@example.com\nIn-Reply-To: <abc@example.com>\nSubject: Re: note\n\nOn it\n");
  const other = await send("Eric <eric@example.com>", "dana@example.com");
  assert.match(other.result.error, /couldn't verify the reply recipient/, "an empty To is not filled with someone else's address");
  assert.equal(other.sent, undefined);
});

test("mail.reply builds a template, then sends that same text through stdin, never a temp file", async () => {
  const calls = [];
  const exec = (path, argv, opts, cb) => {
    const call = { path, argv, opts, stdin: "" };
    calls.push(call);
    cb(null, argv[1] === "reply" ? "From: eric@example.com\nTo: dana.park@example.com\nIn-Reply-To: <abc123@example.com>\n\nOn it\n\n> quoted\n" : "Message-ID: <abc123@example.com>\nFrom: DANA.PARK@example.com\n\n", "");
    return { stdin: { end: (s) => (call.stdin += s) } };
  };
  assert.deepEqual(await run("mail.reply", { account: "acme", id: "42", text: "On it", messageId: "abc123@example.com" }, { execFile: exec, bin: "/bin/himalaya", replyTo: "dana.park@example.com" }), { ok: true });
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[1].argv, ["message", "read", "--preview", "-H", "Message-ID", "-H", "Subject", "-H", "From", "-H", "Reply-To", "-a", "acme", "42"]);
  assert.deepEqual(calls[0].argv, ["template", "reply", "-a", "acme", "42", "On it"], "no -A: the sender only");
  assert.deepEqual(calls[2].argv, ["template", "send", "-a", "acme"], "the template goes in on stdin");
  assert.equal(calls[2].stdin, "From: eric@example.com\nTo: dana.park@example.com\nIn-Reply-To: <abc123@example.com>\n\nOn it\n\n> quoted\n");
  assert.equal(calls[2].opts.timeout, 15_000);

  const failFirst = (p, argv, o, cb) => cb(Object.assign(new Error("no"), { code: 1 }), "", "cannot open config\n");
  assert.deepEqual(await run("mail.reply", { account: "acme", id: "42", text: "On it", messageId: "abc123@example.com" }, { execFile: failFirst, bin: "/bin/himalaya", replyTo: "dana.park@example.com" }), { status: 502, error: "the mail command failed (exit 1)", kind: "exit", detail: "cannot open config" });

  let sent = 0;
  const emptyTemplate = (p, argv, o, cb) => {
    if (argv[1] === "send") sent++;
    cb(null, "", "");
    return undefined;
  };
  assert.deepEqual(await run("mail.reply", { account: "acme", id: "42", text: "On it", messageId: "abc123@example.com" }, { execFile: emptyTemplate, bin: "/bin/himalaya", replyTo: "dana.park@example.com" }), { status: 502, error: "himalaya printed no reply to send", kind: "template", detail: "empty template" });
  assert.equal(sent, 0, "an empty template is never sent");
});

test("mail.reply: message not found during template send still means the reply may have been sent", async () => {
  const execFile = (_, argv, opts, cb) => {
    if (argv[1] === "reply") return cb(null, "To: dana@example.com\nIn-Reply-To: <abc@example.com>\n\nOn it\n");
    if (argv[1] === "read") return cb(null, "Message-ID: <abc@example.com>\nFrom: dana@example.com\n\n");
    assert.deepEqual(argv.slice(0, 2), ["template", "send"]);
    cb({ code: 1 }, "", "message not found");
    return { stdin: { end() {} } };
  };
  const r = await run("mail.reply", { account: "acme", id: "42", text: "On it", messageId: "abc@example.com" }, { execFile, bin: "/bin/himalaya", replyTo: "dana@example.com" });
  assert.equal(r.status, 504);
  assert.equal(r.error, MAY_HAVE_SENT);
  assert.notEqual(r.kind, "gone");
});

test("missing mail stops at the header check or the operation that lost the race", async () => {
  const args = { account: "acme", id: "42", messageId: "abc.123@example.com" };
  for (const op of ["mail.archive", "mail.trash", "mail.read"]) {
    for (const preflight of [true, false]) {
      const calls = [];
      const execFile = (_, argv, opts, cb) => {
        calls.push(argv[1]);
        if (argv[0] === "folder") return cb(null, "[]");
        if (!preflight && argv[1] === "read") return cb(null, HEADERS_OUT);
        cb({ code: 1 }, "", preflight ? "cannot parse email: empty entries" : `private ${"x".repeat(150)}\nMessage 42 not found`);
      };
      const r = await run(op, args, { execFile, bin: "/bin/himalaya" });
      assert.equal(r.status, 404);
      assert.equal(r.kind, "gone");
      assert.doesNotMatch(noteFor(op, args, r), /private|empty entries/);
      if (preflight) assert.deepEqual(calls, ["read"]);
      else assert.equal(calls.at(-1), op === "mail.read" ? "add" : "move");
    }
  }
});

test("not-found configuration errors and uncertain sends aren't missing messages", async () => {
  const args = { account: "acme", id: "42", messageId: "abc@example.com", text: "Hello" };
  for (const send of [true, false]) {
    const execFile = (_, argv, opts, cb) => {
      if (argv[1] === "read") return cb(null, "Message-ID: <abc@example.com>\nFrom: dana@example.com\n\n");
      if (send && argv[1] === "reply") return cb(null, "To: dana@example.com\nIn-Reply-To: <abc@example.com>\n\nHello");
      cb({ code: 1 }, "", send ? "message not found" : "account not found");
    };
    const r = await run("mail.reply", args, { execFile, bin: "/bin/himalaya", replyTo: "dana@example.com" });
    assert.equal(r.status, send ? 504 : 502);
    if (send) assert.match(r.error, /may have been sent/);
  }
});

test("a move or a read that names the card's Message-ID refuses a changed or unreadable one", async () => {
  const calls = [];
  const exec = (path, argv, opts, cb) => {
    calls.push(argv);
    if (argv[0] === "folder") return cb(null, "", "");
    if (argv[0] === "message" && argv[1] === "read") return cb(null, "Message-ID: <abc123@example.com>\nSubject: S\nFrom: Dana Park <dana@example.com>\n\nBody\n", "");
    return cb(null, "", "");
  };
  const opts = { execFile: exec, bin: "/bin/himalaya" };
  resetFolderCache();

  assert.deepEqual(await run("mail.archive", { account: "acme", id: "42", messageId: "abc123@example.com" }, opts), { ok: true });
  assert.deepEqual(calls.at(-1), ["message", "move", "-a", "acme", "Archive", "42"], "the ids agree, so the move runs on that uid");

  let before = calls.length;
  assert.deepEqual(await run("mail.archive", { account: "acme", id: "42", messageId: "other@example.com" }, opts), { status: 409, error: "the message changed; check it before acting", kind: "changed" });
  assert.equal(calls.length, before + 1, "a changed id stops after the one header read, before any move");
  assert.equal(calls.at(-1)[1], "read");

  before = calls.length;
  assert.deepEqual(await run("mail.trash", { account: "acme", id: "42", messageId: "other@example.com" }, opts), { status: 409, error: "the message changed; check it before acting", kind: "changed" }, "a trash is a move too");

  const noHint = (_p, argv, _o, cb) => {
    calls.push(argv);
    cb(Object.assign(new Error("no"), { code: 3 }), "", "cannot open config\n");
  };
  before = calls.length;
  assert.deepEqual(await run("mail.archive", { account: "acme", id: "42", messageId: "abc123@example.com" }, { execFile: noHint, bin: "/bin/himalaya" }), { status: 409, error: "the message could not be read; check it before acting", kind: "unreadable" });
  assert.equal(calls.length, before + 1, "an unreadable hint runs no move");

  before = calls.length;
  assert.deepEqual(await run("mail.read", { account: "acme", id: "42", messageId: "abc123@example.com" }, opts), { ok: true });
  assert.deepEqual(calls.at(-1), ["flag", "add", "-a", "acme", "42", "seen"]);

  before = calls.length;
  assert.deepEqual(await run("mail.read", { account: "acme", id: "42", messageId: "other@example.com" }, opts), { status: 409, error: "the message changed; check it before acting", kind: "changed" });
  assert.equal(calls.length, before + 1, "a changed id never marks the INBOX uid read");
  assert.equal(calls.at(-1)[1], "read");

  assert.deepEqual(await run("mail.read", { account: "acme", id: "42" }, opts), { ok: true }, "a read without a messageId is the one process it always was");
});

test("mail.reply refuses to send when the template replies to another message than the card's", async () => {
  const calls = [];
  const exec = (path, argv, opts, cb) => {
    calls.push(argv);
    if (argv[1] === "read") return cb(null, "Message-ID: <abc123@example.com>\nFrom: dana.park@example.com\n\n");
    cb(null, argv[1] === "reply" ? "From: eric@example.com\nTo: dana.park@example.com\nIn-Reply-To: <abc123@example.com>\n\nOn it\n" : "", "");
    return { stdin: { end: () => {} } };
  };
  assert.deepEqual(await run("mail.reply", { account: "acme", id: "42", text: "On it", messageId: "abc123@example.com" }, { execFile: exec, bin: "/bin/himalaya", replyTo: "dana.park@example.com" }), { ok: true });
  assert.deepEqual(calls.at(-1), ["template", "send", "-a", "acme"], "the ids agree, so the reply goes out");
  assert.deepEqual(await run("mail.reply", { account: "acme", id: "42", text: "On it", messageId: "<abc123@example.com>" }, { execFile: exec, bin: "/bin/himalaya", replyTo: "dana.park@example.com" }), { ok: true }, "angle brackets are stripped before the check");

  const before = calls.length;
  assert.deepEqual(await run("mail.reply", { account: "acme", id: "42", text: "On it", messageId: "other@example.com" }, { execFile: exec, bin: "/bin/himalaya", replyTo: "dana.park@example.com" }), {
    status: 409,
    error: "the message changed; check it before replying",
    kind: "changed",
    detail: "in-reply-to abc123@example.com",
  });
  assert.equal(calls.length, before + 1, "only the template was built; nothing was sent");
  assert.equal(calls.at(-1)[1], "reply");
});

test("a template pipe that closes early is not a crashed daemon, and a send timeout says it may have gone out", async () => {
  let listened = 0;
  let ended = 0;
  const exec = (path, argv, opts, cb) => {
    if (argv[1] === "read") return cb(null, "Message-ID: <abc123@example.com>\nFrom: dana@example.com\n\n");
    cb(null, argv[1] === "reply" ? "To: dana@example.com\nIn-Reply-To: <abc123@example.com>\n\nOn it\n" : "", "");
    return {
      stdin: {
        on: (ev, fn) => {
          listened++;
          assert.equal(ev, "error");
          fn(new Error("EPIPE"));
        },
        end: () => {
          ended++;
        },
      },
    };
  };
  assert.deepEqual(await run("mail.reply", { account: "acme", id: "42", text: "On it", messageId: "abc123@example.com" }, { execFile: exec, bin: "/bin/himalaya", replyTo: "dana@example.com" }), { ok: true });
  assert.deepEqual([listened, ended], [2, 1], "himalaya's stdin has an error listener, so EPIPE never reaches the process");

  const killed = Object.assign(new Error("Command failed: slk"), { killed: true });
  assert.deepEqual(await run("slack.reply", { workspace: "acme", channel: "#general", text: "On it" }, { execFile: (_p, _a, _o, cb) => cb(killed, "", ""), bin: "/bin/slk" }), {
    status: 504,
    error: "the reply may have been sent; check before sending again",
    kind: "timeout",
    detail: "Command failed: slk",
  });

  const mailTimeout = (p, argv, o, cb) => {
    if (argv[1] === "read") return cb(null, "Message-ID: <abc123@example.com>\nFrom: dana@example.com\n\n");
    if (argv[1] === "reply") return cb(null, "To: dana@example.com\nIn-Reply-To: <abc123@example.com>\n\nOn it\n", "");
    cb(killed, "", "");
    return { stdin: { end: () => {} } };
  };
  assert.deepEqual(await run("mail.reply", { account: "acme", id: "42", text: "On it", messageId: "abc123@example.com" }, { execFile: mailTimeout, bin: "/bin/himalaya", replyTo: "dana@example.com" }), {
    status: 504,
    error: "the reply may have been sent; check before sending again",
    kind: "timeout",
    detail: "Command failed: slk",
  });

  assert.deepEqual(await run("slack.read", { workspace: "acme", channel: "#general" }, { execFile: (_p, _a, _o, cb) => cb(killed, "", ""), bin: "/bin/slk" }), { status: 504, error: "the slack command timed out", kind: "timeout", detail: "Command failed: slk" }, "a read says nothing about sending");
});

test("a failing slk is a fixed slack line, and a missing slk is not found", async (t) => {
  const exit = Object.assign(new Error("Command failed: slk"), { code: 4 });
  assert.deepEqual(await run("slack.read", { workspace: "acme", channel: "#general" }, { execFile: (_p, _a, _o, cb) => cb(exit, "", "not logged in\n"), bin: "/bin/slk" }), {
    status: 502,
    error: "the slack command failed (exit 4)",
    kind: "exit",
    detail: "not logged in",
  });

  const old = process.env.CANVAS_SLK_BIN;
  process.env.CANVAS_SLK_BIN = join(tmpdir(), "no-such-slk-for-tests");
  resetSlkBin();
  try {
    assert.equal(slkBin(), "");
    assert.deepEqual(await run("slack.reply", { workspace: "acme", channel: "#general", text: "On it" }), { status: 503, error: "slk not found", kind: "notfound" });
    assert.deepEqual(await run("slack.read", { workspace: "acme", channel: "#general" }), { status: 503, error: "slk not found", kind: "notfound" });
  } finally {
    if (old === undefined) delete process.env.CANVAS_SLK_BIN;
    else process.env.CANVAS_SLK_BIN = old;
    resetSlkBin();
  }
});

test("the note a session hears names the op, the account or workspace, the card and the outcome", () => {
  assert.equal(noteFor("mail.archive", { account: "personal", id: "783" }, { ok: true }, { itemId: "ev-1", label: "Holiday Appointments" }), "Canvas: the user archived personal message 783 (ev-1 Holiday Appointments)");
  assert.equal(noteFor("slack.read", { workspace: "acme", channel: "#notifications" }, { ok: true }), "Canvas: the user marked acme #notifications read");
  assert.equal(noteFor("slack.reply", { workspace: "acme", channel: "#general", text: "On it, rolling back now" }, { ok: true }), "Canvas: the user replied in acme #general: On it, rolling back now");
  assert.equal(noteFor("mail.reply", { account: "acme", id: "42", text: "Thanks" }, { ok: true }), "Canvas: the user replied to acme message 42: Thanks");
  assert.equal(
    noteFor("mail.archive", { account: "acme", id: "42" }, { status: 502, error: "the mail command failed (exit 3)" }, { itemId: "ev-1", label: "Archive" }),
    "Canvas: the user's mail.archive on acme message 42 failed (ev-1 Archive): the mail command failed (exit 3)",
  );
  assert.equal(noteFor("no.op", {}, { status: 400, error: "unknown action" }), "Canvas: the user's no.op on no.op failed: unknown action");
  const token = "abcdefghijklmnopqrst";
  assert.equal(noteFor("mail.undo", { account: "acme", token }, { ok: true }), "Canvas: the user undid the last mail move on acme");
  assert.equal(noteFor("mail.undo", { account: "acme", token }, { status: 404, error: "that undo has expired" }), "Canvas: the user's mail.undo on acme failed: that undo has expired");
  assert.ok(!noteFor("mail.undo", { account: "acme", token }, { ok: true }).includes(token), "the undo token never reaches the session");
  const long = noteFor("slack.reply", { workspace: "acme", channel: "#general", text: "x".repeat(900) }, { ok: true });
  assert.ok(long.length <= 500, "a note never grows past its cap");
  const noisy = noteFor("mail.archive", { account: "acme", id: "42" }, { ok: true }, { itemId: "a\nb\u0000c", label: "\u{1F600} done" });
  assert.equal(noisy, "Canvas: the user archived acme message 42 (a b c done)", "control bytes and emoji never reach the session");
});

const TEEMS_SHORT = "0a1b2c3d";
const TEEMS_GRAPH = "AAMkADU2YjRlLTExampleId=";

function fakeTeems(state = {}) {
  const calls = [];
  const exec = (path, argv, opts, cb) => {
    calls.push({ path, argv, opts });
    if (state.exit !== undefined) return cb(Object.assign(new Error("Command failed: teems"), { code: state.exit }), "", state.err ?? "");
    return cb(null, "", "");
  };
  return { calls, exec };
}

test("an Outlook op builds the exact teems argv from a Graph id or a short id, and refuses anything else", async () => {
  const { calls, exec } = fakeTeems();
  const opts = { execFile: exec, bin: "/bin/teems" };
  assert.deepEqual(await run("outlook.archive", { id: TEEMS_SHORT }, opts), { ok: true });
  assert.deepEqual(await run("outlook.trash", { id: TEEMS_GRAPH }, opts), { ok: true });
  assert.deepEqual(await run("outlook.read", { id: "AAMk/ADU2+YjRl_-x" }, opts), { ok: true });
  assert.deepEqual(calls[0].argv, ["mail", "archive", TEEMS_SHORT, "--no-interactive"], "teems mail archive <id>, never a shell");
  assert.deepEqual(calls[1].argv, ["mail", "delete", TEEMS_GRAPH, "--no-interactive"], "trash is Deleted Items, and never purges");
  assert.deepEqual(calls[2].argv, ["mail", "mark-read", "AAMk/ADU2+YjRl_-x", "--no-interactive"], "the Graph id rides as one argument");
  assert.equal(calls[0].path, "/bin/teems");
  assert.equal(calls[0].opts.timeout, 15_000);
  assert.equal(calls[0].opts.maxBuffer, 8 * 1024);
  assert.deepEqual(argvFor("outlook.archive", { id: 12345678 }).argv, ["mail", "archive", "12345678", "--no-interactive"], "a numeric short id becomes argv text");
  assert.deepEqual(argvFor("outlook.read", { id: "ABCDEFGH" }).argv, ["mail", "mark-read", "ABCDEFGH", "--no-interactive"]);

  const before = calls.length;
  const refused = [
    ["outlook.archive", { id: "-AAMkADU2" }],
    ["outlook.archive", { id: "--no-interactive" }],
    ["outlook.archive", { id: "-y" }],
    ["outlook.trash", { id: "short" }],
    ["outlook.trash", { id: "AAMk 4YjRl" }],
    ["outlook.trash", { id: "$(id)AAMk" }],
    ["outlook.trash", { id: "x".repeat(513) }],
    ["outlook.read", { id: "" }],
    ["outlook.read", {}],
    ["outlook.read", { id: 42 }],
    ["outlook.read", { id: { id: TEEMS_SHORT } }],
    ["outlook.read", { id: TEEMS_SHORT, account: "acme" }],
    ["outlook.archive", { id: TEEMS_SHORT, folder: "Archive" }],
    ["outlook.archive", { id: TEEMS_SHORT, text: "On it" }],
    ["outlook.archive", "AAMkADU2"],
    ["outlook.delete", { id: TEEMS_SHORT }],
  ];
  for (const [op, args] of refused) {
    const r = await run(op, args, opts);
    assert.equal(r.status, 400, `${op} ${JSON.stringify(args)}`);
  }
  assert.equal(calls.length, before, "a refused id never reached teems");
  assert.equal(argvFor("outlook.archive", { id: "-AAMkADU2" }).error, "id must be a Graph message id or its 16-character short id");
  assert.equal(argvFor("outlook.archive", { id: TEEMS_SHORT }).id, TEEMS_SHORT, "the id is carried for the caller");
  const current = "0a1b2c3d4e5f6789";
  assert.deepEqual(argvFor("outlook.archive", { id: current }).argv, ["mail", "archive", current, "--no-interactive"]);
});

test("an Outlook op maps teems' exit 3 to one fixed sign-in line and never repeats its output", async () => {
  const signIn = await run("outlook.archive", { id: TEEMS_SHORT }, { execFile: fakeTeems({ exit: 3, err: "teems: sign-in needed (run: teems auth login)\n" }).exec, bin: "/bin/teems" });
  assert.equal(signIn.status, 502);
  assert.equal(signIn.error, "Outlook needs you to sign in again");
  assert.equal(signIn.kind, "signin");
  assert.doesNotMatch(signIn.error, /teems|auth login/);

  assert.deepEqual(await run("outlook.read", { id: TEEMS_SHORT }, { execFile: fakeTeems({ exit: 1, err: "cannot reach graph\n" }).exec, bin: "/bin/teems" }), {
    status: 502,
    error: "the mail command failed (exit 1)",
    kind: "exit",
    detail: "cannot reach graph",
  });
  const killed = Object.assign(new Error("killed by SIGTERM"), { killed: true });
  assert.equal((await run("outlook.trash", { id: TEEMS_SHORT }, { execFile: (_p, _a, _o, cb) => cb(killed, "", ""), bin: "/bin/teems" })).error, "the mail command timed out");

  const himalayaExit3 = Object.assign(new Error("Command failed: himalaya"), { code: 3 });
  assert.equal(
    (await run("mail.read", { account: "acme", id: "1" }, { execFile: (_p, _a, _o, cb) => cb(himalayaExit3, "", ""), bin: "/bin/himalaya" })).error,
    "the mail command failed (exit 3)",
    "himalaya's own exit 3 keeps its line: only Outlook has a sign-in code",
  );
});

test("teems is found like himalaya: a CANVAS_TEEMS_BIN pin or an absolute PATH entry, never a shell", async () => {
  const dir = mkdtempSync(join(tmpdir(), "canvas-teems-bin-"));
  const oldPath = process.env.PATH;
  const oldPin = process.env.CANVAS_TEEMS_BIN;
  try {
    delete process.env.CANVAS_TEEMS_BIN;
    process.env.PATH = dir;
    resetTeemsBin();
    assert.equal(teemsBin(), "");
    assert.deepEqual(await run("outlook.archive", { id: TEEMS_SHORT }), { status: 503, error: "teems not found", kind: "notfound" });

    const path = join(dir, "teems");
    writeFileSync(path, "#!/bin/sh\nexit 0\n");
    chmodSync(path, 0o644);
    resetTeemsBin();
    assert.equal(teemsBin(), "", "a file without the execute bit is not teems");
    chmodSync(path, 0o755);
    assert.equal(teemsBin(), path, "a later install is found without a restart");
    process.env.CANVAS_TEEMS_BIN = path;
    resetTeemsBin();
    assert.equal(teemsBin(), path, "the pin wins when it is runnable");
    process.env.CANVAS_TEEMS_BIN = join(dir, "nope");
    resetTeemsBin();
    assert.equal(teemsBin(), "", "a pin that is not a file falls back to nothing");
  } finally {
    if (oldPath === undefined) delete process.env.PATH;
    else process.env.PATH = oldPath;
    if (oldPin === undefined) delete process.env.CANVAS_TEEMS_BIN;
    else process.env.CANVAS_TEEMS_BIN = oldPin;
    resetTeemsBin();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a stub teems binary is handed the exact argv, and its exit 3 becomes the sign-in line", async () => {
  const dir = mkdtempSync(join(tmpdir(), "canvas-teems-stub-"));
  const log = join(dir, "args.txt");
  const path = join(dir, "teems");
  writeFileSync(path, `#!/bin/sh\nprintf '%s\\n' "$@" > '${log}'\ncase "$*" in *" 3bad0000"*) exit 3;; esac\nexit 0\n`);
  chmodSync(path, 0o755);
  try {
    assert.deepEqual(await run("outlook.archive", { id: TEEMS_SHORT }, { bin: path }), { ok: true });
    assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), ["mail", "archive", TEEMS_SHORT, "--no-interactive"]);
    const signIn = await run("outlook.read", { id: "3bad0000" }, { bin: path });
    assert.equal(signIn.status, 502);
    assert.equal(signIn.error, "Outlook needs you to sign in again");
    assert.equal(signIn.kind, "signin");
    assert.equal(typeof signIn.detail, "string", "the log detail stays out of the page's line");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the note a session hears for an Outlook op names the teems id and the fixed failure line", () => {
  assert.equal(noteFor("outlook.archive", { id: TEEMS_SHORT }, { ok: true }, { itemId: "ev-2", label: "Archive" }), "Canvas: the user archived Outlook message 0a1b2c3d (ev-2 Archive)");
  assert.equal(noteFor("outlook.read", { id: TEEMS_SHORT }, { ok: true }), "Canvas: the user marked Outlook message 0a1b2c3d read");
  assert.equal(noteFor("outlook.trash", { id: TEEMS_SHORT }, { ok: true }), "Canvas: the user moved Outlook message 0a1b2c3d to Deleted Items");
  assert.equal(noteFor("outlook.archive", { id: TEEMS_SHORT }, { status: 502, error: "Outlook needs you to sign in again" }), "Canvas: the user's outlook.archive on Outlook message 0a1b2c3d failed: Outlook needs you to sign in again");
});
