// The canvas daemon's zero-LLM action allowlist.
//
// A widget control carries `direct: { op, account, id }` and the page POSTs it
// to /s/<id>/action. This module is the only place an op becomes a process:
// the op must be one of OPS, the arguments are checked against their own
// pattern, and the argv is a fixed array handed to execFile, which never runs
// a shell. Any other op, key or value is a 400 that runs nothing.

import { execFile as nodeExecFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

export const ACTION_TIMEOUT_MS = 15_000;
export const ACTION_MAX_OUTPUT = 8 * 1024;

const ACCOUNT_RE = /^[A-Za-z0-9_-]{1,32}$/;
const ID_RE = /^[0-9]{1,10}$/;

const OPS = {
  "mail.archive": ["account", "id"],
  "mail.read": ["account", "id"],
};

const ARGV = {
  "mail.archive": (a) => ["message", "move", "-a", a.account, "Archive", a.id],
  "mail.read": (a) => ["flag", "add", "-a", a.account, a.id, "seen"],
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
  if (typeof account !== "string" || !ACCOUNT_RE.test(account)) return { status: 400, error: "account must be 1-32 letters, digits, _ or -" };
  if (typeof id !== "string" || !ID_RE.test(id)) return { status: 400, error: "id must be 1-10 digits" };
  return { argv: ARGV[op]({ account, id }), account, id };
}

let found;

/** The himalaya on PATH (or CANVAS_HIMALAYA_BIN), resolved once; "" when there is none. */
export function himalayaBin() {
  if (found !== undefined) return found;
  const pin = process.env.CANVAS_HIMALAYA_BIN;
  if (pin) return (found = existsSync(pin) ? pin : "");
  for (const dir of String(process.env.PATH || "").split(":")) {
    if (!dir) continue;
    const path = join(dir, "himalaya");
    if (existsSync(path)) return (found = path);
  }
  return (found = "");
}

export function resetHimalayaBin() {
  found = undefined;
}

/**
 * Run one allowlisted op. Resolves { ok: true } or { status, error }; the
 * injected execFile (tests) is called with the same argv and options.
 */
export function run(op, args, { execFile: exec = nodeExecFile, bin } = {}) {
  const v = argvFor(op, args);
  if (v.error) return Promise.resolve(v);
  const path = bin ?? himalayaBin();
  if (!path) return Promise.resolve({ status: 503, error: "himalaya not found" });
  return new Promise((ok) => {
    exec(path, v.argv, { timeout: ACTION_TIMEOUT_MS, maxBuffer: ACTION_MAX_OUTPUT, windowsHide: true }, (e, _out, err) => {
      if (!e) return ok({ ok: true });
      const said = String(err || e.message || "").replace(/\s+/g, " ").trim().slice(0, 300);
      if (e.killed) return ok({ status: 504, error: "himalaya timed out" });
      return ok({ status: 502, error: said || "himalaya failed" });
    });
  });
}
