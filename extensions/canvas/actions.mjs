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
import { accessSync, chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, rmSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";

export const ACTION_TIMEOUT_MS = 15_000;
export const ACTION_MAX_OUTPUT = 8 * 1024;
export const UNDO_TTL_MS = 10 * 60_000;
export const ACTION_MAX_TEXT = 4000;
export const FOLDER_TTL_MS = 10 * 60_000;
const HEADERS_MAX_OUTPUT = 256 * 1024;
const FOLDER_MAX_OUTPUT = 256 * 1024;
const TEMPLATE_MAX_OUTPUT = 256 * 1024;
const NOTE_MAX = 500;
const SCAN_PAGE = 200;
const SCAN_CONFIRMS = 5;
const UNDO_MAX = 500;
const SUBJECT_MAX = 998;
const SENDER_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+$/;

// A leading - could be read as another option after -a, so the first byte is a
// letter or a digit and only the rest may carry _ or -.
const ACCOUNT_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const ID_RE = /^[0-9]{1,10}$/;
const GRAPH_ID_RE = /^[A-Za-z0-9_=+/-]{8,512}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{16,64}$/;
const CHANNEL_RE = /^(#?[a-z0-9][a-z0-9._-]{0,79}|[CDG][A-Z0-9]{8,12})$/;
const THREAD_RE = /^\d{10}\.\d{6}$/;
// A Message-ID, printable ASCII only, matching index.ts's messageId and render.mjs's check.
const MESSAGE_ID_RE = /^[!-;=?-~]{3,254}$/;
// A mail folder name: "INBOX", "Archive", "[Gmail]/All Mail". No control bytes
// and no leading - (which himalaya would read as another option).
const FOLDER_RE = /^[A-Za-z0-9[][A-Za-z0-9 ._+&()/[\]-]{0,119}$/;

const OPS = {
  "mail.archive": ["account", "id", "messageId"],
  "mail.body": ["account", "id", "folder", "messageId", "html"],
  "mail.read": ["account", "id", "messageId"],
  "mail.trash": ["account", "id", "messageId"],
  "mail.undo": ["account", "token"],
  "mail.reply": ["account", "id", "text", "messageId"],
  "outlook.archive": ["id"],
  "outlook.read": ["id"],
  "outlook.trash": ["id"],
  "slack.read": ["workspace", "channel"],
  "slack.reply": ["workspace", "channel", "thread", "text"],
};

// Account to folder overrides, as JSON maps in the daemon's environment.
const FOLDER_ENV = { "mail.archive": "PI_CANVAS_MAIL_ARCHIVE_FOLDER", "mail.trash": "PI_CANVAS_MAIL_TRASH_FOLDER" };
// The folder each move wants, best first. A Gmail account has no Archive or
// Trash, so the resolution falls through to its All Mail and Trash folders.
const MOVED_TO = {
  "mail.archive": ["Archive", "[Gmail]/All Mail", "[Google Mail]/All Mail"],
  "mail.trash": ["Trash", "[Gmail]/Trash", "[Google Mail]/Trash"],
};
const SOURCE_FOLDER = "INBOX";
// The only folders `mail.body` reads: the inbox, or the folder `mail.archive`
// would resolve to on this account. Nothing else, so the op cannot page through
// Sent, Drafts or a stranger's folder.
const BODY_FOLDERS = new Set(MOVED_TO["mail.archive"]);
const NEEDED = new Set(["account", "id", "token", "workspace", "channel", "text"]);
const LOCKED_OPS = new Set(["mail.body", "mail.read", "mail.archive", "mail.trash"]);

const MOVE_ARGV = (a, to) => ["message", "move", "-a", a.account, to, a.id];

const ARGV = {
  "mail.archive": (a) => MOVE_ARGV(a, MOVED_TO["mail.archive"][0]),
  "mail.body": (a) => ["message", "read", "--preview", "--no-headers", "-a", a.account, "-f", a.folder, a.id],
  "mail.read": (a) => ["flag", "add", "-a", a.account, a.id, "seen"],
  "mail.trash": (a) => MOVE_ARGV(a, MOVED_TO["mail.trash"][0]),
  "mail.reply": (a) => ["template", "reply", "-a", a.account, a.id, a.text],
  "outlook.archive": (a) => ["mail", "archive", a.id, "--no-interactive"],
  "outlook.read": (a) => ["mail", "mark-read", a.id, "--no-interactive"],
  "outlook.trash": (a) => ["mail", "delete", a.id, "--no-interactive"],
  "slack.read": (a) => ["unread", "clear", a.channel, "-w", a.workspace],
  "slack.reply": (a) => ["send", a.channel, a.text, "-w", a.workspace, ...(a.thread ? ["--thread", a.thread] : []), "-y"],
};

const MAIL_SEND_ARGV = (v) => ["template", "send", "-a", v.account];

const checkId = (value) => {
  const id = typeof value === "number" && Number.isInteger(value) ? String(value) : value;
  return typeof id === "string" && ID_RE.test(id) ? { ok: id } : { error: "id must be 1-10 digits" };
};

const checkGraphId = (value) => {
  const id = typeof value === "number" && Number.isInteger(value) ? String(value) : value;
  if (typeof id !== "string" || id.startsWith("-") || !GRAPH_ID_RE.test(id)) return { error: "id must be a Graph message id or its 16-character short id" };
  return { ok: id };
};

const checkArg = (key, value, op) => {
  if (key === "id") return checkId(value);
  if (key === "account") {
    return typeof value === "string" && ACCOUNT_RE.test(value) ? { ok: value } : { error: "account must be 1-32 letters, digits, _ or -, starting with a letter or digit" };
  }
  if (key === "workspace") {
    return typeof value === "string" && ACCOUNT_RE.test(value) ? { ok: value } : { error: "workspace must be 1-32 letters, digits, _ or -, starting with a letter or digit" };
  }
  if (key === "channel") {
    return typeof value === "string" && CHANNEL_RE.test(value) ? { ok: value } : { error: "channel must be a #name or a Slack id" };
  }
  if (key === "thread") {
    return typeof value === "string" && THREAD_RE.test(value) ? { ok: value } : { error: "thread must be a Slack timestamp" };
  }
  if (key === "token") {
    return typeof value === "string" && TOKEN_RE.test(value) ? { ok: value } : { error: "token must be 16-64 letters, digits, _ or -" };
  }
  if (key === "folder") {
    // No `..`: "INBOX/../Sent" is not a folder a move or a read may name.
    const ok = typeof value === "string" && FOLDER_RE.test(value) && !/(^|\/)\.\.(\/|$)/.test(value);
    return ok ? { ok: value } : { error: "folder must be a mail folder name" };
  }
  if (key === "messageId") {
    const messageId = typeof value === "string" ? bareId(value) : "";
    return MESSAGE_ID_RE.test(messageId) ? { ok: messageId } : { error: "messageId must be a message id" };
  }
  if (key === "html") return typeof value === "boolean" ? { ok: value } : { error: "html must be true or false" };
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) return { error: "text is empty" };
  if (text.startsWith("-")) return { error: "text must not start with -" };
  if (text.includes("<#")) return { error: "text must not contain <#" };
  if (op === "slack.reply" && text.includes("<!")) return { error: "text must not contain <!" };
  if (text.includes("\0")) return { error: "text must not contain NUL" };
  return text.length > ACTION_MAX_TEXT ? { error: `text is over ${ACTION_MAX_TEXT} characters` } : { ok: text };
};

/** What the page may see for each failure kind; the detail never leaves the log. */
const FAILED = {
  timeout: (tool) => ({ status: 504, error: `the ${tool} command timed out` }),
  output: (tool) => ({ status: 502, error: `the ${tool} command printed too much output` }),
};

const SIGN_IN_EXIT = 3;
const SIGN_IN_LINE = "Outlook needs you to sign in again";

/** The op's fixed argv, or { status, error } for anything the allowlist refuses. */
export function argvFor(op, args) {
  if (typeof op !== "string" || !Object.hasOwn(OPS, op)) return { status: 400, error: "unknown action" };
  const keys = OPS[op];
  if (!args || typeof args !== "object" || Array.isArray(args)) return { status: 400, error: "action arguments must be an object" };
  for (const k of Object.keys(args)) if (!keys.includes(k)) return { status: 400, error: `unexpected ${k}` };
  const vals = {};
  for (const k of keys) {
    if (!NEEDED.has(k) && (args[k] === undefined || args[k] === null || args[k] === "")) continue;
    const got = k === "id" && op.startsWith("outlook.") ? checkGraphId(args[k]) : checkArg(k, args[k], op);
    if (got.error) return { status: 400, error: got.error };
    vals[k] = got.ok;
  }
  if (op === "mail.reply" && !vals.messageId) return { status: 400, error: "messageId is required" };
  if (op === "mail.undo") return { undo: { account: vals.account, token: vals.token }, account: vals.account };
  if (op === "mail.body") {
    // A card may read its own folder, but only INBOX or the account's archive
    // folder: those are the only two names `mail.archive` could resolve to.
    const folder = vals.folder ?? SOURCE_FOLDER;
    const inbox = folder.toUpperCase() === SOURCE_FOLDER;
    if (!inbox && !BODY_FOLDERS.has(folder) && folder !== overriddenFolder("mail.archive", vals.account)) {
      return { status: 400, error: "folder must be INBOX or the account's archive folder" };
    }
    // No -f is INBOX to himalaya too, but naming it keeps the argv one shape.
    vals.folder = inbox ? SOURCE_FOLDER : folder;
  }
  return { argv: ARGV[op](vals), ...vals };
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

function finder(name, pinEnv) {
  let found;
  const find = () => {
    if (found && runnable(found)) return found;
    found = undefined;
    const pin = process.env[pinEnv];
    if (pin) return runnable(pin) ? (found = pin) : "";
    for (const dir of String(process.env.PATH || "").split(":")) {
      if (!dir || !isAbsolute(dir)) continue;
      const path = join(dir, name);
      if (runnable(path)) return (found = path);
    }
    return "";
  };
  find.reset = () => {
    found = undefined;
  };
  return find;
}

export const himalayaBin = finder("himalaya", "CANVAS_HIMALAYA_BIN");
export const slkBin = finder("slk", "CANVAS_SLK_BIN");
export const teemsBin = finder("teems", "CANVAS_TEEMS_BIN");

export const resetHimalayaBin = () => himalayaBin.reset();
export const resetSlkBin = () => slkBin.reset();
export const resetTeemsBin = () => teemsBin.reset();

/** One printable log line: no control bytes, no newlines, capped. Log only. */
const detailOf = (text) =>
  String(text ?? "")
    .replace(/[^\x20-\x7E]+/g, " ")
    .replace(/ +/g, " ")
    .trim()
    .slice(0, 120);

const noteLine = (v, max = 40) =>
  String(v ?? "")
    .replace(/[^\x20-\x7E]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);

const mailRef = (a) => `${noteLine(a.account, 40)} message ${noteLine(a.id, 20)}`;
const outlookRef = (a) => `Outlook message ${noteLine(a.id, 60)}`;
const slackRef = (a) => `${noteLine(a.workspace, 40)} ${noteLine(a.channel, 80)}`;

const NOTE_DONE = {
  "mail.archive": (a) => `archived ${mailRef(a)}`,
  "mail.read": (a) => `marked ${mailRef(a)} read`,
  "mail.trash": (a) => `moved ${mailRef(a)} to Trash`,
  "mail.undo": (a) => `undid the last mail move on ${noteLine(a.account, 40)}`,
  "mail.reply": (a) => `replied to ${mailRef(a)}: ${noteLine(a.text, 200)}`,
  "outlook.archive": (a) => `archived ${outlookRef(a)}`,
  "outlook.read": (a) => `marked ${outlookRef(a)} read`,
  "outlook.trash": (a) => `moved ${outlookRef(a)} to Deleted Items`,
  "slack.read": (a) => `marked ${slackRef(a)} read`,
  "slack.reply": (a) => `replied in ${slackRef(a)}: ${noteLine(a.text, 200)}`,
};

const NOTE_REF = {
  "mail.archive": mailRef,
  "mail.read": mailRef,
  "mail.trash": mailRef,
  "mail.undo": (a) => noteLine(a.account, 40),
  "mail.reply": mailRef,
  "outlook.archive": outlookRef,
  "outlook.read": outlookRef,
  "outlook.trash": outlookRef,
  "slack.read": slackRef,
  "slack.reply": slackRef,
};

export function noteFor(op, args, res, meta = {}) {
  const a = args && typeof args === "object" ? args : {};
  const tag = [noteLine(meta.itemId, 40), noteLine(meta.label, 40)].filter(Boolean).join(" ");
  const tail = tag ? ` (${tag})` : "";
  const named = noteLine(op, 40) || "an action";
  if (res?.ok) {
    const did = NOTE_DONE[op] ? NOTE_DONE[op](a) : named;
    return noteLine(`Canvas: the user ${did}${tail}`, NOTE_MAX);
  }
  const what = NOTE_REF[op] ? NOTE_REF[op](a) : named;
  return noteLine(`Canvas: the user's ${named} on ${what} failed${tail}: ${noteLine(res?.error || "it did not run", 200)}`, NOTE_MAX);
}

// Inspect stderr only: execFile's error message can include the user's reply text.
function missingMessage(stderr) {
  const text = String(stderr ?? "").replace(/\x1b\[[0-9;]*m/g, "");
  return /\bempty entries\b/i.test(text)
    || /\b(?:no such|no matching|(?:cannot|could not|failed to) find(?: the)?) (?:message|email|envelope|uid)s?\b/i.test(text)
    || /\b(?:message|email|envelope|uid)(?: (?:with )?(?:id|uid))?(?: [#:]?\d+)?:? (?:was )?(?:not found|does not exist)\b/i.test(text);
}

function once(exec, path, argv, { tool, targetsMessage = false, stdin = null, maxBuffer = ACTION_MAX_OUTPUT, signIn = "", timeout = ACTION_TIMEOUT_MS }) {
  return new Promise((ok) => {
    let child;
    try {
      child = exec(path, argv, { timeout, maxBuffer, windowsHide: true }, (e, out, err) => {
        if (!e) return ok({ ok: true, out: String(out ?? "") });
        const detail = detailOf(err || e.message);
        // A maxBuffer overflow also kills the child, so it is checked first.
        if (e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return ok({ ...FAILED.output(tool), kind: "output", detail });
        if (e.killed) return ok({ ...FAILED.timeout(tool), kind: "timeout", detail });
        if (e.code === "ENOENT") return ok({ status: 503, error: `${tool === "slack" ? "slk" : signIn ? "teems" : "himalaya"} not found`, kind: "notfound", detail });
        const code = Number.isInteger(e.code) ? e.code : null;
        if (targetsMessage && code !== null && missingMessage(err)) {
          return ok({ status: 404, kind: "gone", error: "This message is no longer in this folder. It may have been moved or deleted elsewhere.", detail });
        }
        if (signIn && code === SIGN_IN_EXIT) return ok({ status: 502, error: signIn, kind: "signin", detail });
        return ok({ status: 502, error: code === null ? `the ${tool} command failed` : `the ${tool} command failed (exit ${code})`, kind: "exit", detail });
      });
    } catch (e) {
      return ok({ status: 502, error: `the ${tool} command failed`, kind: "spawn", detail: detailOf(e?.message) });
    }
    child?.stdin?.on?.("error", () => {});
    if (stdin != null) child?.stdin?.end(stdin);
  });
}

/**
 * Run one allowlisted op. Resolves { ok: true } or { status, error, kind,
 * detail }; `detail` is for the daemon log and never for the page. The injected
 * execFile (tests) is called with the same argv, options and `session` (undo);
 * `root` is the canvas root a body export's temp dir lives under. `allowed`,
 * when given, sees the op and its validated arguments (the shape argvFor
 * returns) and refuses one the page's card never stored: that is a 403, not a
 * 400, and the allowlist's own refusals still come first.
 */
export function run(op, args, { execFile: exec = nodeExecFile, bin, session = "", root = "", now = Date.now, allowed, replyTo } = {}) {
  const v = argvFor(op, args);
  if (v.error) return Promise.resolve(v);
  if (allowed && !allowed(op, v)) return Promise.resolve({ status: 403, error: "that action is not on this card" });
  if (op === "mail.reply" && !validRecipient(replyTo)) {
    return Promise.resolve({ status: 409, error: "This card has no valid reply address, so it can't send a reply.", kind: "blocked" });
  }
  if (v.undo && !session) return Promise.resolve({ status: 404, error: "that undo has expired" });
  const slack = op.startsWith("slack.");
  const outlook = op.startsWith("outlook.");
  const tool = slack ? "slack" : "mail";
  const binFor = slack ? slkBin : outlook ? teemsBin : himalayaBin;
  const path = bin ?? binFor();
  if (!path) return Promise.resolve({ status: 503, error: `${slack ? "slk" : outlook ? "teems" : "himalaya"} not found`, kind: "notfound" });
  const ctx = { exec, path, session, root, now, replyTo };
  const go = () => dispatch(op, v, ctx, tool, outlook);
  return LOCKED_OPS.has(op) ? serialized(`${v.account}\n${v.id}`, go) : go();
}

function dispatch(op, v, ctx, tool, outlook) {
  const { exec, path } = ctx;
  if (v.undo) return undoMove(v.undo, ctx);
  if (MOVED_TO[op]) return moveWithUndo(op, v, ctx);
  if (op === "mail.body") return readMessageBody(v, ctx);
  const plain = () => {
    const sent = op === "slack.reply" ? mayHaveSent : (r) => r;
    return once(exec, path, v.argv, { tool, targetsMessage: op === "mail.read", ...(outlook ? { signIn: SIGN_IN_LINE } : {}) }).then((r) => (r.ok ? { ok: true } : sent(r)));
  };
  if (op !== "mail.reply") {
    if (op === "mail.read" && v.messageId) {
      return movedHint(ctx, v.account, v.id).then((hint) => changedMessage(hint, v.messageId) ?? plain());
    }
    return plain();
  }
  return once(exec, path, v.argv, { tool, targetsMessage: true, maxBuffer: TEMPLATE_MAX_OUTPUT }).then(async (t) => {
    if (!t.ok) return t;
    if (!t.out.trim()) return { status: 502, error: "himalaya printed no reply to send", kind: "template", detail: "empty template" };
    if (v.messageId && bareId(headerValue(t.out, "In-Reply-To")) !== v.messageId) {
      return { status: 409, error: "the message changed; check it before replying", kind: "changed", detail: `in-reply-to ${bareId(headerValue(t.out, "In-Reply-To"))}` };
    }
    const template = selfReply(t.out, ctx.replyTo);
    const refused = checkRecipients(template, ctx.replyTo);
    if (refused) return refused;
    const headers = await mailRun(ctx, headersArgv(["-H", "Reply-To", "-a", v.account, v.id]), HEADERS_MAX_OUTPUT);
    if (!headers.ok) return headers;
    if (bareId(headerValue(headers.out, "Message-ID")) !== v.messageId) {
      return { status: 409, error: "The message changed; check it before replying.", kind: "changed" };
    }
    const matches = ["From", "Reply-To"].some((name) => {
      const value = headerValue(headers.out, name);
      const address = /^(?:"[^"\\]*"|[^<>@",]*)\s*<([^<>]+)>$/.exec(value)?.[1] ?? value;
      return validRecipient(address) && address.toLowerCase() === ctx.replyTo.toLowerCase();
    });
    if (!matches) return { status: 409, error: "Reply address doesn't match From or Reply-To.", kind: "changed" };
    return once(exec, path, MAIL_SEND_ARGV(v), { tool, stdin: template }).then((s) => (s.ok ? { ok: true } : mayHaveSent(s)));
  });
}

// Replying to a message you sent yourself, himalaya drops your own address and
// leaves To empty. When the card is bound to that same address, send it there.
function selfReply(template, bound) {
  if (!bound) return template;
  const split = /\r?\n\r?\n/.exec(template);
  if (!split) return template;
  const head = template.slice(0, split.index);
  const lines = head.split(/\r?\n/);
  const from = lines.find((l) => /^from:/i.test(l)) ?? "";
  const self = /<([^<>]+)>\s*$/.exec(from)?.[1] ?? from.replace(/^from:/i, "").trim();
  if (self !== bound) return template;
  if (lines.some((l) => /^(to|cc|bcc):\s*\S/i.test(l) || /^[ \t]/.test(l))) return template;
  const to = lines.findIndex((l) => /^to:\s*$/i.test(l));
  if (to < 0) return template;
  const eol = head.includes("\r\n") ? "\r\n" : "\n";
  lines[to] = `To: ${bound}`;
  return lines.join(eol) + template.slice(split.index);
}

export const validRecipient = (address) => typeof address === "string" && address.length <= 254 && /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9.-]+$/.test(address);

// Accept only unambiguous mailbox lists. Never extract just the first angle
// address: a second recipient can follow it or appear on a folded/repeated line.
function checkRecipients(template, bound) {
  const unknown = { status: 409, error: "Canvas couldn't verify the reply recipient, so it didn't send the reply.", kind: "changed" };
  const headers = template.split(/\r?\n\r?\n/, 1)[0].replace(/\r?\n[ \t]+/g, " ");
  if (/\r(?!\n)|\0/.test(headers)) return unknown;
  let hasTo = false;
  for (const line of headers.split(/\r?\n/)) {
    if (!/^[!-9;-~]+:/.test(line) || /^resent-/i.test(line)) return unknown;
    const field = /^(to|cc|bcc):/i.exec(line);
    if (!field) continue;
    const value = line.slice(field[0].length).trim();
    if (!value) continue;
    if (field[1].toLowerCase() === "to") hasTo = true;
    // A quoted display name can contain commas; consume it as a unit.
    const mailbox = /(?:(?:"[^"\\]*"[ \t]*|[^,<>@"():;\\]*)<([^<>]+)>[ \t]*|([^,<>]+))(?:,[ \t]*|$)/y;
    while (mailbox.lastIndex < value.length) {
      const match = mailbox.exec(value);
      const address = match?.[1] ?? match?.[2]?.trim();
      if (!validRecipient(address)) return unknown;
      if (address.toLowerCase() !== bound.toLowerCase()) return { status: 409, error: `The reply would go to ${address}, not this card's address, so it wasn't sent.`, kind: "changed" };
    }
  }
  return hasTo ? null : unknown;
}

export const MAY_HAVE_SENT = "the reply may have been sent; check before sending again";
const mayHaveSent = (r) => (r.kind === "notfound" || r.kind === "spawn" || r.status === 400 ? r : { ...r, status: 504, error: MAY_HAVE_SENT });

const BODY_LOCKS = new Map();

function serialized(key, work) {
  const prev = BODY_LOCKS.get(key) ?? Promise.resolve();
  const running = prev.then(work);
  const tail = running.then(
    () => {},
    () => {},
  );
  BODY_LOCKS.set(key, tail);
  tail.then(() => {
    if (BODY_LOCKS.get(key) === tail) BODY_LOCKS.delete(key);
  });
  return running;
}

export const resetBodyLocks = () => BODY_LOCKS.clear();

const mailRun = (ctx, argv, maxBuffer = ACTION_MAX_OUTPUT, timeout = ACTION_TIMEOUT_MS) =>
  once(ctx.exec, ctx.path, argv, { tool: "mail", maxBuffer, timeout, targetsMessage: argv[0] === "message" && (argv[1] === "read" || argv[1] === "move") });

// A message's own text. `mail.body` hands the card the message itself: read-only,
// no done entry, no note, no undo. himalaya 1.2 prints it as text (`--preview`
// keeps it unread, `--no-headers` drops the header block the card already
// shows), and that text is the answer as it came: a body that happens to be
// JSON is a body, never a pair of parts to interpret. The message is also
// exported for its html: a plain+html message prints only the plain part, so
// nothing in that text says what else it carries, and a missing or empty
// index.html leaves the text as the whole answer. The export is the one thing
// that touches the seen flag, and the flag is cleared again in a finally.
export const BODY_MAX_TEXT = 64 * 1024;
export const BODY_MAX_HTML = 512 * 1024;
const MAY_SHOW_READ = "the message may now show as read";
export const BODY_BUDGET_MS = 14_000;
export const CLEAR_SEEN_TIMEOUT_MS = 5_000;
const FLAG_REMOVE_SEEN = (v) => ["flag", "remove", "-a", v.account, "-f", v.folder, v.id, "seen"];
// One megabyte is far more than a 64 KB answer, so a long message is cut by the
// slice below instead of overflowing the buffer and failing the read.
const BODY_MAX_OUTPUT = 1024 * 1024;

/** The text cut to `max`, without splitting a surrogate pair at the edge. */
function clipText(text, max) {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

function bodyDir(root) {
  const parent = join(root, "tmp");
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  if (!lstatSync(parent).isDirectory()) throw new Error("the temp folder is not a plain directory");
  chmodSync(parent, 0o700);
  return mkdtempSync(join(parent, "mailbody-"));
}

function exportedHtml(dir) {
  let fd;
  try {
    fd = openSync(join(dir, "index.html"), constants.O_RDONLY | constants.O_NOFOLLOW);
    if (!fstatSync(fd).isFile()) return {};
    const parts = [];
    let total = 0;
    for (;;) {
      const chunk = Buffer.alloc(64 * 1024);
      const read = readSync(fd, chunk, 0, chunk.length, null);
      if (read <= 0) break;
      total += read;
      if (total > BODY_MAX_HTML) return { tooBig: true };
      parts.push(chunk.subarray(0, read));
    }
    return { html: Buffer.concat(parts).toString("utf8") };
  } catch {
    return {};
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const seenFlag = (flags) => Array.isArray(flags) && flags.some((f) => String(f).toLowerCase() === "seen");

async function mailState(ctx, account, folder, id, timeout = ACTION_TIMEOUT_MS) {
  const page = await envelopesIn(ctx, account, folder, [], timeout);
  if (!page) return null;
  const row = page.find((e) => e.id === id);
  if (!row || !Array.isArray(row.flags) || typeof row.has_attachment !== "boolean") return null;
  return { unseen: !seenFlag(row.flags), attachment: row.has_attachment };
}

async function clearSeen(ctx, v) {
  for (let attempt = 0; attempt < 2; attempt++) if ((await mailRun(ctx, FLAG_REMOVE_SEEN(v), ACTION_MAX_OUTPUT, CLEAR_SEEN_TIMEOUT_MS)).ok) return true;
  return false;
}

async function readMessageBody(v, ctx) {
  const deadline = ctx.now() + BODY_BUDGET_MS;
  const left = () => Math.max(1, deadline - ctx.now());
  const outOfTime = () => ctx.now() >= deadline;
  const late = { detail: "no time left to export the html" };
  const r = await mailRun(ctx, ARGV["mail.body"](v), BODY_MAX_OUTPUT, left());
  if (!r.ok) return r;
  const printed = String(r.out ?? "");
  const body = printed.replace(/\s+$/, "");
  const cut = body.length > BODY_MAX_TEXT;
  const answer = {
    ok: true,
    body: cut ? clipText(body, BODY_MAX_TEXT) : body,
    ...(cut ? { truncated: true } : {}),
  };
  if (v.messageId) {
    const wrong = changedMessage(outOfTime() ? null : await movedHint(ctx, v.account, v.id, v.folder, left()), v.messageId);
    if (wrong) return wrong;
  }
  if (v.html === false) return { ...answer, detail: "the card asked for text only" };
  if (outOfTime()) return { ...answer, ...late };
  if (!ctx.root) return answer;
  if (outOfTime()) return { ...answer, ...late };
  const state = await mailState(ctx, v.account, v.folder, v.id, left());
  if (!state) return answer;
  if (state.attachment) return { ...answer, detail: "the message has an attachment" };
  if (outOfTime()) return { ...answer, ...late };
  let dir;
  try {
    dir = bodyDir(ctx.root);
  } catch {
    return answer;
  }
  let res = answer;
  try {
    const exported = await mailRun(ctx, ["message", "export", "-a", v.account, "-f", v.folder, "-d", dir, v.id], BODY_MAX_OUTPUT, left());
    if (!exported.ok) res = { ...answer, detail: `the message export ${exported.kind ?? "failed"}` };
    else {
      const got = exportedHtml(dir);
      if (got.tooBig) res = { ...answer, htmlTruncated: true };
      else if (got.html?.trim()) res = { ...answer, bodyHtml: got.html };
    }
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
    const restored = state.unseen ? await clearSeen(ctx, v) : true;
    if (!restored) res = { status: 502, error: MAY_SHOW_READ, kind: "seen", detail: "could not clear the seen flag", body: answer.body, ...(answer.truncated ? { truncated: true } : {}) };
  }
  return res;
}

// Which folder a move goes to. himalaya's folder names differ per account: a
// Gmail one has no Archive or Trash, it has "[Gmail]/All Mail" and
// "[Gmail]/Trash". The daemon asks each account once (`folder list -o json`)
// and keeps the answer for ten minutes, so a move costs one extra process per
// account per ten minutes, not one per tap.
const FOLDERS = new Map();

export const resetFolderCache = () => FOLDERS.clear();

/** The folder an override names for this account, or "" when it names none. */
function overriddenFolder(op, account) {
  const raw = process.env[FOLDER_ENV[op]];
  if (!raw) return "";
  let map;
  try {
    map = JSON.parse(raw);
  } catch {
    return "";
  }
  if (!map || typeof map !== "object" || Array.isArray(map)) return "";
  const folder = map[account];
  return typeof folder === "string" && FOLDER_RE.test(folder) ? folder : "";
}

/** The account's folder names, cached, or null when himalaya could not list them. */
async function folderNames(ctx, account, now = Date.now()) {
  const held = FOLDERS.get(account);
  if (held && now - held.at < FOLDER_TTL_MS) return held.names;
  const r = await mailRun(ctx, ["folder", "list", "-a", account, "-o", "json"], FOLDER_MAX_OUTPUT);
  if (!r.ok) return null;
  // No output is no answer: an account whose list could not be read is asked
  // again next time rather than cached as having no folders.
  const raw = r.out.trim();
  if (!raw) return null;
  let list;
  try {
    list = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(list)) return null;
  const names = new Set();
  for (const entry of list) {
    const name = typeof entry === "string" ? entry : typeof entry?.name === "string" ? entry.name : "";
    if (name) names.add(name);
  }
  FOLDERS.set(account, { names, at: now });
  return names;
}

/** The folder this move really goes to: the override, else the first of the candidates the account has. */
async function targetFolder(op, account, ctx) {
  const pinned = overriddenFolder(op, account);
  if (pinned) return pinned;
  const candidates = MOVED_TO[op];
  const names = await folderNames(ctx, account);
  if (names) for (const name of candidates) if (names.has(name)) return name;
  return candidates[0];
}

const headersArgv = (argv) => ["message", "read", "--preview", "-H", "Message-ID", "-H", "Subject", "-H", "From", ...argv];

function headerValue(text, name) {
  const re = new RegExp(`^${name}:[ \\t]*(.*)$`, "im");
  return String(text.split(/\r?\n\r?\n/)[0] ?? "").match(re)?.[1]?.trim() ?? "";
}

const bareId = (value) => value.replace(/^</, "").replace(/>$/, "").trim();
const addrOf = (value) => (value.match(/<([^>]+)>/)?.[1] ?? value).trim().toLowerCase();

async function movedHint(ctx, account, id, folder = "", timeout = ACTION_TIMEOUT_MS) {
  const r = await mailRun(ctx, headersArgv(["-a", account, ...(folder ? ["-f", folder] : []), id]), HEADERS_MAX_OUTPUT, timeout);
  if (!r.ok) return r.kind === "gone" ? r : null;
  const messageId = bareId(headerValue(r.out, "Message-ID"));
  if (!/^[^\s<>]{3,254}$/.test(messageId)) return null;
  return { messageId, subject: headerValue(r.out, "Subject").slice(0, SUBJECT_MAX), sender: addrOf(headerValue(r.out, "From")) };
}

// A card may name the Message-ID it was drawn from. A move or a read acts on the
// uid alone, and a uid means a different message in another folder, so a card
// that names its own is answered 409 rather than acting on whatever is there
// now. A hint that cannot be read is refused too: there is nothing to compare.
const changedMessage = (hint, messageId) => {
  if (hint?.kind === "gone") return hint;
  if (!messageId) return null;
  if (!hint) return { status: 409, error: "the message could not be read; check it before acting", kind: "unreadable" };
  if (hint.messageId !== messageId) return { status: 409, error: "the message changed; check it before acting", kind: "changed" };
  return null;
};

async function moveWithUndo(op, v, ctx) {
  const hint = await movedHint(ctx, v.account, v.id);
  const wrong = changedMessage(hint, v.messageId);
  if (wrong) return wrong;
  const to = await targetFolder(op, v.account, ctx);
  const moved = await mailRun(ctx, MOVE_ARGV(v, to));
  if (!moved.ok) return moved;
  if (!hint || !ctx.session) return { ok: true };
  const token = rememberUndo({ session: ctx.session, account: v.account, ...hint, from: SOURCE_FOLDER, to });
  return { ok: true, undo: token };
}

async function envelopesIn(ctx, account, folder, query = [], timeout = ACTION_TIMEOUT_MS) {
  const argv = ["envelope", "list", "-a", account, "-f", folder, "--page-size", String(SCAN_PAGE), "--output", "json", ...query];
  const r = await mailRun(ctx, argv, HEADERS_MAX_OUTPUT, timeout);
  if (!r.ok) return null;
  try {
    const list = JSON.parse(r.out.trim() || "[]");
    return Array.isArray(list) ? list.filter((e) => e && typeof e.id === "string" && ID_RE.test(e.id)) : null;
  } catch {
    return null;
  }
}

async function messageIdIn(ctx, account, folder, id) {
  const r = await mailRun(ctx, headersArgv(["-a", account, "-f", folder, id]), HEADERS_MAX_OUTPUT);
  return r.ok ? bareId(headerValue(r.out, "Message-ID")) : "";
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
  const older = await envelopesIn(ctx, record.account, record.to, ["from", record.sender]);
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
  // Moving out of a Gmail All Mail folder can trash the message (Gmail expunges
  // what leaves the store), so an archive undo copies it back to INBOX instead:
  // that adds the inbox label and leaves All Mail alone.
  const argv = isAllMail(record.to)
    ? ["message", "copy", "-a", record.account, "-f", record.to, record.from, envelope.id]
    : ["message", "move", "-a", record.account, "-f", record.to, record.from, envelope.id];
  const moved = await mailRun(ctx, argv);
  if (!moved.ok) {
    UNDO.set(token, record);
    return moved;
  }
  return { ok: true };
}

/** A Gmail "All Mail" folder, the one an archive leaves the message in. */
const isAllMail = (folder) => /\/All Mail$/i.test(String(folder ?? ""));
