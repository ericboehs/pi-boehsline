// The canvas daemon's zero-LLM action allowlist.
//
// A widget control carries `direct: { op, account, id }` and the page POSTs it
// to /s/<id>/action. This module is the only place an op becomes a process:
// the op must be one of OPS, the arguments are checked against their own
// pattern, and the argv is a fixed array handed to execFile, which never runs
// a shell. Any other op, key or value is a 400 that runs nothing.
//
// A failure is reported by kind, never by himalaya's own words: the page gets
// one fixed line ("the mail command failed (exit 1)"), while the sanitised
// summary stays in the daemon log.

import { execFile as nodeExecFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, constants, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";

export const ACTION_TIMEOUT_MS = 15_000;
export const ACTION_MAX_OUTPUT = 8 * 1024;
export const UNDO_TTL_MS = 10 * 60_000;
const HEADERS_MAX_OUTPUT = 256 * 1024;
const SCAN_PAGE = 200;
const SCAN_CONFIRMS = 5;
const UNDO_MAX = 500;
const SUBJECT_MAX = 998;
const SENDER_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+$/;

// A leading - could be read as another option after -a, so the first byte is a
// letter or a digit and only the rest may carry _ or -.
const ACCOUNT_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const ID_RE = /^[0-9]{1,10}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{16,64}$/;

const OPS = {
  "mail.archive": ["account", "id"],
  "mail.read": ["account", "id"],
  "mail.trash": ["account", "id"],
  "mail.undo": ["account", "token"],
};

const MOVED_TO = { "mail.archive": "Archive", "mail.trash": "Trash" };
const SOURCE_FOLDER = "INBOX";

const ARGV = {
  "mail.archive": (a) => ["message", "move", "-a", a.account, "Archive", a.id],
  "mail.read": (a) => ["flag", "add", "-a", a.account, a.id, "seen"],
  "mail.trash": (a) => ["message", "move", "-a", a.account, "Trash", a.id],
};

/** What the page may see for each failure kind; the detail never leaves the log. */
const FAILED = {
  timeout: { status: 504, error: "the mail command timed out" },
  output: { status: 502, error: "the mail command printed too much output" },
};

/** The op's fixed argv, or { status, error } for anything the allowlist refuses. */
export function argvFor(op, args) {
  if (typeof op !== "string" || !Object.hasOwn(OPS, op)) return { status: 400, error: "unknown action" };
  const keys = OPS[op];
  if (!args || typeof args !== "object" || Array.isArray(args)) return { status: 400, error: "action arguments must be an object" };
  for (const k of Object.keys(args)) if (!keys.includes(k)) return { status: 400, error: `unexpected ${k}` };
  const account = args.account;
  if (typeof account !== "string" || !ACCOUNT_RE.test(account)) return { status: 400, error: "account must be 1-32 letters, digits, _ or -, starting with a letter or digit" };
  if (op === "mail.undo") {
    const token = args.token;
    if (typeof token !== "string" || !TOKEN_RE.test(token)) return { status: 400, error: "token must be 16-64 letters, digits, _ or -" };
    return { undo: { account, token }, account };
  }
  const rawId = args.id;
  const id = typeof rawId === "number" && Number.isInteger(rawId) ? String(rawId) : rawId;
  if (typeof id !== "string" || !ID_RE.test(id)) return { status: 400, error: "id must be 1-10 digits" };
  return { argv: ARGV[op]({ account, id }), account, id };
}

const UNDO = new Map();

export function resetUndoStore() {
  UNDO.clear();
}

const liveUndo = (now) => {
  for (const [token, record] of UNDO) if (record.expires <= now) UNDO.delete(token);
};

function rememberUndo(record, now = Date.now()) {
  liveUndo(now);
  while (UNDO.size >= UNDO_MAX) UNDO.delete(UNDO.keys().next().value);
  const token = randomBytes(18).toString("base64url");
  UNDO.set(token, { ...record, expires: now + UNDO_TTL_MS });
  return token;
}

function lookupUndo(session, token, now = Date.now()) {
  liveUndo(now);
  const record = UNDO.get(token);
  if (!record || record.session !== session) return { status: 404, error: "that undo has expired" };
  return { record };
}

let found;

/** A path that is a regular file we may execute, never a directory or a shell script's neighbour. */
const runnable = (path) => {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/**
 * The himalaya on PATH (or CANVAS_HIMALAYA_BIN): a regular, executable file,
 * absolute PATH entries only. A hit is remembered but re-checked before each
 * use; a miss is not remembered, so installing himalaya later needs no restart.
 */
export function himalayaBin() {
  if (found && runnable(found)) return found;
  found = undefined;
  const pin = process.env.CANVAS_HIMALAYA_BIN;
  if (pin) return runnable(pin) ? (found = pin) : "";
  for (const dir of String(process.env.PATH || "").split(":")) {
    if (!dir || !isAbsolute(dir)) continue;
    const path = join(dir, "himalaya");
    if (runnable(path)) return (found = path);
  }
  return "";
}

export function resetHimalayaBin() {
  found = undefined;
}

/** One printable log line: no control bytes, no newlines, capped. Log only. */
const detailOf = (text) =>
  String(text ?? "")
    .replace(/[^\x20-\x7E]+/g, " ")
    .replace(/ +/g, " ")
    .trim()
    .slice(0, 120);

/**
 * Run one allowlisted op. Resolves { ok: true } or { status, error, kind,
 * detail }; `detail` is for the daemon log and never for the page. The injected
 * execFile (tests) is called with the same argv, options and `session` (undo).
 */
export function run(op, args, { execFile: exec = nodeExecFile, bin, session = "" } = {}) {
  const v = argvFor(op, args);
  if (v.error) return Promise.resolve(v);
  if (v.undo && !session) return Promise.resolve({ status: 404, error: "that undo has expired" });
  const path = bin ?? himalayaBin();
  if (!path) return Promise.resolve({ status: 503, error: "himalaya not found", kind: "notfound" });
  const ctx = { exec, path, session };
  if (v.undo) return undoMove(v.undo, ctx);
  if (MOVED_TO[op]) return moveWithUndo(op, v, ctx);
  return call(ctx, v.argv, ACTION_MAX_OUTPUT).then((r) => (r.e ? failed(r) : { ok: true }));
}

function call({ exec, path }, argv, maxBuffer) {
  return new Promise((ok) => {
    exec(path, argv, { timeout: ACTION_TIMEOUT_MS, maxBuffer, windowsHide: true }, (e, out, err) => ok({ e, out: String(out ?? ""), err: String(err ?? "") }));
  });
}

function failed({ e, err }) {
  const detail = detailOf(err || e.message);
  // A maxBuffer overflow also kills the child, so it is checked first.
  if (e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return { ...FAILED.output, kind: "output", detail };
  if (e.killed) return { ...FAILED.timeout, kind: "timeout", detail };
  const code = Number.isInteger(e.code) ? e.code : null;
  return { status: 502, error: code === null ? "the mail command failed" : `the mail command failed (exit ${code})`, kind: "exit", detail };
}

const headersArgv = (argv) => ["message", "read", "--preview", "-H", "Message-ID", "-H", "Subject", "-H", "From", ...argv];

function headerValue(text, name) {
  const re = new RegExp(`^${name}:[ \\t]*(.*)$`, "im");
  return String(text.split(/\r?\n\r?\n/)[0] ?? "").match(re)?.[1]?.trim() ?? "";
}

const bareId = (value) => value.replace(/^</, "").replace(/>$/, "").trim();
const addrOf = (value) => (value.match(/<([^>]+)>/)?.[1] ?? value).trim().toLowerCase();

async function movedHint(ctx, account, id) {
  const r = await call(ctx, headersArgv(["-a", account, id]), HEADERS_MAX_OUTPUT);
  if (r.e) return null;
  const messageId = bareId(headerValue(r.out, "Message-ID"));
  if (!/^[^\s<>]{3,254}$/.test(messageId)) return null;
  return { messageId, subject: headerValue(r.out, "Subject").slice(0, SUBJECT_MAX), sender: addrOf(headerValue(r.out, "From")) };
}

async function moveWithUndo(op, v, ctx) {
  const hint = await movedHint(ctx, v.account, v.id);
  const moved = await call(ctx, v.argv, ACTION_MAX_OUTPUT);
  if (moved.e) return failed(moved);
  if (!hint || !ctx.session) return { ok: true };
  const token = rememberUndo({ session: ctx.session, account: v.account, ...hint, from: SOURCE_FOLDER, to: MOVED_TO[op] });
  return { ok: true, undo: token };
}

async function envelopesIn(ctx, account, folder, from = "") {
  const argv = ["envelope", "list", "-a", account, "-f", folder, "--page-size", String(SCAN_PAGE), "--output", "json"];
  if (from) argv.push("from", from);
  const r = await call(ctx, argv, HEADERS_MAX_OUTPUT);
  if (r.e) return null;
  try {
    const list = JSON.parse(r.out.trim() || "[]");
    return Array.isArray(list) ? list.filter((e) => e && typeof e.id === "string" && ID_RE.test(e.id)) : null;
  } catch {
    return null;
  }
}

async function messageIdIn(ctx, account, folder, id) {
  const r = await call(ctx, headersArgv(["-a", account, "-f", folder, id]), HEADERS_MAX_OUTPUT);
  return r.e ? "" : bareId(headerValue(r.out, "Message-ID"));
}

async function confirmMoved(ctx, record, list) {
  const candidates = list.filter((e) => String(e.subject ?? "") === record.subject && addrOf(String(e.from?.addr ?? "")) === record.sender).slice(0, SCAN_CONFIRMS);
  for (const e of candidates) if ((await messageIdIn(ctx, record.account, record.to, e.id)) === record.messageId) return e;
  return null;
}

async function findMoved(ctx, record) {
  const list = await envelopesIn(ctx, record.account, record.to);
  if (!list) return null;
  const hit = await confirmMoved(ctx, record, list);
  if (hit || !SENDER_RE.test(record.sender)) return hit;
  const older = await envelopesIn(ctx, record.account, record.to, record.sender);
  return older ? confirmMoved(ctx, record, older) : null;
}

async function undoMove({ account, token }, ctx) {
  const found = lookupUndo(ctx.session, token);
  if (found.error) return found;
  const record = found.record;
  if (record.account !== account) return { status: 404, error: "that undo has expired" };
  UNDO.delete(token);
  const envelope = await findMoved(ctx, record);
  if (!envelope) {
    UNDO.set(token, record);
    return { status: 404, error: `the message is not in ${record.to} any more` };
  }
  const moved = await call(ctx, ["message", "move", "-a", record.account, "-f", record.to, record.from, envelope.id], ACTION_MAX_OUTPUT);
  if (moved.e) {
    UNDO.set(token, record);
    return failed(moved);
  }
  return { ok: true };
}
