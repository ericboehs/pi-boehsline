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
import { accessSync, constants, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";

export const ACTION_TIMEOUT_MS = 15_000;
export const ACTION_MAX_OUTPUT = 8 * 1024;

// A leading - could be read as another option after -a, so the first byte is a
// letter or a digit and only the rest may carry _ or -.
const ACCOUNT_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const ID_RE = /^[0-9]{1,10}$/;

const OPS = {
  "mail.archive": ["account", "id"],
  "mail.read": ["account", "id"],
  "mail.trash": ["account", "id"],
};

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
  const rawId = args.id;
  const id = typeof rawId === "number" && Number.isInteger(rawId) ? String(rawId) : rawId;
  if (typeof account !== "string" || !ACCOUNT_RE.test(account)) return { status: 400, error: "account must be 1-32 letters, digits, _ or -, starting with a letter or digit" };
  if (typeof id !== "string" || !ID_RE.test(id)) return { status: 400, error: "id must be 1-10 digits" };
  return { argv: ARGV[op]({ account, id }), account, id };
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
 * execFile (tests) is called with the same argv and options.
 */
export function run(op, args, { execFile: exec = nodeExecFile, bin } = {}) {
  const v = argvFor(op, args);
  if (v.error) return Promise.resolve(v);
  const path = bin ?? himalayaBin();
  if (!path) return Promise.resolve({ status: 503, error: "himalaya not found", kind: "notfound" });
  return new Promise((ok) => {
    exec(path, v.argv, { timeout: ACTION_TIMEOUT_MS, maxBuffer: ACTION_MAX_OUTPUT, windowsHide: true }, (e, _out, err) => {
      if (!e) return ok({ ok: true });
      const detail = detailOf(err || e.message);
      // A maxBuffer overflow also kills the child, so it is checked first.
      if (e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return ok({ ...FAILED.output, kind: "output", detail });
      if (e.killed) return ok({ ...FAILED.timeout, kind: "timeout", detail });
      const code = Number.isInteger(e.code) ? e.code : null;
      return ok({ status: 502, error: code === null ? "the mail command failed" : `the mail command failed (exit ${code})`, kind: "exit", detail });
    });
  });
}
