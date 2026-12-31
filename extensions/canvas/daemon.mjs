#!/usr/bin/env node
// Session canvas daemon. One process per machine, shared by every pi session.
//
//   node daemon.mjs --port 8790 --root ~/.pi/canvas --version <hash>
//
// It only reads, apart from four POSTs: /s/<id>/clip (put a file on the
// clipboard), /s/<id>/action (one allowlisted zero-LLM action, see actions.mjs),
// /follow and /s/<id>/focus (tmux follow mode). Writers (canvas.ts
// in each pi process) put files in
// <root>/<session-id>/ and this process watches the tree, serves a page per
// session and pushes "changed" over server-sent events.
//
// Loopback only. Requests must arrive on 127.0.0.1 with a loopback Host header,
// which stops DNS rebinding: a web page cannot read the canvas through a
// hostname that resolves to 127.0.0.1.
//
// No key: anything that can reach 127.0.0.1 can read sessions, the same trust
// as anyone logged into this machine. No CORS headers anywhere, and every POST
// needs the page's own header and Origin (fromPage). See "Access" in the README.

import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { chmodSync, closeSync, constants, copyFileSync, createReadStream, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, rmSync, statSync, watch, writeFileSync, renameSync } from "node:fs";
import { createServer } from "node:http";
import { pipeline } from "node:stream";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { systemTheme, themeDefault } from "./theme.mjs";
import { argvFor, run as runDirectAction, noteFor, MAY_HAVE_SENT, ACTION_TIMEOUT_MS } from "./actions.mjs";
import { IMG_HEADERS, createImageProxy, readImageSecret, signBodyHtml } from "./image-proxy.mjs";
import { BODY_HTML_MAX } from "./nav.mjs";
import { announcementsEnabled } from "../provider-usage/codex-reset.ts";
import { scheduledResetNote } from "../../lib/scheduled-reset.ts";
import { prepareGit, safeGitEnv } from "../../lib/safe-git.ts";
import { cardsCall, cardsUnsupported } from "../../lib/botsun-cards.ts";

import { MEETING_STATE_DIR, MeetingFeed, notesDirPath, notesFilePath } from "./meeting-feed.mjs";
const HERE = dirname(fileURLToPath(import.meta.url));

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

export const PORT = Number(arg("port", process.env.PI_CANVAS_PORT || "8790"));
export const ROOT = resolve(arg("root", process.env.PI_CANVAS_ROOT || join(homedir(), ".pi", "canvas")));
// Where Omarchy keeps the applied theme (theme/colors.toml + theme.name).
export const OMARCHY = resolve(arg("omarchy", process.env.PI_CANVAS_OMARCHY || join(homedir(), ".local", "state", "omarchy", "current")));
// The theme a browser starts on before anything is picked: "system" follows Omarchy.
export const THEME_DEFAULT = themeDefault(arg("theme", process.env.PI_CANVAS_THEME));
/** agent-link's registry (shared with Claude Code): one <pid>.json per live agent. */
export const PEERS = resolve(arg("peers", process.env.PI_CANVAS_PEERS || join(homedir(), ".claude", "sessions")));
/** provider-usage.ts's shared cache: one entry per usage driver, for the info panel. */
export const USAGE_CACHE = resolve(arg("usage", process.env.PI_CANVAS_USAGE || join(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"), "usage-cache.json")));
const VERSION = arg("version", "dev");
// meeting-capture's state folder (MEETING_CAPTURE_STATE_DIR): the Meeting card and /meeting.
// The /meeting copilot's notes ride along: PI_MEETING_NOTES_FILE or <root>/.meeting-notes.json,
// and its archive of finished meetings' notes (PI_MEETING_NOTES_DIR or <root>/meetings).
// --meeting-data (else MEETING_CAPTURE_DATA_DIR) is where the transcripts live, for /meetings.
export const meeting = new MeetingFeed(resolve(arg("meeting", MEETING_STATE_DIR)), { notesFile: notesFilePath(ROOT), notesDir: notesDirPath(ROOT), dataDir: arg("meeting-data", "") });
const RETAIN_DAYS = Number(process.env.PI_CANVAS_RETAIN_DAYS || 30);

// Browser libraries, fetched once from jsdelivr and checked against these
// hashes, then cached under <root>/.vendor. Mermaid alone is 5.5 MB, too heavy
// to commit to a dotfiles repo; the pins keep the download reproducible.
export const VENDOR = {
  "marked.js": { url: "https://cdn.jsdelivr.net/npm/marked@18.1.0/lib/marked.umd.js", sha256: "f424dcb508fdf93e0137a970cfce8f3207ea2e3f37eca5f7556a52875683632a" },
  "purify.js": { url: "https://cdn.jsdelivr.net/npm/dompurify@3.4.16/dist/purify.min.js", sha256: "2c90a9b46d6463f26038a29b686e82bc91de01fdac9d5229e7cfe3b360134ea2" },
  "highlight.js": { url: "https://cdn.jsdelivr.net/npm/@highlightjs/cdn-assets@11.12.0/highlight.min.js", sha256: "8ab71eb09c51f501e5e25157d9cff100e46cc29bcbfc744d0b746d451fca7f53" },
  "mermaid.js": { url: "https://cdn.jsdelivr.net/npm/mermaid@12.1.0/dist/mermaid.min.js", sha256: "6484afc32872a3aa16cac9a76ba1816a1ed4cc870a6593cc2e17757750f518b2" },
};

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const FILE_NAME = /^[a-z0-9][a-z0-9-]{0,63}\.(md|mmd|html|png|jpe?g|gif|webp|svg|patch|txt|chart|term|stats|table|compare|steps|pipe|kanban|jsonv|timeline|jobs|code|tree|options|widget|tracker|pdf|mp4|m4v|webm|mov)$/;

const TYPES = {
  ".md": "text/markdown; charset=utf-8",
  ".mmd": "text/plain; charset=utf-8",
  ".patch": "text/plain; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".chart": "application/json; charset=utf-8",
  ".term": "application/json; charset=utf-8",
  ".stats": "application/json; charset=utf-8",
  ".table": "application/json; charset=utf-8",
  ".compare": "application/json; charset=utf-8",
  ".steps": "application/json; charset=utf-8",
  ".pipe": "application/json; charset=utf-8",
  ".kanban": "application/json; charset=utf-8",
  ".jobs": "application/json; charset=utf-8",
  ".jsonv": "application/json; charset=utf-8",
  ".timeline": "application/json; charset=utf-8",
  ".code": "application/json; charset=utf-8",
  ".tree": "application/json; charset=utf-8",
  ".options": "application/json; charset=utf-8",
  ".widget": "application/json; charset=utf-8",
  ".tracker": "application/json; charset=utf-8",
  ".pdf": "application/pdf",
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".html": "text/html; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
};

// html and html-plan sections run in an opaque-origin frame (no
// allow-same-origin), so they can't reach the page or the daemon's routes;
// html-plan keeps its answers through PLAN_JS below instead of real
// localStorage. The boundary is also this CSP: no fetch/XHR/WebSocket
// anywhere, and scripts only inline, from here, or from the two CDNs the
// /artifact pipeline allows. Fonts and styles may load over https.
export const SECTION_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net https://cdn.tailwindcss.com",
  "style-src 'self' 'unsafe-inline' https:",
  "font-src 'self' data: https:",
  "img-src 'self' data: blob:",
  // audio and video a section carries inline (a voice sample as a data: URI) or makes itself.
  "media-src 'self' data: blob:",
  "connect-src 'none'",
  "form-action 'none'",
  "frame-ancestors 'self'",
].join("; ");

// Anything that can run script (html, svg, xml) also gets CSP sandbox, which
// makes the document opaque-origin however it is opened: in the page's frame,
// or in a popup a section opened with allow-popups-to-escape-sandbox. Without
// it, such a popup could load a section file on the daemon's origin, script a
// canvas page it opens, and POST /send into pi. Not for images, PDFs or video:
// a browser's PDF viewer won't run in a sandboxed document, and they can't
// script anything when opened.
export const SANDBOXED_SECTION_CSP = `${SECTION_CSP}; sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads`;
export const scriptableType = (type) => /^(text\/html|image\/svg\+xml|application\/xhtml\+xml|text\/xml|application\/xml)\b/.test(type);

const PAGE_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "connect-src 'self'",
  "frame-src 'self'",
  "frame-ancestors 'none'",
  "form-action 'none'",
].join("; ");

// ── reading the tree ─────────────────────────────────────────────────────────

function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return fallback;
  }
}

// A reserved box bigger than this (or more than 50:1 on either side) is a bad
// header, not a picture: `height: auto` would hold a two-billion-pixel column.
const SIZE_MAX = 65535;
const SIZE_RATIO = 50;

/**
 * The EXIF orientation (1–8) in an APP1 segment, or 0 when the segment isn't
 * EXIF or carries no usable tag 0x0112. Every offset is checked against the
 * segment, so a truncated or hostile one reads nothing.
 */
function exifOrientation(seg) {
  if (seg.length < 14 || seg.toString("latin1", 0, 6) !== "Exif\0\0") return 0;
  const tiff = seg.subarray(6);
  const le = tiff.toString("latin1", 0, 2) === "II";
  if (!le && tiff.toString("latin1", 0, 2) !== "MM") return 0;
  const u16 = (at) => (at >= 0 && at + 2 <= tiff.length ? (le ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at)) : 0);
  const u32 = (at) => (at >= 0 && at + 4 <= tiff.length ? (le ? tiff.readUInt32LE(at) : tiff.readUInt32BE(at)) : 0);
  if (u16(2) !== 42) return 0;
  const ifd = u32(4);
  const count = u16(ifd);
  for (let k = 0; k < count; k++) {
    const at = ifd + 2 + k * 12;
    if (at + 12 > tiff.length) return 0;
    if (u16(at) !== 0x0112) continue;
    // SHORT: the value sits in the first two bytes of the entry's value field.
    const value = u16(at + 8);
    return u16(at + 2) === 3 && value >= 1 && value <= 8 ? value : 0;
  }
  return 0;
}

/**
 * An image's pixel size from the bytes at the front of its file, or null for a
 * format (or a header) this doesn't read. Header reads only: PNG's IHDR, GIF's
 * screen descriptor, JPEG's first SOFn (turned upright by its EXIF orientation)
 * and WebP's VP8/VP8L/VP8X chunk. The page uses it to reserve an image's box
 * before it loads, so the scroll doesn't jump.
 */
export function imageSize(bytes) {
  const b = bytes;
  if (!b || b.length < 10) return null;
  const size = (width, height) => {
    if (!(width > 0 && height > 0) || width > SIZE_MAX || height > SIZE_MAX) return null;
    return Math.max(width, height) / Math.min(width, height) > SIZE_RATIO ? null : { width, height };
  };
  // PNG: 8-byte signature, then the IHDR chunk (length, type, width, height: big endian).
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) {
    if (b.length < 24 || b.toString("latin1", 12, 16) !== "IHDR") return null;
    return size(b.readUInt32BE(16), b.readUInt32BE(20));
  }
  // GIF: "GIF87a" or "GIF89a", then a little-endian logical screen width and height.
  if (b.toString("latin1", 0, 6) === "GIF87a" || b.toString("latin1", 0, 6) === "GIF89a") return size(b.readUInt16LE(6), b.readUInt16LE(8));
  // JPEG: segment markers until the frame header (SOF0…SOF15), minus DHT/JPG/DAC.
  if (b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    let orientation = 0; // the first EXIF segment's, if any
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) return null;
      const marker = b[i + 1];
      if (marker === 0xff) {
        i += 1; // a fill byte before the real marker
        continue;
      }
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
        i += 2; // standalone markers carry no length
        continue;
      }
      const len = b.readUInt16BE(i + 2);
      if (len < 2) return null;
      if (marker === 0xe1 && !orientation) orientation = exifOrientation(b.subarray(i + 4, i + 2 + len));
      // SOF0…SOF15 hold the frame size; C4 (DHT), C8 (JPG) and CC (DAC) are not frame headers.
      // len 8 is the shortest that holds the precision, both sides and the component count.
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        if (len < 8) return null;
        const width = b.readUInt16BE(i + 7);
        const height = b.readUInt16BE(i + 5);
        // 5…8 are the orientations that stand the picture on its side.
        return orientation >= 5 && orientation <= 8 ? size(height, width) : size(width, height);
      }
      i += 2 + len;
    }
    return null;
  }
  // WebP: RIFF container, then the first chunk: lossy VP8, lossless VP8L or extended VP8X.
  if (b.length >= 30 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") {
    const chunk = b.toString("latin1", 12, 16);
    if (chunk === "VP8 ") {
      // A 3-byte frame tag, then the 3-byte start code, then 14-bit width and height.
      if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null;
      return size(b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff);
    }
    if (chunk === "VP8L") {
      if (b[20] !== 0x2f || b.length < 25) return null;
      const bits = b.readUInt32LE(21);
      return size((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1);
    }
    if (chunk === "VP8X") {
      if (b.length < 30) return null;
      return size(b.readUIntLE(24, 3) + 1, b.readUIntLE(27, 3) + 1);
    }
  }
  return null;
}

const IMAGE_HEAD = 1 << 17; // 128 KB: enough for a JPEG's EXIF and its SOF
const sizeCache = new Map(); // "<path>\0<size>\0<mtime>" → { width, height } | null

/** imageSize() for a file on disk, reading only its head; cached by size and mtime. Null when unreadable or unknown. */
export function imageSizeOf(path) {
  let st;
  try {
    st = statSync(path, { throwIfNoEntry: false });
  } catch {
    return null;
  }
  if (!st?.isFile()) return null;
  const key = `${path}\0${st.size}\0${st.mtimeMs}`;
  if (sizeCache.has(key)) return sizeCache.get(key);
  let fd;
  let out = null;
  try {
    fd = openSync(path, "r");
    const buf = Buffer.alloc(Math.min(IMAGE_HEAD, Math.max(st.size, 24)));
    const n = readSync(fd, buf, 0, buf.length, 0);
    out = imageSize(buf.subarray(0, n));
  } catch {
    out = null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  if (sizeCache.size > 500) sizeCache.clear();
  sizeCache.set(key, out);
  return out;
}

/**
 * Sections with the pixel size of what they show, given (the page's `size` on
 * an image section, `files` on a compare): so an image's box can be reserved
 * before it loads. Files the reader doesn't know are left as they were.
 */
export function sectionSizes(dir, sections) {
  if (!Array.isArray(sections)) return sections;
  return sections.map((s) => {
    if (s?.kind === "image" && typeof s.file === "string" && FILE_NAME.test(s.file)) {
      const size = imageSizeOf(join(dir, s.file));
      return size ? { ...s, size } : s;
    }
    if (s?.kind === "compare" && typeof s.file === "string" && FILE_NAME.test(s.file)) {
      const spec = readJson(join(dir, s.file), null);
      const files = {};
      for (const side of ["before", "after"]) {
        const file = typeof spec?.[side] === "string" && FILE_NAME.test(spec[side]) ? spec[side] : "";
        const size = file ? imageSizeOf(join(dir, file)) : null;
        if (size) files[side] = { file, ...size };
      }
      return Object.keys(files).length ? { ...s, files } : s;
    }
    return s;
  });
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

/**
 * When a session folder last changed in a way its page shows: the newest
 * file, with a hidden section's body (auto-jobs, rewritten every 2 s while a
 * job runs), staging *.tmp files and sections.json itself left out. For
 * sections.json, the newest `at` of its visible entries counts instead, so a
 * hidden entry's fresh `at` doesn't move the session's "ago" or its place on
 * the index. The folder's own mtime (which every atomic rename moves) is only
 * the fallback for a folder with nothing else in it: 0 would read as "idle
 * since 1970" and get it pruned on sight.
 */
export function newestMtime(dir, env = process.env) {
  let newest = 0;
  try {
    for (const name of readdirSync(dir)) {
      if (name.endsWith(".tmp") || hiddenChange(name, env)) continue;
      try {
        if (name === "sections.json") {
          for (const s of pageSections(readJson(join(dir, name), []), env)) {
            const at = typeof s?.at === "string" ? Date.parse(s.at) : NaN;
            if (Number.isFinite(at)) newest = Math.max(newest, at);
          }
          continue;
        }
        newest = Math.max(newest, statSync(join(dir, name)).mtimeMs);
      } catch {}
    }
    if (!newest) newest = statSync(dir).mtimeMs;
  } catch {}
  return newest;
}

const ACTIVITY_STATES = new Set(["working", "blocked", "done", "error", "idle"]);
export const WATCH_FILE = ".watch.json";

// Sections written for other readers but not drawn on the page. auto-jobs
// (the Background jobs card) stays in sections.json with its file, exactly as
// canvas.ts writes it, because Botsun reads it as its jobs and scheduled-tasks
// feed (lib/botsun/session_canvas.rb); Botsun's info sheet shows them now, so
// the page leaves the section out: no card, no Contents entry, no count, no
// "new" dot, no reload while its body ticks. PI_CANVAS_SHOW_JOBS=1 draws it again.
export function hiddenSections(env = process.env) {
  return env.PI_CANVAS_SHOW_JOBS === "1" ? new Set() : new Set(["auto-jobs"]);
}

/** sections.json as the page gets it: hiddenSections() left out. */
export function pageSections(list, env = process.env) {
  if (!Array.isArray(list)) return [];
  const hidden = hiddenSections(env);
  return hidden.size ? list.filter((s) => !hidden.has(s?.id)) : list;
}

/** A change under a session folder that is only a hidden section's body (auto-jobs.jobs rewritten every 2 s). */
export function hiddenChange(relPath, env = process.env) {
  const name = String(relPath).split(/[\\/]/).pop() || "";
  for (const id of hiddenSections(env)) if (name.startsWith(`${id}.`)) return true;
  return false;
}

/**
 * sections.json as the page sees it, as one string: hidden entries (and their
 * `at`, fresh on every auto-jobs tick) left out. Equal strings mean a rewrite
 * the page would not notice.
 */
export function visibleSections(root, id, env = process.env) {
  return JSON.stringify(pageSections(readJson(join(root, id, "sections.json"), []), env));
}

/**
 * Whether a sections.json rewrite changed what the page shows, against the
 * last one seen for this session (`seen`: id → visibleSections). The first
 * look at a session counts as a change.
 */
export function sectionsChanged(root, id, seen, env = process.env) {
  const now = visibleSections(root, id, env);
  if (seen.get(id) === now) return false;
  seen.set(id, now);
  return true;
}

export function sessionState(root, id) {
  const dir = join(root, id);
  const meta = readJson(join(dir, "meta.json"), { id });
  const status = readJson(join(dir, "status.json"), null);
  const sections = readJson(join(dir, "sections.json"), []);
  const live = !meta.ended && pidAlive(meta.pid);
  // pi's program state (working, blocked, done, error, idle), written by
  // canvas.ts. Only meaningful while the pi process is alive; anything
  // unknown, including the older "waiting", reads as done.
  const act = readJson(join(dir, "activity.json"), null);
  const activity = !live ? "ended" : ACTIVITY_STATES.has(act?.state) ? act.state : "done";
  const activityMessage = live && typeof act?.message === "string" ? act.message.slice(0, 200) : "";
  // When the state last changed: the banner compares it with when you last saw the page.
  const activityAt = live && typeof act?.at === "string" ? act.at : undefined;
  // The current or last turn, so the page can mark what it touched.
  const t = readJson(join(dir, "turn.json"), null);
  const turn = typeof t?.started === "string" ? { started: t.started, ...(typeof t.ended === "string" ? { ended: t.ended } : {}) } : undefined;
  let waiting = false;
  try {
    waiting = readdirSync(join(dir, "inbox")).some((name) => name.endsWith(".json"));
  } catch {}
  return { meta: { ...pageMeta(meta), id }, live, tmux: live && Boolean(tmuxOf(meta)), activity, activityMessage, activityAt, turn, status, reply: readReply(dir), waiting, acks: readAcks(dir), sections: sectionSizes(dir, pageSections(sections)), ...(hiddenSections().has("auto-jobs") ? {} : { showJobs: true }), watch: readWatch(root), updated: newestMtime(dir) };
}

/** The socket first, the chat's files after it: a reply that waited never carries older files than one that didn't. */
async function sessionWithRecord(res, id) {
  const { reply } = await cardsCall({ do: "state", session: id }, { timeoutMs: 300 });
  seenSections.set(id, visibleSections(ROOT, id));
  const base = { ...sessionState(ROOT, id), meeting: meeting.summary() };
  const record = reply && typeof reply.error !== "string" ? withoutUnsent(reply, readPicks(ROOT, id)) : null;
  return json(res, record ? { ...base, record } : base);
}

/** The record without answers whose message never went (a `.kept` file): to the page those questions are open. */
function withoutUnsent(record, picks) {
  const cards = Array.isArray(record.cards) ? record.cards : [];
  const unsent = new Map();
  for (const p of picks) {
    const row = p.state === "kept" && cards.find((c) => c?.id === p.section && c.answered);
    if (row && !(row.version > Date.parse(p.at))) unsent.set(row, p);
  }
  if (!unsent.size) return record;
  return {
    ...record,
    cards: cards.map((c) => (unsent.has(c) ? { ...c, answered: undefined } : c)),
    questions: [...(Array.isArray(record.questions) ? record.questions : []), ...[...unsent].map(([row, p]) => ({ section: p.section, ask: p.ask, version: row.version, question: row.title }))],
  };
}

/**
 * A reply as one line of plain text for the session list: fenced code,
 * images and table rules dropped, links as their text, markdown marks off,
 * whitespace collapsed, at most `max` characters.
 */
export function replyPreview(md, max = 240) {
  const t = String(md ?? "")
    .slice(0, 4000)
    .replace(/^\s*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^\s*\1[^\n]*$|(?![\s\S]))/gm, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^\s*\|?\s*:?-{2,}.*$/gm, "")
    .replace(/^\s{0,3}(#{1,6}\s+|>\s?|[-*+]\s+(\[[ xX]\]\s+)?|\d+[.)]\s+)/gm, "")
    .replace(/\|/g, " ")
    .replace(/(\*\*|__|~~|`)/g, "")
    .replace(/(^|\W)[*_](?=\S)(.+?)(?<=\S)[*_](?=\W|$)/g, "$1$2")
    .replace(/([^\s.!?:…])[ \t]*\n\s*(?=\S)/g, "$1 · ")
    .replace(/\s+/g, " ")
    .trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

/** The Status card's "Last response" (reply.json, written by canvas.ts): { prompt, text, at }, or null. */
export function readReply(dir) {
  const r = readJson(join(dir, "reply.json"), null);
  if (typeof r?.text !== "string" || !r.text.trim()) return null;
  return { prompt: typeof r.prompt === "string" ? r.prompt.slice(0, 2_000) : "", text: r.text.slice(0, 100_000), at: typeof r.at === "string" ? r.at : undefined, next: Array.isArray(r.next) ? r.next.filter((s) => typeof s === "string" && s.trim()).slice(0, 6).map((s) => s.slice(0, 1000)) : [] };
}

/**
 * The watcher's snapshot for the Watching card, on every session's page:
 * <root>/.watch.json, written by the canvas.ts of the session running /watch.
 * Null when there is none or its pi is gone (a crash leaves the file behind).
 */
export function readWatch(root) {
  const w = readJson(join(root, WATCH_FILE), null);
  if (!w || typeof w !== "object" || !pidAlive(w.pid)) return null;
  const { pid: _p, ...rest } = w;
  return rest;
}

// ── tmux: follow mode ────────────────────────────────────────────────────────
// canvas.ts records the pane pi runs in (meta.tmux = { pane, socket }). A
// tmux hook posts /follow with the pane you moved to, and pages in follow
// mode go to that session; a page in follow mode posts /s/<id>/focus and the
// daemon moves tmux to that session's pane. PI_CANVAS_TMUX=0 turns both off.

export const TMUX_ON = process.env.PI_CANVAS_TMUX !== "0";
const TMUX_PANE = /^%\d{1,6}$/;

/** A session's { pane, socket } when both look sane, else null. */
export function tmuxOf(meta) {
  const t = meta?.tmux;
  return t && TMUX_PANE.test(t.pane || "") && typeof t.socket === "string" && t.socket.startsWith("/") ? { pane: t.pane, socket: t.socket } : null;
}

/** The page never needs the socket path. */
function pageMeta(meta) {
  const { tmux: _t, ...rest } = meta || {};
  return rest;
}

/**
 * The live session running in a tmux pane, or null. Pane ids are per tmux
 * server, so the socket has to match when the hook sends one. A pane reused
 * by a later pi keeps only the live one; ties go to the newest start.
 */
export function sessionForPane(root, pane, socket) {
  if (!TMUX_PANE.test(pane || "")) return null;
  let best = null;
  let names = [];
  try {
    names = readdirSync(root).filter((n) => SESSION_ID.test(n) && !n.startsWith("."));
  } catch {}
  for (const id of names) {
    const meta = readJson(join(root, id, "meta.json"), null);
    const t = tmuxOf(meta);
    if (!t || t.pane !== pane || (socket && t.socket !== socket) || meta.ended || !pidAlive(meta.pid)) continue;
    if (!best || String(meta.started || "") > String(best.started || "")) best = { id, started: meta.started };
  }
  return best?.id || null;
}

const TMUX = ["tmux", "/opt/homebrew/bin/tmux", "/usr/local/bin/tmux", "/usr/bin/tmux"];

function runTmux(socket, args, i = 0) {
  return new Promise((ok, fail) =>
    execFile(TMUX[i], ["-S", socket, ...args], { timeout: 5_000 }, (e, out, err) => {
      if (!e) return ok(String(out));
      if (e.code === "ENOENT" && i + 1 < TMUX.length) return runTmux(socket, args, i + 1).then(ok, fail);
      fail(new Error(String(err || e.message).trim()));
    }),
  );
}

/** "<activity>\t<name>" lines: the client used last, or "" when none is attached. */
export function latestClient(listing) {
  let best = { at: -1, name: "" };
  for (const line of String(listing).split("\n")) {
    const [at, name] = line.split("\t");
    if (name && Number(at) > best.at) best = { at: Number(at), name };
  }
  return best.name;
}

/** Move the most recently used tmux client to a pane: its session, window and pane. */
export async function focusPane({ pane, socket }) {
  const client = latestClient(await runTmux(socket, ["list-clients", "-F", "#{client_activity}\t#{client_name}"]));
  if (!client) return { ok: false, reason: "no tmux client attached" };
  const current = (await runTmux(socket, ["display-message", "-p", "-c", client, "#{pane_id}"])).trim();
  if (current === pane) return { ok: true, already: true };
  await runTmux(socket, ["switch-client", "-c", client, "-t", pane, ";", "select-window", "-t", pane, ";", "select-pane", "-t", pane]);
  return { ok: true };
}

export function listSessions(root) {
  let names = [];
  try {
    names = readdirSync(root).filter((n) => SESSION_ID.test(n) && !n.startsWith("."));
  } catch {}
  const out = [];
  for (const id of names) {
    try {
      if (!statSync(join(root, id)).isDirectory()) continue;
    } catch {
      continue;
    }
    const s = sessionState(root, id);
    out.push({
      id,
      name: s.meta.name || "",
      cwd: s.meta.cwd || "",
      live: s.live,
      tmux: s.tmux,
      activity: s.activity,
      activityMessage: s.activityMessage,
      activityAt: s.activityAt,
      started: s.meta.started,
      ended: s.meta.ended,
      updated: s.updated,
      now: s.status?.now || "",
      reply: s.reply ? replyPreview(s.reply.text) : "",
      goal: s.status?.goal || "",
      open: Array.isArray(s.status?.open) ? s.status.open.length : 0,
      next: Array.isArray(s.status?.next) ? s.status.next.length : 0,
      done: Array.isArray(s.status?.done) ? s.status.done.length : 0,
      sections: s.sections.length,
    });
  }
  return out.sort((a, b) => Number(b.live) - Number(a.live) || b.updated - a.updated);
}

/** pi's session storage: <agent dir>/sessions/--<encoded cwd>--/<stamp>_<id>.jsonl. */
export function sessionsDir() {
  const custom = process.env.PI_CODING_AGENT_SESSION_DIR;
  if (custom) return resolve(custom.startsWith("~") ? join(homedir(), custom.slice(1)) : custom);
  const agent = process.env.PI_CODING_AGENT_DIR;
  const base = agent ? resolve(agent.startsWith("~") ? join(homedir(), agent.slice(1)) : agent) : join(homedir(), ".pi", "agent");
  return join(base, "sessions");
}

/**
 * Session transcripts by session id: the newest time of every `<stamp>_<id>.jsonl`
 * under pi's sessions folder. Built once per prune run (the walk is the expensive
 * part); prune.mjs imports it too, so both whole-folder rules read one map.
 */
export function sessionFileTimes(dir = sessionsDir()) {
  const out = new Map();
  const put = (path, name) => {
    const stem = name.replace(/\.jsonl$/, "");
    // A session id could itself hold an underscore, so register every tail.
    const parts = stem.split("_");
    for (let i = 1; i < parts.length; i++) {
      const id = parts.slice(i).join("_");
      if (!SESSION_ID.test(id)) continue;
      let at;
      try {
        const st = statSync(path);
        at = Math.max(st.mtimeMs, st.ctimeMs);
      } catch {
        continue;
      }
      if (!(out.get(id) >= at)) out.set(id, at);
    }
  };
  let dirs = [];
  try {
    dirs = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of dirs) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const sub = join(dir, entry.name);
    let files = [];
    try {
      files = readdirSync(sub, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const f of files) if (f.isFile() && f.name.endsWith(".jsonl")) put(join(sub, f.name), f.name);
  }
  // Older layouts kept transcripts straight in the sessions folder.
  for (const f of dirs) if (f.isFile() && f.name.endsWith(".jsonl")) put(join(dir, f.name), f.name);
  return out;
}

/**
 * Whether a session folder may go: its pi is gone, nothing in it has moved in
 * `days`, and its transcript hasn't either. One rule, used by the 6-hourly
 * prune() below and by prune.mjs's nightly one, so neither can delete what the
 * other keeps (a folder /resume'd back into still says `ended` in its meta).
 */
export function folderDead(root, id, opts = {}) {
  const days = opts.days ?? RETAIN_DAYS;
  const now = opts.now ?? Date.now();
  if (!(days > 0)) return false;
  const at = opts.updated ?? newestMtime(join(root, id));
  if (now - at < days * 86_400_000) return false;
  const fileAt = (opts.sessionFiles ?? sessionFileTimes()).get(id);
  return fileAt === undefined || now - fileAt >= days * 86_400_000;
}

/** Delete session folders idle for `days` whose pi process is gone. */
export function prune(root, days = RETAIN_DAYS, now = Date.now(), opts = {}) {
  const removed = [];
  if (!(days > 0)) return removed;
  const sessionFiles = opts.sessionFiles ?? sessionFileTimes();
  for (const s of listSessions(root)) {
    if (s.live) continue;
    if (!folderDead(root, s.id, { days, now, sessionFiles, updated: s.updated })) continue;
    try {
      rmSync(join(root, s.id), { recursive: true, force: true });
      removed.push(s.id);
    } catch {}
  }
  return removed;
}

// ── vendor cache ─────────────────────────────────────────────────────────────

const vendorPending = new Map();

async function vendorFile(name) {
  const pin = VENDOR[name];
  if (!pin) return undefined;
  const dir = join(ROOT, ".vendor");
  const path = join(dir, name);
  if (existsSync(path)) return path;
  if (!vendorPending.has(name)) {
    vendorPending.set(
      name,
      (async () => {
        const res = await fetch(pin.url, { signal: AbortSignal.timeout(60_000) });
        if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
        const buf = Buffer.from(await res.arrayBuffer());
        const got = createHash("sha256").update(buf).digest("hex");
        if (got !== pin.sha256) throw new Error(`${name}: sha256 mismatch (${got})`);
        mkdirSync(dir, { recursive: true });
        writeFileSync(`${path}.tmp`, buf);
        renameSync(`${path}.tmp`, path);
        return path;
      })().finally(() => vendorPending.delete(name)),
    );
  }
  return vendorPending.get(name);
}

// ── http ─────────────────────────────────────────────────────────────────────

export function allowedHost(host, port = PORT) {
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}

function loopback(addr) {
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

// ── .daemon.json ─────────────────────────────────────────────────────────────

/** <root>/.daemon.json, mode 600: pid (what pi may SIGTERM), port and version. */
export function writeDaemonFile(root, info) {
  const path = join(root, ".daemon.json");
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(info), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

/** A path's parts, percent-decoded; null when one doesn't decode (a bare %, a broken UTF-8 sequence). */
export function decodeParts(pathname) {
  try {
    return pathname.split("/").filter(Boolean).map(decodeURIComponent);
  } catch {
    return null;
  }
}

// Files the page loads from /assets/, read fresh on each request so edits
// show on reload without restarting the daemon.
const JS = "text/javascript; charset=utf-8";
const ASSETS = {
  "/assets/page.mjs": ["page.mjs", JS],
  "/assets/theme.mjs": ["theme.mjs", JS],
  "/assets/nav.mjs": ["nav.mjs", JS],
  "/assets/render.mjs": ["render.mjs", JS],
  "/assets/render.css": ["render.css", "text/css; charset=utf-8"],
  "/assets/theme-boot.js": ["theme-boot.js", JS],
  "/assets/meeting-page.mjs": ["meeting-page.mjs", JS],
  "/assets/meetings-page.mjs": ["meetings-page.mjs", JS],
  "/assets/themes.json": ["themes.json", "application/json; charset=utf-8"],
};

const SHELL = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Canvas</title>
<link rel="icon" href="data:,">
${THEME_DEFAULT ? `<meta name="canvas-theme-default" content="${THEME_DEFAULT}">\n` : ""}<script src="/assets/theme-boot.js"></script>
<link rel="stylesheet" href="/assets/render.css">
<script src="/assets/vendor/marked.js" defer></script>
<script src="/assets/vendor/purify.js" defer></script>
<script src="/assets/page.mjs" type="module"></script>
<body><div id="app"></div></body>
</html>`;

// The live meeting page: its own small module, no vendor scripts.
const MEETING_SHELL = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Meeting</title>
<link rel="icon" href="data:,">
<script src="/assets/theme-boot.js"></script>
<script src="/assets/meeting-page.mjs" type="module"></script>
<body><div id="app"></div></body>
</html>`;

// The meetings browser: the same kind of page, its own module.
const MEETINGS_SHELL = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Meetings</title>
<link rel="icon" href="data:,">
<script src="/assets/theme-boot.js"></script>
<script src="/assets/meetings-page.mjs" type="module"></script>
<body><div id="app"></div></body>
</html>`;

function send(res, code, body, headers = {}) {
  res.writeHead(code, { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...headers });
  res.end(body);
}

const json = (res, value) => send(res, 200, JSON.stringify(value), { "Content-Type": "application/json; charset=utf-8" });

// Video and PDF stream from disk and answer byte ranges: Safari won't play a
// video without them, and a 200 MB file shouldn't be read into memory.
const STREAMED = new Set([".mp4", ".m4v", ".webm", ".mov", ".pdf"]);
export function byteRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header || "").trim());
  if (!m || (!m[1] && !m[2])) return null;
  const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  return start < size && start <= end ? { start, end } : { bad: true };
}
export function streamFile(req, res, { fd, size }, headers) {
  const base = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Accept-Ranges": "bytes", ...headers };
  const r = byteRange(req.headers.range, size);
  if (r?.bad) {
    closeSync(fd);
    res.writeHead(416, { ...base, "Content-Range": `bytes */${size}` });
    return res.end();
  }
  if (r) res.writeHead(206, { ...base, "Content-Range": `bytes ${r.start}-${r.end}/${size}`, "Content-Length": r.end - r.start + 1 });
  else res.writeHead(200, { ...base, "Content-Length": size });
  if (req.method === "HEAD") {
    closeSync(fd);
    return res.end();
  }
  // From the fd already checked, not the path: a swap after the checks gets nothing.
  // pipeline destroys the read stream (and so closes the fd) when the client goes
  // away: a browser aborts a range request often, and a paused stream would hold
  // its descriptor open. The stream is handed back so a test can await its close.
  const stream = createReadStream(null, { fd, autoClose: true, ...(r ? { start: r.start, end: r.end } : {}) });
  pipeline(stream, res, () => {});
  return stream;
}

/**
 * A section file opened for reading: { fd, size }, or null.
 * O_NOFOLLOW refuses a symlink planted in a session folder (it would otherwise
 * serve any file this process can read, ~/.ssh/id_ed25519 included) and
 * O_NONBLOCK keeps a FIFO from holding the daemon; the fstat refuses anything
 * but one plain file with a single link, which a hard link to a secret is not.
 * The path is then lstat'd again and has to be that same file: a link put in its
 * place after the open is another inode, which O_NOFOLLOW never saw.
 * The caller closes the fd.
 */
function openSectionFile(path) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1) throw new Error("not a single-link file");
    const named = lstatSync(path);
    if (named.dev !== st.dev || named.ino !== st.ino) throw new Error("another file by now");
    return { fd, size: st.size };
  } catch {}
  closeSync(fd);
  return null;
}

/**
 * Whether a session id names a real folder inside ROOT rather than a symlink to
 * another one: O_NOFOLLOW only refuses a link as the last part of a path.
 */
function realSessionDir(id, root = ROOT) {
  const dir = join(root, id);
  try {
    return lstatSync(dir).isDirectory() && realpathSync(dir) === join(realpathSync(root), id);
  } catch {
    return false;
  }
}

/**
 * A session folder judged again after a file in it was opened: a folder partway
 * down the path (or this one) swapped for a link since realSessionDir ran is past
 * what O_NOFOLLOW guards, and openSectionFile's inode check only sees the last
 * part. A swap back and forth in that window is what neither check can see (Node
 * has no `openat`), which the CHANGELOG notes. Returns the open file, or null.
 */
function checkedSectionFile(id, path) {
  if (!realSessionDir(id)) return null;
  const file = openSectionFile(path);
  if (!file) return null;
  if (!realSessionDir(id)) {
    closeSync(file.fd);
    return null;
  }
  return file;
}

/**
 * sections.json as the folder really holds it, or []: a kind hint for an html
 * section, so it is read the same way as the file itself (see openSectionFile).
 */
function readSessionSections(id) {
  const file = checkedSectionFile(id, join(ROOT, id, "sections.json"));
  if (!file) return [];
  try {
    const list = JSON.parse(readFileSync(file.fd, "utf8"));
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  } finally {
    closeSync(file.fd);
  }
}

/** SSE subscribers: key is a session id, or "*" for the index. */
const clients = new Map();

function subscribe(key, req, res) {
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
  res.write(`retry: 2000\nevent: hello\ndata: ${JSON.stringify({ version: VERSION })}\n\n`);
  if (!clients.has(key)) clients.set(key, new Set());
  clients.get(key).add(res);
  req.on("close", () => clients.get(key)?.delete(res));
}

function publish(key, data) {
  for (const res of clients.get(key) || []) res.write(`event: changed\ndata: ${JSON.stringify(data)}\n\n`);
}

/** A named event to every open stream. */
function broadcast(event, data) {
  for (const set of clients.values()) for (const res of set) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

// ── html sections: the design kit and the frame script ─────────────────────────
// The frame is cross-origin to the page, so the page can't measure it: this
// script posts the content's height instead. It also stands in an in-memory
// localStorage, which an opaque origin doesn't have, so pages that use it
// still run (state lasts until reload).
const FRAME_JS = `(function(){
function mem(){var m=new Map();return{getItem:function(k){k=String(k);return m.has(k)?m.get(k):null},setItem:function(k,v){m.set(String(k),String(v))},removeItem:function(k){m.delete(String(k))},clear:function(){m.clear()},key:function(i){var a=Array.from(m.keys());return i<a.length?a[i]:null},get length(){return m.size}}}
try{window.localStorage}catch(e){try{Object.defineProperty(window,"localStorage",{value:mem(),configurable:true});Object.defineProperty(window,"sessionStorage",{value:mem(),configurable:true})}catch(e2){}}
if(window.parent===window)return;
window.addEventListener("message",function(e){if(e.source!==window.parent||!e.data||!("canvasTheme" in e.data))return;var t=e.data.canvasTheme,s=document.documentElement.style,ks=["--bg","--card","--ink","--dim","--line","--soft","--code","--accent","--ok","--warn","--bad","--c1","--c2","--c3","--c4","--c5","--c6","--c7","--c8"];for(var i=0;i<ks.length;i++){if(t&&t.vars&&t.vars[ks[i]])s.setProperty(ks[i],t.vars[ks[i]]);else s.removeProperty(ks[i])}s.colorScheme=t&&t.mode?t.mode:""});
var last=-1;
function post(){var b=document.body;if(!b)return;var cs=getComputedStyle(b),bottom=0;for(var i=0;i<b.children.length;i++){var k=b.children[i],r=k.getBoundingClientRect();bottom=Math.max(bottom,r.bottom+(parseFloat(getComputedStyle(k).marginBottom)||0))}
bottom+=(parseFloat(cs.paddingBottom)||0)+(parseFloat(cs.marginBottom)||0)+window.scrollY;var h=Math.ceil(bottom);if(h!==last){last=h;window.parent.postMessage({canvasFrame:{height:h}},"*")}}
function start(){post();try{new ResizeObserver(post).observe(document.body)}catch(e){}window.addEventListener("load",post)}
if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",start);else start();
})();`;

// ── html-plan: answers kept without the page's origin ──────────────────────────
// A plan's runtime keeps answers in localStorage, but its frame is opaque-origin
// (see SANDBOXED_SECTION_CSP), which has none. This stands in a Storage that
// starts from what the page saved for this section (handed over in the frame's
// name, read once and cleared) and posts every change back to the page, which
// keeps it in its own localStorage under that section's key. Proxy-backed, so
// localStorage.x = "1" and localStorage["x"] work as well as setItem.
export const PLAN_JS = `(function(){
var P="canvas-store:",init={};
try{if(String(window.name).indexOf(P)===0){init=JSON.parse(window.name.slice(P.length))||{};window.name=""}}catch(e){}
function store(persist){var m=new Map();for(var k in init)if(persist&&typeof init[k]==="string")m.set(k,init[k]);var t;
function save(){if(!persist||window.parent===window)return;clearTimeout(t);t=setTimeout(function(){var o={};m.forEach(function(v,k){o[k]=v});window.parent.postMessage({canvasPlanStore:o},"*")},150)}
var api={getItem:function(k){k=String(k);return m.has(k)?m.get(k):null},setItem:function(k,v){m.set(String(k),String(v));save()},removeItem:function(k){m.delete(String(k));save()},clear:function(){m.clear();save()},key:function(i){var a=Array.from(m.keys());return i<a.length?a[i]:null}};
return new Proxy(api,{get:function(o,p){if(p==="length")return m.size;if(typeof p!=="string"||p in o)return o[p];return m.has(p)?m.get(p):undefined},set:function(o,p,v){api.setItem(p,v);return true},deleteProperty:function(o,p){api.removeItem(p);return true},has:function(o,p){return p in o||m.has(String(p))},ownKeys:function(){return Array.from(m.keys())},getOwnPropertyDescriptor:function(o,p){return m.has(String(p))?{value:m.get(String(p)),enumerable:true,configurable:true,writable:true}:undefined}})}
try{Object.defineProperty(window,"localStorage",{value:store(true),configurable:true})}catch(e){}
try{Object.defineProperty(window,"sessionStorage",{value:store(false),configurable:true})}catch(e){}
})();`;

/** An html-plan section with PLAN_JS put in at the top of its head. */
export function withPlanStore(html) {
  return injectHead(html, `<script>${PLAN_JS}</script>\n`);
}

/** An html section with the kit's styles and the frame script put in at the top of its head. */
export function withKit(html, kitCss) {
  const off = /<meta\b[^>]*\bname=["']?canvas-kit["']?[^>]*\bcontent=["']?off\b/i.test(html);
  return injectHead(html, `${off ? "" : `<style id="canvas-kit">\n${kitCss}</style>\n`}<script>${FRAME_JS}</script>\n`);
}

function injectHead(html, tag) {
  for (const re of [/<head\b[^>]*>/i, /<html\b[^>]*>/i, /^\s*<!doctype\b[^>]*>/i]) {
    const m = html.match(re);
    if (m) return html.slice(0, m.index + m[0].length) + tag + html.slice(m.index + m[0].length);
  }
  // A bare fragment: give it a doctype so it renders in standards mode.
  return `<!doctype html>\n${tag}${html}`;
}

// ── clip: put a file itself on the clipboard with clippy ─────────────────────
// The one thing the page can make the daemon do. A file copy keeps its real
// name and path, so it pastes into Slack, Mail or Finder as the file.

/** A name that is safe as the last part of a path: no slashes, no leading dot. */
const safeName = (s) => String(s).replace(/[/\\\0]/g, "_").replace(/^\.+/, "") || "file";

/**
 * What clipping a session file puts on the clipboard: the file the agent
 * changed for a cur- copy (while it still exists), a copy named after it for
 * a diff, else the session file itself. { path } or { copy: [from, name] }, or
 * null when the name is not a file of that session.
 */
export function clipTarget(root, id, name) {
  if (!SESSION_ID.test(id || "") || !FILE_NAME.test(name || "")) return null;
  const dir = join(root, id);
  const file = join(dir, name);
  if (!file.startsWith(root + sep) || !existsSync(file)) return null;
  if (name.startsWith("cur-")) {
    const copies = readJson(join(dir, "auto-copies.json"), {});
    const abs = Object.keys(copies).find((k) => copies[k]?.file === name);
    try {
      if (abs && statSync(abs).isFile()) return { path: abs };
    } catch {}
    return { copy: [file, abs ? safeName(basename(abs)) : name] };
  }
  if (name.startsWith("diff-")) {
    const diffs = readJson(join(dir, "auto-diffs.json"), {});
    const abs = Object.keys(diffs).find((k) => diffs[k]?.patch === name);
    if (abs) return { copy: [file, `${safeName(basename(abs))}.patch`] };
  }
  return { path: file };
}

const CLIPPY = ["clippy", "/opt/homebrew/bin/clippy", "/usr/local/bin/clippy"];

function runClippy(path, i = 0) {
  return new Promise((ok, fail) =>
    execFile(CLIPPY[i], [path], { timeout: 10_000 }, (e, _out, err) => {
      if (!e) return ok();
      if (e.code === "ENOENT" && i + 1 < CLIPPY.length) return runClippy(path, i + 1).then(ok, fail);
      fail(e.code === "ENOENT" ? Object.assign(new Error("clippy is not installed"), { status: 501 }) : new Error(String(err || e.message).trim()));
    }),
  );
}

async function clip(req, res, id) {
  const body = await readBody(req);
  if (!body) return;
  const target = clipTarget(ROOT, id, typeof body.file === "string" ? body.file : "");
  if (!target) return send(res, 404, "not found");
  let path = target.path;
  if (target.copy) {
    // A fresh folder each time: the clipboard keeps pointing at the last one.
    const dir = join(tmpdir(), "pi-canvas-clip", String(Date.now()));
    rmSync(dirname(dir), { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    path = join(dir, target.copy[1]);
    copyFileSync(target.copy[0], path);
  }
  return runClippy(path).then(
    () => json(res, { ok: true, name: basename(path) }),
    (e) => send(res, e.status || 500, e.message),
  );
}

/**
 * A POST the page (or the tmux hook) meant to send: a cross-site form or fetch
 * can't add a custom header without a preflight the daemon never answers, and
 * its Origin wouldn't match. curl sends no Origin.
 */
function fromPage(req, header) {
  const origin = req.headers.origin;
  return req.headers[header] === "1" && (!origin || origin === `http://${req.headers.host}`);
}

/**
 * A small JSON body, or {} when it isn't JSON. Anything over `max` bytes drops
 * the connection and resolves null, on "close" ("end" never comes after a
 * destroy), so the caller stops there instead of waiting forever.
 */
export function readBody(req, max = 1024) {
  return new Promise((ok) => {
    let body = "";
    let over = false;
    req.on("data", (c) => {
      if (over) return;
      body += c;
      if (body.length > max) {
        over = true;
        req.destroy();
      }
    });
    req.on("end", () => {
      if (over) return ok(null);
      try {
        ok(JSON.parse(body) || {});
      } catch {
        ok({});
      }
    });
    req.on("close", () => ok(over ? null : {}));
  });
}

const CARD_MARK_KEYS = new Set(["session", "section", "version", "read", "archived", "fold"]);
const SECTION_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

function cleanCardMarks(id, body) {
  const raw = Array.isArray(body?.marks) ? body.marks : body && typeof body === "object" && typeof body.section === "string" ? [body] : null;
  if (!raw || raw.length < 1 || raw.length > 100) return null;
  const out = [];
  for (const row of raw) {
    if (!row || typeof row !== "object" || Array.isArray(row)) return null;
    if (Object.keys(row).some((k) => !CARD_MARK_KEYS.has(k))) return null;
    if (row.session !== undefined && row.session !== id) return null;
    if (typeof row.section !== "string" || !SECTION_ID.test(row.section)) return null;
    const mark = { session: id, section: row.section };
    if (row.version !== undefined) {
      if (!Number.isInteger(row.version) || row.version <= 0) return null;
      mark.version = row.version;
    }
    if (row.read !== undefined) {
      if (row.read !== true) return null;
      mark.read = true;
    }
    if (row.archived !== undefined) {
      if (typeof row.archived !== "boolean") return null;
      mark.archived = row.archived;
    }
    if (row.fold !== undefined) {
      if (row.fold !== "open" && row.fold !== "shut") return null;
      mark.fold = row.fold;
    }
    if ((mark.read || mark.archived === true) && mark.version === undefined) return null;
    out.push(mark);
  }
  return out;
}

/** POST /s/<id>/card { marks }: pass card marks on to the host socket. */
async function cardMarks(req, res, id) {
  const body = await readBody(req, 64 * 1024);
  if (!body) return;
  const marks = cleanCardMarks(id, body);
  if (!marks) return send(res, 400, "expected 1 to 100 valid card marks");
  const result = await cardsCall({ do: "mark", marks }, { timeoutMs: 1000 });
  if (!result.reply) return send(res, 503, "cards unavailable");
  if (typeof result.reply.error === "string") return send(res, 503, result.reply.error);
  return json(res, result.reply);
}

function parsePick(body) {
  if (body?.pick === undefined) return { present: false };
  const p = body.pick;
  if (!p || typeof p !== "object" || Array.isArray(p)) return { error: "pick must be {section, ask}" };
  const section = typeof p.section === "string" ? p.section : "";
  const ask = typeof p.ask === "string" ? p.ask : "";
  if (!SECTION_ID.test(section) || !/^[0-9a-f]{8,64}$/i.test(ask)) return { error: "pick must be {section, ask}" };
  return { present: true, section, ask };
}

async function sendToPi(req, res, id) {
  const body = await readBody(req, 96 * 1024);
  if (!body) return;
  const pick = parsePick(body);
  if (pick.error) return send(res, 400, pick.error);
  if (!pick.present) {
    const r = queueMessage(ROOT, id, body);
    if (r.error) return send(res, r.status, r.error);
    return json(res, { id: r.id });
  }
  const said = await inTurn(id, pick.section, () => sendPick(ROOT, id, pick, body));
  if (readPicks(ROOT, id).some((p) => p.state !== "kept")) settleLeftovers(ROOT, id);
  if (said.id) return json(res, { id: said.id });
  if (typeof said.error === "string") return send(res, said.status, said.error);
  return send(res, said.status, JSON.stringify(said.error), { "Content-Type": "application/json; charset=utf-8" });
}

// ── a card's answer on its way ──
// One file per tap in <root>/<id>/inbox. Its state is its name, so every step
// is one rename, and pi reads only the last form:
//   .<name>.pick  staged; goes to pi once Botsun holds the claim (or has no record at all)
//   .<name>.undo  the page said "Not sent": it never goes, and its claim is taken back
//   .<name>.kept  taken back too late: the record still holds the claim, the message never went
//   <name>.json   queued
// settlePick is the only way out of the first three.

const PICK_FILE = /^\.(\d+-[a-f0-9]+)\.(pick|undo|kept)$/;
/** A tap nobody could settle for this long isn't sent late; it is taken back. */
const PICK_LATE_MS = 60_000;
const PICK_GIVE_UP_MS = 24 * 3_600_000;
const pickPath = (root, id, p, state = p.state) => join(root, id, "inbox", state === "json" ? `${p.name}.json` : `.${p.name}.${state}`);

/** The chat's staged answers, oldest first. */
export function readPicks(root, id) {
  let names = [];
  try {
    names = readdirSync(join(root, id, "inbox")).filter((n) => PICK_FILE.test(n)).sort();
  } catch {}
  return names.flatMap((n) => {
    const [, name, state] = PICK_FILE.exec(n);
    const p = readJson(join(root, id, "inbox", n), null);
    return typeof p?.client === "string" ? [{ ...p, name, state }] : [];
  });
}

function movePick(root, id, p, state) {
  try {
    renameSync(pickPath(root, id, p), pickPath(root, id, p, state));
    p.state = state;
    return true;
  } catch {
    return false;
  }
}

function dropPick(root, id, p) {
  try {
    rmSync(pickPath(root, id, p), { force: true });
    p.state = "gone";
  } catch {}
}

/**
 * Settle one staged answer: claim it (again, with its own client, which the
 * server answers with the same id), then queue it, or take the claim back when
 * it may not go. `tapped`: the page is waiting, so a lost reply is asked for
 * once more and then ends in "Not sent". `fresh`: this client was never
 * claimed with before. Returns { how: "sent" | "refused" | "released" | "kept" | "waiting", reply? }.
 */
export async function settlePick(root, id, p, { tapped = false, fresh = false } = {}) {
  const msg = { do: "claim", session: id, section: p.section, ask: p.ask, text: p.text, client: p.client };
  let maybeStored = !fresh;
  let reply = null;
  for (let tries = tapped ? 2 : 1; tries > 0 && !reply; tries--) {
    const got = await cardsCall(msg, { timeoutMs: 1000 });
    reply = got.reply;
    if (reply) break;
    if (got.reason !== "nosocket") maybeStored = true;
    else if (!maybeStored) reply = { error: "cards unavailable" };
    else break;
  }
  const error = typeof reply?.error === "string" ? reply.error : "";
  const claimed = reply?.ok === true && Number.isInteger(reply.id);
  const noRecord = cardsUnsupported(reply) || (error === "cards unavailable" && !maybeStored);
  if (p.state === "pick" && (claimed || noRecord) && movePick(root, id, p, "json")) return { how: "sent" };
  if (!claimed) {
    // These two come after the server looked for this client, so nothing of ours is stored.
    if (noRecord || error === "already answered" || error === "the question changed" || (error && !maybeStored)) {
      dropPick(root, id, p);
      return noRecord ? { how: "released" } : { how: "refused", reply };
    }
    if (p.state === "pick" && (tapped || Date.now() - Date.parse(p.at) > PICK_LATE_MS)) movePick(root, id, p, "undo");
    return { how: "waiting" };
  }
  if (p.state === "pick") movePick(root, id, p, "undo");
  const released = await cardsCall({ do: "release", id: reply.id }, { timeoutMs: 1000 });
  if (released.reply?.ok !== true) return { how: "waiting" };
  // The server only removes a claim younger than a minute, and says ok either way.
  const left = await cardsCall({ do: "decided", session: id }, { timeoutMs: 1000 });
  if (!Array.isArray(left.reply?.decided)) return { how: "waiting" };
  if (left.reply.decided.some((d) => d?.id === reply.id)) return movePick(root, id, p, "kept") ? { how: "kept" } : { how: "waiting" };
  dropPick(root, id, p);
  return { how: "released" };
}

const pickTurns = new Map(); // "<chat>/<card>" → the last job: taps and leftovers of one card never overlap
function inTurn(id, section, fn) {
  const key = `${id}/${section}`;
  const run = (pickTurns.get(key) ?? Promise.resolve()).then(fn);
  const tail = run.catch(() => {}).then(() => pickTurns.get(key) === tail && pickTurns.delete(key));
  pickTurns.set(key, tail);
  return run;
}

const answeredAs = (text) => ({ status: 409, error: { error: "already answered", decided: { label: text } } });
const keptAs = (text) => ({ status: 409, error: { error: "kept", text } });

/** One tap on a card: leftovers of the same question first, then staged, claimed, queued. { id } or { status, error }. */
async function sendPick(root, id, pick, body) {
  const msg = cleanMessage(body);
  if (msg.error) return msg;
  let mine = null;
  let unsent = ""; // an earlier answer the record may still hold
  for (const p of readPicks(root, id).filter((x) => x.section === pick.section && x.ask === pick.ask)) {
    if (!mine && p.text === msg.text) {
      mine = p;
      continue;
    }
    const { how } = await settlePick(root, id, p);
    if (how === "sent") return answeredAs(p.text);
    if (how === "kept") return keptAs(p.text);
    if (how === "waiting") {
      if (p.state === "pick" && !movePick(root, id, p, "undo")) return { status: 503, error: { error: "unconfirmed" } };
      unsent = p.text;
    }
  }
  const fresh = !mine;
  if (mine) {
    const no = inboxClosed(root, id);
    if (no) return mine.state === "pick" && !movePick(root, id, mine, "undo") ? { status: 503, error: { error: "unconfirmed" } } : no;
    if (mine.state !== "pick") {
      const { name, state, ...kept } = mine;
      const tmp = join(root, id, "inbox", `.${name}.tmp`);
      writeFileSync(tmp, JSON.stringify({ ...kept, mode: msg.mode, at: new Date().toISOString() }), { mode: 0o600 });
      renameSync(tmp, pickPath(root, id, mine));
      if (!movePick(root, id, mine, "pick")) return { status: 503, error: "the answer couldn't be queued; tap again" };
    }
  } else {
    const made = enqueue(root, id, { ...msg, section: pick.section, ask: pick.ask, client: randomUUID() }, Date.now, true);
    if (made.error) return made;
    mine = readPicks(root, id).find((p) => p.name === made.id);
  }
  const { how, reply } = await settlePick(root, id, mine, { tapped: true, fresh });
  if (how === "sent") return { id: mine.name };
  // Still staged as going: the next start would send it, so "Not sent" would be a promise nobody keeps.
  if (mine.state === "pick") return { status: 503, error: { error: "unconfirmed" } };
  if (how === "waiting") return { status: 503, error: "the inbox didn't answer; tap again" };
  if (how !== "refused") return { status: 503, error: "the answer couldn't be queued; tap again" };
  if (reply.error === "already answered") return unsent ? keptAs(unsent) : { status: 409, error: { error: "already answered", ...(reply.decided ? { decided: reply.decided } : {}) } };
  return reply.error === "the question changed" ? { status: 409, error: { error: reply.error } } : { status: 503, error: reply.error };
}

const settling = new Set();
/** Settle what taps left behind in a chat, again and again until the server answers. Never in the way of anything else. */
export function settleLeftovers(root, id, delay = 1000) {
  if (settling.has(id)) return;
  settling.add(id);
  setTimeout(async () => {
    let waiting = false;
    for (const { name, section } of readPicks(root, id)) {
      const how = await inTurn(id, section, async () => {
        const p = readPicks(root, id).find((x) => x.name === name);
        if (!p || p.state === "kept" || Date.now() - Date.parse(p.at) > PICK_GIVE_UP_MS) return "";
        return (await settlePick(root, id, p)).how;
      }).catch(() => "waiting");
      if (how === "waiting") waiting = true;
    }
    settling.delete(id);
    if (waiting) settleLeftovers(root, id, Math.min(Math.max(delay, 500) * 2, 30_000));
  }, delay).unref();
}

/** At the daemon's start: every chat's leftovers. */
function settleAll(root) {
  let ids = [];
  try {
    ids = readdirSync(root).filter((n) => SESSION_ID.test(n));
  } catch {}
  for (const id of ids) if (readPicks(root, id).length) settleLeftovers(root, id, 0);
}

const logAction = (op, args, outcome, detail = "") => {
  const safe = (v) =>
    (String(typeof v === "string" || typeof v === "number" ? v : "-")
      .replace(/[^A-Za-z0-9_.-]/g, "?")
      .slice(0, 40) || "-");
  // The failure detail is log-only and already one clean line (actions.mjs); no message content or label ever reaches it.
  const extra = detail ? ` (${safe(detail)})` : "";
  console.error(`${new Date().toISOString()} canvas action: ${safe(op)} ${safe(args?.workspace || args?.account)} ${safe(args?.channel || args?.id)} ${outcome}${extra}`);
};

const SECTION_REF = /^[A-Za-z0-9_-]{1,64}$/;
const DONE_ITEM = /^[\x20-\x7E]{1,40}$/;
const DONE_OP = /^[a-z][a-z0-9]*(\.[a-z][a-z0-9_]*){0,3}$/;
const DONE_KEEP = 500;

const doneId = (d) => (typeof d === "string" ? d : typeof d?.id === "string" ? d.id : "");

export function recordDone(root, id, { section, item, op } = {}) {
  if (typeof section !== "string" || !SECTION_REF.test(section)) return false;
  if (typeof item !== "string" || !DONE_ITEM.test(item)) return false;
  if (!realSessionDir(id, root)) return false;
  const path = join(root, id, "sections.json");
  const list = readJson(path, []);
  if (!Array.isArray(list)) return false;
  const at = list.findIndex((s) => s?.id === section);
  if (at < 0) return false;
  const sec = list[at];
  const held = Array.isArray(sec.done) ? sec.done : [];
  const rest = held.filter((d) => doneId(d) !== item);
  const keep = op !== null;
  if (!keep && rest.length === held.length) return false;
  const done = keep ? [...rest, typeof op === "string" && DONE_OP.test(op) ? { id: item, op } : { id: item }].slice(-DONE_KEEP) : rest;
  const next = list.slice();
  next[at] = { ...sec, done };
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
  renameSync(tmp, path);
  return true;
}

/** The read-only ops: they answer the page with text (and, for a message, its signed html), and leave no done entry, no note and no undo. */
const READ_ONLY_OPS = new Set(["mail.body"]);

const bareMessageId = (value) => (typeof value === "string" ? value.trim().replace(/^</, "").replace(/>$/, "") : "");

/** A section file read the same way the page's bodies are (see checkedSectionFile), or null. */
function readSectionSpec(id, file) {
  const found = checkedSectionFile(id, join(ROOT, id, file));
  if (!found || found.size > 4 * 1024 * 1024) return null;
  try {
    const spec = JSON.parse(readFileSync(found.fd, "utf8"));
    return spec && typeof spec === "object" && !Array.isArray(spec) ? spec : null;
  } catch {
    return null;
  } finally {
    closeSync(found.fd);
  }
}

/**
 * The direct actions a session's own card specs store, with the Message-ID the
 * page may add to each (the card's own): { direct, messageId }[]. `section` and
 * `itemId` narrow it to the card the page names; a section it does not have
 * (or does not name) falls back for non-replies only, so an action drawn
 * before the section write still finds its card. A triage-deck item is matched
 * by `itemId`, and a deck's own `actions[]` always count. A card's own
 * account/id is kept as an identity so `mail.body` can read the message the
 * card shows even when the spec stores no such direct (the page builds it).
 */
function storedDirects(id, section, itemId, reply) {
  const list = readSessionSections(id);
  const named = section ? list.filter((s) => s?.id === section) : [];
  const sections = reply || named.length ? named : list;
  const directs = [];
  const identities = [];
  for (const sec of sections) {
    if (typeof sec?.file !== "string" || !FILE_NAME.test(sec.file)) continue;
    if (sec.kind !== "widget" || !sec.file.endsWith(".widget")) continue;
    const spec = readSectionSpec(id, sec.file);
    if (!spec) continue;
    const own = bareMessageId(spec.messageId);
    const take = (direct, messageId, replyTo) => {
      if (direct && typeof direct === "object" && !Array.isArray(direct) && typeof direct.op === "string") directs.push({ direct, messageId, replyTo });
    };
    const account = typeof spec.account === "string" ? spec.account : typeof spec.mailbox === "string" ? spec.mailbox : "";
    if (account && typeof spec.id === "string") identities.push(`${account.trim()}\n${spec.id.trim()}`);
    if (!reply && Array.isArray(spec.actions)) for (const a of spec.actions) take(a?.direct, own);
    if (!reply || spec.type !== "triage-deck") take(spec.reply?.direct, own, spec.reply?.to ?? spec.from?.addr);
    if (reply && (!itemId || spec.type !== "triage-deck")) continue;
    for (const it of Array.isArray(spec.items) ? spec.items : []) {
      if (!it || typeof it !== "object") continue;
      if (itemId && it.id !== itemId) continue;
      const mid = bareMessageId(it.messageId) || own;
      if (!reply && Array.isArray(it.actions)) for (const a of it.actions) take(a?.direct, mid);
      take(it.reply?.direct, mid, it.reply?.to);
      if (typeof it.account === "string" && typeof it.id === "string") identities.push(`${it.account.trim()}\n${it.id.trim()}`);
    }
  }
  return { directs, identities };
}

/**
 * Whether one validated direct (argvFor's values, so `text` is the typed reply
 * and already trimmed) is exactly one the card stored. `mail.undo` is exempt: its
 * token is minted by this daemon for this session and is in no spec. `mail.body`
 * also runs for the card's own message (its account and id) and ignores `html`,
 * which is only a shape for the answer. A uid move or read may carry the card's
 * own Message-ID even when the stored direct does not.
 */
function directAllowed(id, section, itemId, op, values) {
  if (op === "mail.undo") return true;
  const { directs, identities } = storedDirects(id, section, itemId, op === "slack.reply" || op === "mail.reply");
  const wanted = { ...values };
  delete wanted.argv;
  delete wanted.undo;
  delete wanted.text;
  if (op === "mail.body") delete wanted.html;
  if (op === "mail.body" && identities.includes(`${String(wanted.account ?? "").trim()}\n${String(wanted.id ?? "").trim()}`)) return true;
  for (const { direct, messageId, replyTo } of directs) {
    if (direct.op !== op) continue;
    const stored = { ...direct };
    delete stored.op;
    delete stored.text;
    if (op === "mail.body") delete stored.html;
    if (op === "mail.body" && stored.folder == null) stored.folder = "INBOX";
    let same = true;
    for (const key of new Set([...Object.keys(stored), ...Object.keys(wanted)])) {
      const a = key === "messageId" ? bareMessageId(stored[key]) : stored[key];
      const b = key === "messageId" ? bareMessageId(wanted[key]) : wanted[key];
      const left = typeof a === "string" ? a.trim() : String(a ?? "");
      const right = typeof b === "string" ? b.trim() : String(b ?? "");
      if (left === right) continue;
      if (key === "messageId" && stored[key] == null && right && right === messageId) continue;
      same = false;
      break;
    }
    if (same) return { replyTo };
  }
  return false;
}

const SEND_ID = /^[A-Za-z0-9_-]{22}$/;
const SENT_TTL = 10 * 60_000;
const SENDING_STALE_MS = 2 * ACTION_TIMEOUT_MS + 15_000;

export async function runClaimedReply(claim, run) {
  let r;
  try {
    r = await run();
  } catch {
    r = { status: 504, error: MAY_HAVE_SENT };
  }
  try {
    claim.finish(r);
  } catch {
    // A failed record update must not obscure the send result.
  }
  return r;
}

const SENT_RECORD_MAX = 128;
const SENT_RECORD = /^(ok|sending|may-have-sent)(?: ([a-f0-9]{64}))?$/;

function replyFingerprint(op, { argv, ...args }, section, itemId) {
  // Hash validated arguments, not the derived command line or client key order.
  const sorted = Object.keys(args).sort().map((key) => [key, args[key]]);
  return createHash("sha256").update(JSON.stringify([op, sorted, section, itemId])).digest("hex");
}

function claimReply(id, sendId, fingerprint) {
  const dir = join(ROOT, id, "sent");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) throw new Error("invalid sent directory");
  const cutoff = Date.now() - SENT_TTL;
  for (const name of readdirSync(dir)) {
    if (!SEND_ID.test(name)) continue;
    const file = join(dir, name);
    const stat = lstatSync(file);
    if (stat.mtimeMs > cutoff || !stat.isFile()) continue;
    const record = stat.size <= SENT_RECORD_MAX ? SENT_RECORD.exec(readFileSync(file, "utf8")) : null;
    if (record?.[1] !== "sending") rmSync(file);
  }
  const path = join(dir, sendId);
  try {
    writeFileSync(path, `sending ${fingerprint}`, { flag: "wx", mode: 0o600 });
  } catch (err) {
    if (err.code !== "EEXIST") throw err;
    const stat = lstatSync(path);
    // An existing but damaged record cannot prove that nothing went out.
    const record = stat.isFile() && stat.size <= SENT_RECORD_MAX && SENT_RECORD.exec(readFileSync(path, "utf8"));
    if (!record) return { prior: "may-have-sent" };
    // Legacy records contain only the state; keep their original retry behavior.
    const [, prior, stored] = record;
    if (stored !== undefined && stored !== fingerprint) return { mismatch: true };
    if (prior === "sending" && Date.now() - stat.mtimeMs > SENDING_STALE_MS) return { prior: "may-have-sent" };
    return { prior };
  }
  return {
    finish(r) {
      if (!r.ok && r.error !== MAY_HAVE_SENT) return rmSync(path);
      writeFileSync(path, `${r.ok ? "ok" : "may-have-sent"} ${fingerprint}`, { flag: constants.O_WRONLY | constants.O_TRUNC | constants.O_NOFOLLOW });
    },
  };
}

/** POST /s/<id>/action: one allowlisted action, with text only from a section's composer. */
async function directAction(req, res, id) {
  const body = await readBody(req, 24 * 1024);
  if (!body) return;
  const meta = readJson(join(ROOT, id, "meta.json"), null);
  if (!meta) return send(res, 404, "not found");
  // Same rule as /s/<id>/send: a dead or archived session runs nothing.
  if (meta.ended || !pidAlive(meta.pid)) {
    logAction("-", null, "error 409 ended session");
    return send(res, 409, "that session is not running");
  }
  const section = typeof body.section === "string" && SECTION_REF.test(body.section) ? body.section : "";
  const item = typeof body.itemId === "string" && DONE_ITEM.test(body.itemId) ? body.itemId : "";
  const settled = (op, undo) => {
    if (section && item && recordDone(ROOT, id, { section, item, op })) {
      seenSections.set(id, visibleSections(ROOT, id));
      publish(id, { id });
      publish("*", { id });
    }
    return json(res, { ok: true, ...(undo ? { undo } : {}) });
  };
  // Undo: the id leaves the done list. A mail move already made is W2a's mail.undo.
  if (body.undone === true) {
    if (!item) {
      logAction("-", null, "error bad request");
      return send(res, 400, "undone needs an itemId");
    }
    return settled(null);
  }
  const direct = body.direct && typeof body.direct === "object" && !Array.isArray(body.direct) ? body.direct : null;
  if (!direct) {
    logAction("-", null, "error bad request");
    return send(res, 400, "direct must be an object");
  }
  const { op, ...args } = direct;
  if ("text" in args && body.composer !== true) {
    logAction(op, args, "error 400 text needs composer");
    return send(res, 400, "text needs composer: true");
  }
  if ("text" in args && !section) return send(res, 400, "text needs a section");
  const allowed = (name, values) => directAllowed(id, section, item, name, values);
  let claim, binding;
  if (op === "slack.reply" || op === "mail.reply") {
    if (typeof body.sendId !== "string" || !SEND_ID.test(body.sendId)) return send(res, 400, "reply needs a valid sendId");
    const values = argvFor(op, args);
    if (values.error) return send(res, 400, values.error);
    binding = allowed(op, values);
    if (!binding) return send(res, 403, "that action is not on this card");
    try {
      claim = claimReply(id, body.sendId, replyFingerprint(op, values, section, item));
    } catch {
      return send(res, 503, "reply guard unavailable");
    }
    if (claim.mismatch) return send(res, 409, "this send id was already used for a different reply");
    if (claim.prior === "ok") return json(res, { ok: true });
    if (claim.prior === "may-have-sent") return send(res, 504, MAY_HAVE_SENT);
    if (!claim.finish) return send(res, 409, "already sending");
  }
  const run = () => runDirectAction(op, args, { session: id, root: ROOT, replyTo: binding?.replyTo, allowed: claim ? undefined : allowed });
  const r = claim ? await runClaimedReply(claim, run) : await run();
  logAction(op, args, r.ok ? "ok" : `error ${r.status || 502}`, r.detail);
  const readOnly = READ_ONLY_OPS.has(op);
  try {
    if (r.status !== 400 && r.status !== 403 && !readOnly) queueNote(ROOT, id, noteFor(op, args, r, body));
  } catch {}
  if (!r.ok) {
    if (r.kind === "gone" || r.kind === "blocked") return send(res, r.status, JSON.stringify({ error: r.error, kind: r.kind }), { "Content-Type": "application/json; charset=utf-8" });
    if (r.kind === "seen") return send(res, r.status || 502, JSON.stringify({ error: r.error, kind: "seen", body: r.body, ...(r.truncated ? { truncated: true } : {}) }), { "Content-Type": "application/json; charset=utf-8" });
    // The host treats 5xx as uncertain. Only failures before a send can
    // reach here without MAY_HAVE_SENT (missing tool, spawn or template).
    if (claim && r.status >= 500 && r.error !== MAY_HAVE_SENT) return send(res, 422, r.error);
    return send(res, r.status || 502, r.error);
  }
  if (readOnly) return json(res, readOnlyBody(r, id));
  if (op === "slack.reply" || op === "mail.reply") return json(res, { ok: true });
  return settled(op === "mail.undo" ? null : op, r.undo);
}

export const SEND_MAX = 20_000;
const INBOX_MAX = 20;
const NOTE_MAX = 500;
// claimInbox sorts names. Two writes in one millisecond would otherwise order
// by the random suffix, so a per-process counter keeps oldest first.
let inboxSeq = 0;

/**
 * Talk-back: a message from the page as <root>/<id>/inbox/<ms><seq>-<hex>.json
 * (mode 600, folder 700), which that session's canvas.ts picks up and sends
 * with pi.sendUserMessage, then acks in inbox-ack.json. Only live sessions
 * take messages, and only INBOX_MAX may wait. Returns { id } or { status, error }.
 * `now` pins the millisecond (tests); production uses Date.now.
 */
export function queueMessage(root, id, body, now = Date.now) {
  const msg = cleanMessage(body);
  return msg.error ? msg : enqueue(root, id, msg, now);
}

function cleanMessage(body) {
  const text = typeof body?.text === "string" ? body.text.trim() : "";
  if (!text) return { status: 400, error: "text is empty" };
  if (text.length > SEND_MAX) return { status: 413, error: `text is over ${SEND_MAX} characters` };
  return { text, mode: body.mode === "followUp" ? "followUp" : "steer" };
}

export function queueNote(root, id, text, now = Date.now) {
  const note = typeof text === "string" ? text.trim() : "";
  if (!note) return { status: 400, error: "text is empty" };
  if (note.length > NOTE_MAX) return { status: 413, error: `note is over ${NOTE_MAX} characters` };
  return enqueue(root, id, { text: note, kind: "note" }, now);
}

/** Why this chat takes no message now, or null. */
function inboxClosed(root, id) {
  const meta = readJson(join(root, id, "meta.json"), null);
  if (!meta || meta.ended || !pidAlive(meta.pid)) return { status: 409, error: "that session is not running" };
  const inbox = join(root, id, "inbox");
  mkdirSync(inbox, { recursive: true, mode: 0o700 });
  if (readdirSync(inbox).filter((n) => n.endsWith(".json")).length >= INBOX_MAX) return { status: 429, error: "too many messages waiting; is pi stuck?" };
  return null;
}

/** Write a message for pi; `stage`: as a card's answer that still needs its claim (settlePick). */
function enqueue(root, id, payload, now, stage = false) {
  const no = inboxClosed(root, id);
  if (no) return no;
  const inbox = join(root, id, "inbox");
  const seq = String(inboxSeq++ % 1_000_000).padStart(6, "0");
  const name = `${now()}${seq}-${createHash("sha1").update(`${Math.random()}${process.hrtime.bigint()}`).digest("hex").slice(0, 8)}`;
  const tmp = join(inbox, `.${name}.tmp`);
  writeFileSync(tmp, JSON.stringify({ ...payload, at: new Date().toISOString() }), { mode: 0o600 });
  renameSync(tmp, join(inbox, stage ? `.${name}.pick` : `${name}.json`));
  return { id: name };
}

/** How the page's last messages went out (inbox-ack.json, written by canvas.ts): [{ id, how, at }]. */
export function readAcks(dir) {
  const a = readJson(join(dir, "inbox-ack.json"), null)?.acks;
  return Array.isArray(a) ? a.filter((x) => typeof x?.id === "string" && typeof x?.how === "string").slice(-10) : [];
}

// tmux fires several hooks for one move (window changed, pane selected), so
// the same follow inside a short window goes out once.
let lastFollow = { id: "", at: 0 };

/** POST /follow { pane, socket? } from the tmux hook: follow-mode pages go to that pane's session. */
async function follow(req, res) {
  if (!TMUX_ON) return send(res, 404, "tmux follow is off (PI_CANVAS_TMUX=0)");
  const body = await readBody(req);
  if (!body) return;
  const { pane, socket } = body;
  const id = sessionForPane(ROOT, String(pane || ""), typeof socket === "string" && socket.startsWith("/") ? socket : undefined);
  if (id && (id !== lastFollow.id || Date.now() - lastFollow.at > 500)) broadcast("follow", { id });
  if (id) lastFollow = { id, at: Date.now() };
  json(res, { id });
}

/** POST /s/<id>/focus from a follow-mode page: move tmux to that session's pane. */
async function focus(req, res, id) {
  if (!TMUX_ON) return send(res, 404, "tmux follow is off (PI_CANVAS_TMUX=0)");
  if (!(await readBody(req))) return;
  const meta = readJson(join(ROOT, id, "meta.json"), null);
  const t = tmuxOf(meta);
  if (!t || meta.ended || !pidAlive(meta.pid)) return send(res, 404, "not a live session in tmux");
  // Tell the hook's echo of this move apart from a move you made in tmux.
  lastFollow = { id, at: Date.now() };
  return focusPane(t).then(
    (r) => json(res, r),
    (e) => send(res, 502, e.message),
  );
}

// -- signed images ------------------------------------------------------------

let imageSecret = "";
const imageSecretValue = () => (imageSecret || (imageSecret = readImageSecret(ROOT)));

export function bodyHtmlForPage(html, sid) {
  return typeof html === "string" && html ? signBodyHtml(html, sid, imageSecretValue) : "";
}

/** The page's whole answer to a read-only op, with its html signed and inside the page's cap. */
export function readOnlyBody(r, id) {
  const bodyHtml = bodyHtmlForPage(r.bodyHtml, id);
  const cut = bodyHtml.length > BODY_HTML_MAX;
  return { ok: true, body: r.body, ...(r.truncated ? { truncated: true } : {}), ...(bodyHtml && !cut ? { bodyHtml } : {}), ...(cut || r.htmlTruncated ? { htmlTruncated: true } : {}) };
}
export let imageProxy = createImageProxy({ secret: imageSecretValue });

/** Tests replace the proxy with injected resolver and fetcher (no network). */
export function setImageProxy(next) {
  imageProxy = next || createImageProxy({ secret: imageSecretValue });
}

/**
 * GET /s/<id>/img/<sig>/<b64>: one signed remote <img> from a widget body. The
 * signature is the guard (the page's <img> carries no headers), and the fetch
 * itself refuses every non-public address (see image-proxy.mjs). One log line
 * per fetch, with the host only: never the path or the query.
 */
async function signedImage(res, id, sig, b64) {
  if (!SESSION_ID.test(id) || !realSessionDir(id)) {
    console.log(`${new Date().toISOString()} canvas image 404 -`);
    return send(res, 404, "not found");
  }
  const got = await imageProxy.fetchSigned(id, sig, b64);
  let host = "-";
  try {
    host = new URL(got.url).host || "-";
  } catch {}
  console.log(`${new Date().toISOString()} canvas image ${got.status} ${host}`);
  if (got.status !== 200) return send(res, got.status, got.error || "image failed");
  return send(res, 200, got.body, { "Content-Type": got.type, ...IMG_HEADERS });
}

// ── routes ───────────────────────────────────────────────────────────────────────

/**
 * The POSTs, the only routes that make the daemon do anything. Each needs
 * its header from fromPage (and a matching Origin when one is sent). Keys: "follow" for /follow, "s/<name>" for /s/<id>/<name>.
 */
const POST_ROUTES = new Map();
function postRoute(name, fn, header = "x-canvas") {
  POST_ROUTES.set(name, { fn, header });
}
postRoute("follow", follow);
postRoute("s/focus", focus);
postRoute("s/send", sendToPi);
postRoute("s/card", cardMarks);
postRoute("s/action", directAction);
// Only this page may ask: a cross-site form or fetch can't send this header
// without a preflight the daemon never answers, and its Origin won't match.
postRoute("s/clip", clip, "x-canvas-clip");

function post(req, res, route) {
  const sess = route.length === 3 && route[0] === "s" && SESSION_ID.test(route[1]);
  const r = route.length === 1 ? POST_ROUTES.get(route[0]) : sess ? POST_ROUTES.get(`s/${route[2]}`) : undefined;
  if (!r) return send(res, 405, "read only");
  if (!fromPage(req, r.header)) return send(res, 403, "forbidden");
  return r.fn(req, res, sess ? route[1] : undefined);
}

/**
 * The request handler, never allowed to take the daemon down: a throw, or a
 * rejection from an async route, is a 500 (or a dropped connection once the
 * headers are out) and a line in .daemon.log.
 */
export function safeHandler(fn) {
  const fail = (res, e) => {
    console.error(`${new Date().toISOString()} canvas daemon: request failed: ${e?.stack || e}`);
    if (res.headersSent) return res.destroy();
    try {
      send(res, 500, "internal error");
    } catch {}
  };
  return (req, res) => {
    try {
      const p = fn(req, res);
      if (p && typeof p.then === "function") p.then(undefined, (e) => fail(res, e));
    } catch (e) {
      fail(res, e);
    }
  };
}

export function handler(req, res) {
  if (!loopback(req.socket.remoteAddress)) return send(res, 403, "forbidden");
  if (!allowedHost(req.headers.host)) return send(res, 421, "misdirected");
  const url = new URL(req.url || "/", `http://127.0.0.1:${PORT}`);
  if (req.method === "POST") return post(req, res, url.pathname.split("/").filter(Boolean));
  if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, "read only");

  const parts = decodeParts(url.pathname);
  if (!parts) return send(res, 400, "bad path");

  if (url.pathname === "/health") return json(res, { ok: true, version: VERSION, pid: process.pid, root: ROOT });
  // A link from when the canvas had a key (an old bookmark or tab): the value
  // means nothing now, so just go to the same URL without it.
  if (url.searchParams.has("k")) {
    url.searchParams.delete("k");
    // One leading slash only: "/.//evil.com" normalises to "//evil.com",
    // which a browser reads as another host.
    const location = "/" + url.pathname.replace(/^[\/\\]+/, "") + url.search;
    return send(res, 303, "", { Location: location });
  }
  if (url.pathname === "/" || (parts[0] === "s" && parts.length === 2 && SESSION_ID.test(parts[1]))) {
    return send(res, 200, SHELL, { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": PAGE_CSP });
  }
  if (ASSETS[url.pathname]) {
    const [file, type] = ASSETS[url.pathname];
    return send(res, 200, readFileSync(join(HERE, file)), { "Content-Type": type });
  }
  if (parts[0] === "assets" && parts[1] === "vendor" && parts.length === 3) {
    vendorFile(parts[2]).then(
      (path) => {
        if (!path) return send(res, 404, "not found");
        res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "max-age=86400" });
        createReadStream(path).pipe(res);
      },
      (e) => send(res, 502, `vendor fetch failed: ${e.message}`),
    );
    return;
  }
  if (url.pathname === "/meeting") return send(res, 200, MEETING_SHELL, { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": PAGE_CSP });
  if (url.pathname === "/meetings") return send(res, 200, MEETINGS_SHELL, { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": PAGE_CSP });
  // Everything below is data: sessions, replies, section files, meetings.
  // id: the meeting wanted (empty: the live one); cur: the id the page's cursor (since) belongs to.
  if (url.pathname === "/api/meeting") {
    const id = url.searchParams.get("id") || "";
    const since = Number(url.searchParams.get("since") || 0);
    const cur = url.searchParams.get("cur") ?? id;
    // ?tail=1: the card's light poll, just {id, from, total, entries, live}.
    return json(res, url.searchParams.get("tail") === "1" ? meeting.tailSnapshot(since, id, cur) : meeting.snapshot(since, id, cur));
  }
  if (url.pathname === "/api/meetings") {
    const offset = Math.max(0, Math.floor(Number(url.searchParams.get("offset"))) || 0);
    const asked = Math.floor(Number(url.searchParams.get("limit")));
    const limit = asked >= 1 ? Math.min(100, asked) : 50;
    const { meetings, total, partial } = meeting.listing({ limit, offset });
    // partial: older meetings are still being read (a big archive); asking again gets more.
    return json(res, { meetings, live: meeting.state?.recording ? meeting.id : null, more: offset + meetings.length < total, partial });
  }
  if (url.pathname === "/api/meetings/search") {
    const q = (url.searchParams.get("q") || "").slice(0, 200);
    // partial: the search stopped early (it reads at most 25 MB, in about 150 ms); searched = the newest N meetings it covered.
    return json(res, { q, ...meeting.searchResult(q) });
  }
  // Slides: /meeting/<meeting id>/slide/<n>.jpg or <n>.thumb.jpg, only files index.jsonl lists.
  if (parts[0] === "meeting" && parts.length === 4 && parts[2] === "slide") {
    const m = /^(\d{1,6})(\.thumb)?\.jpg$/.exec(parts[3]);
    const path = m && meeting.slideFile(parts[1], Number(m[1]), Boolean(m[2]));
    if (!path) return send(res, 404, "not found");
    // A meeting's slide n never changes, and the id is in the URL: let the browser keep it.
    return send(res, 200, readFileSync(path), { "Content-Type": "image/jpeg", "Content-Security-Policy": SECTION_CSP, "Cache-Control": "private, max-age=86400, immutable" });
  }
  if (url.pathname === "/api/sessions") return json(res, listSessions(ROOT));
  if (url.pathname === "/api/system-theme") return json(res, { theme: readSystemTheme() });
  if (url.pathname === "/api/peers") return json(res, { peers: readPeers() });
  if (url.pathname === "/api/events") return subscribe("*", req, res);
  if (parts[0] === "api" && parts[1] === "s" && SESSION_ID.test(parts[2] || "")) {
    const id = parts[2];
    // What the page now has is the baseline its next sections.json change is judged against.
    if (parts.length === 3) return sessionWithRecord(res, id);
    if (parts.length === 4 && parts[3] === "events") return seenSections.set(id, visibleSections(ROOT, id)), subscribe(id, req, res);
    if (parts.length === 4 && parts[3] === "info") return void sessionInfoOf(ROOT, id).then((d) => json(res, d), () => send(res, 500, "info failed"));
  }
  // Signed remote images from a widget's email body: /s/<id>/img/<sig>/<b64>.
  if (parts[0] === "s" && parts.length === 5 && parts[2] === "img") return signedImage(res, parts[1], parts[3], parts[4]);
  // Section bodies: /s/<id>/f/<name>, flat names only, never a path.
  if (parts[0] === "s" && parts.length === 4 && parts[2] === "f" && SESSION_ID.test(parts[1]) && FILE_NAME.test(parts[3])) {
    // A real folder of ROOT's own, not a symlink to someone else's (see realSessionDir),
    // judged before and after the open (see checkedSectionFile).
    const path = join(ROOT, parts[1], parts[3]);
    if (!path.startsWith(ROOT + sep)) return send(res, 404, "not found");
    // A plain file this folder really holds: not a link (see openSectionFile).
    const file = checkedSectionFile(parts[1], path);
    if (!file) return send(res, 404, "not found");
    const ext = extname(path);
    const type = TYPES[ext] || "application/octet-stream";
    const csp = scriptableType(type) ? SANDBOXED_SECTION_CSP : SECTION_CSP;
    if (STREAMED.has(ext)) return streamFile(req, res, file, { "Content-Type": type, "Content-Security-Policy": csp });
    let body;
    try {
      body = readFileSync(file.fd);
    } catch {
      return send(res, 404, "not found");
    } finally {
      closeSync(file.fd);
    }
    if (ext === ".html") {
      const sec = readSessionSections(parts[1]).find((s) => s?.file === parts[3]);
      if (sec?.kind === "html") return send(res, 200, withKit(body.toString("utf8"), readFileSync(join(HERE, "kit.css"), "utf8")), { "Content-Type": type, "Content-Security-Policy": csp });
      if (sec?.kind === "html-plan") return send(res, 200, withPlanStore(body.toString("utf8")), { "Content-Type": type, "Content-Security-Policy": csp });
    }
    return send(res, 200, body, { "Content-Type": type, "Content-Security-Policy": csp });
  }
  return send(res, 404, "not found");
}

// ── watch ────────────────────────────────────────────────────────────────────

/**
 * Omarchy: follow the system theme. omarchy-theme-set copies the theme to
 * current/theme (rm + mv, so the folder's inode changes) and then writes
 * current/theme.name. Watch current/ itself, and tell open pages once a whole
 * palette is readable and differs from the last one.
 * Returns { name, colors } for the applied theme, or null (no Omarchy, mid-switch).
 */
export function readSystemTheme(dir = OMARCHY) {
  try {
    const name = existsSync(join(dir, "theme.name")) ? readFileSync(join(dir, "theme.name"), "utf8") : "";
    return systemTheme(readFileSync(join(dir, "theme", "colors.toml"), "utf8"), name);
  } catch {
    return null;
  }
}

/**
 * provider-usage.ts's drivers: cache key → the pi provider it meters and a
 * label. Keep in step with DRIVERS there; an unknown key shows under its own name.
 */
export const USAGE_DRIVERS = {
  "codex-window": ["openai-codex", "Codex"],
  "claude-window": ["anthropic", "Claude"],
  "copilot-window": ["github-copilot", "Copilot"],
  "grok-window": ["xai", "Grok"],
  "cerebras-window": ["cerebras", "Cerebras"],
  "ollama-usage": ["ollama", "Ollama"],
  "opencode-go-window": ["opencode-go", "OpenCode Go"],
  "baseten-usage": ["baseten", "Baseten"],
  "openrouter-usage": ["openrouter", "OpenRouter"],
};
const USAGE_MAX_AGE = 7 * 86400_000;
const plain = (v, max) => String(v).replace(/\x1b\[[0-9;]*m/g, "").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "").slice(0, max);

/**
 * The usage cache as panel rows: the session's own provider first, then the
 * rest by label; entries older than a week left out. Text only (ANSI and
 * control characters stripped), so nothing but what the footer shows.
 */
export function usageRows(cache, provider, now = Date.now()) {
  if (!cache || typeof cache !== "object" || Array.isArray(cache)) return [];
  // Family-variant keys (claude-window:opus, claude-window:sonnet: the chip
  // filters Claude's weekly meters to the model family in use) are one
  // driver: fold them into its row, the freshest variant winning.
  const best = new Map();
  const unknown = [];
  for (const [key, e] of Object.entries(cache)) {
    if (!e || typeof e.value !== "string" || typeof e.fetchedAt !== "number" || now - e.fetchedAt > USAGE_MAX_AGE) continue;
    const base = key.split(":", 1)[0];
    if (!USAGE_DRIVERS[base]) {
      unknown.push([key, e]);
      continue;
    }
    const prev = best.get(base);
    if (!prev || e.fetchedAt > prev.fetchedAt) best.set(base, e);
  }
  const rows = [];
  for (const [key, e] of [...best, ...unknown]) {
    const [prov, label] = USAGE_DRIVERS[key] || ["", key];
    // An announced extra Codex reset is a line in the details; "resets" stays the window's own.
    const note = key === "codex-window" && e.scheduledReset && announcementsEnabled() ? scheduledResetNote(e, now) : undefined;
    const detail = [typeof e.commandText === "string" && e.commandText !== e.value ? e.commandText : undefined, note].filter(Boolean).join("\n");
    rows.push({
      label,
      value: plain(e.value, 200),
      ...(detail ? { detail: plain(detail, 2000) } : {}),
      ...(typeof e.resetMs === "number" ? { resetAt: new Date(e.resetMs).toISOString() } : typeof e.resetDate === "string" ? { resetDate: plain(e.resetDate, 20) } : {}),
      fetchedAt: new Date(e.fetchedAt).toISOString(),
      ...(prov && prov === provider ? { current: true } : {}),
    });
  }
  return rows.sort((a, b) => (b.current ? 1 : 0) - (a.current ? 1 : 0) || a.label.localeCompare(b.label));
}

/**
 * `git status --porcelain=v2 --branch` as counts: branch, upstream,
 * ahead/behind, and staged, modified, untracked and conflicted files.
 */
export function parseGitStatus(text) {
  const g = { branch: "", oid: "", upstream: "", ahead: 0, behind: 0, staged: 0, modified: 0, untracked: 0, conflicts: 0 };
  for (const line of String(text).split("\n")) {
    if (line.startsWith("# branch.head ")) g.branch = line.slice(14);
    else if (line.startsWith("# branch.oid ")) g.oid = line.slice(13);
    else if (line.startsWith("# branch.upstream ")) g.upstream = line.slice(18);
    else if (line.startsWith("# branch.ab ")) {
      const m = line.match(/\+(\d+) -(\d+)/);
      if (m) [g.ahead, g.behind] = [Number(m[1]), Number(m[2])];
    } else if (line.startsWith("1 ") || line.startsWith("2 ")) {
      const xy = line.slice(2, 4);
      if (xy[0] !== ".") g.staged++;
      if (xy[1] !== ".") g.modified++;
    } else if (line.startsWith("u ")) g.conflicts++;
    else if (line.startsWith("? ")) g.untracked++;
  }
  return g;
}

const GIT = ["git", "/usr/bin/git", "/opt/homebrew/bin/git"];
/** Read-only git in `cwd`, unable to run what the folder's config names; null when it fails. */
async function runGit(cwd, args) {
  const run = (argv) => execGit(cwd, argv).then((out) => (out === null ? Promise.reject(new Error("git failed")) : out));
  try {
    return await run(await prepareGit(args, run));
  } catch {
    return null;
  }
}
/** GIT_OPTIONAL_LOCKS=0 so a status never takes the index lock from a running commit. */
function execGit(cwd, args, i = 0) {
  return new Promise((done) => {
    execFile(GIT[i], ["-C", cwd, ...args], { timeout: 3000, maxBuffer: 4 << 20, env: safeGitEnv({ GIT_OPTIONAL_LOCKS: "0" }) }, (err, stdout) => {
      if (err?.code === "ENOENT" && i + 1 < GIT.length) return done(execGit(cwd, args, i + 1));
      done(err ? null : String(stdout));
    });
  });
}

/** The repo row: null when cwd is gone or isn't in a git repo. */
export async function gitInfo(cwd) {
  if (typeof cwd !== "string" || !cwd.startsWith("/")) return null;
  try {
    if (!statSync(cwd).isDirectory()) return null;
  } catch {
    return null;
  }
  const [st, log, top] = await Promise.all([runGit(cwd, ["status", "--porcelain=v2", "--branch"]), runGit(cwd, ["log", "-1", "--format=%h%x00%s%x00%cI"]), runGit(cwd, ["rev-parse", "--show-toplevel"])]);
  if (st == null) return null;
  const [sha = "", subject = "", date = ""] = (log || "").trim().split("\0");
  return { ...parseGitStatus(st), root: (top || "").trim(), ...(sha ? { last: { sha, subject: subject.slice(0, 200), date } } : {}) };
}

/** GET /api/s/<id>/info: what pi last wrote, the usage cache, and git as of now. */
export async function sessionInfoOf(root, id, usagePath = USAGE_CACHE) {
  const dir = join(root, id);
  const meta = readJson(join(dir, "meta.json"), { id });
  const info = readJson(join(dir, "info.json"), null);
  const live = !meta.ended && pidAlive(meta.pid);
  return {
    live,
    pid: live ? meta.pid : undefined,
    cwd: typeof meta.cwd === "string" ? meta.cwd : "",
    started: typeof meta.started === "string" ? meta.started : undefined,
    info,
    usage: usageRows(readJson(usagePath, null), info?.model?.provider),
    git: await gitInfo(meta.cwd),
  };
}

/**
 * Live agents for the Agents card's dots: name and status only (no folders,
 * sockets or session ids), and only processes that are still running.
 */
export function readPeers(dir = PEERS) {
  let files = [];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".json"));
  } catch {
    return [];
  }
  const peers = [];
  for (const f of files) {
    const s = readJson(join(dir, f), null);
    if (!s || typeof s.name !== "string" || !pidAlive(s.pid)) continue;
    peers.push({ name: s.name, status: typeof s.status === "string" ? s.status.slice(0, 40) : "unknown" });
  }
  return peers;
}

function watchSystemTheme() {
  if (!existsSync(OMARCHY)) return;
  let last = JSON.stringify(readSystemTheme());
  let timer;
  try {
    watch(OMARCHY, () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        const now = readSystemTheme();
        if (!now || JSON.stringify(now) === last) return;
        last = JSON.stringify(now);
        broadcast("system-theme", { name: now.name });
      }, 300);
    }).on("error", () => {});
  } catch {}
}

const pending = new Map();
/** Per session, sections.json as its page last got it (visibleSections). */
const seenSections = new Map();

/**
 * The session an event under ROOT belongs to, or "" for one that names none: a
 * hidden file, a path that isn't a session id, or the root folder itself. The
 * watcher reports the root by its basename when its own mtime moves (a file
 * created in it), and in a temp folder that basename is an id-shaped string that
 * names no session: publishing it would tell every index viewer about a session
 * that doesn't exist.
 */
export function sessionOf(relPath, root = ROOT) {
  const id = String(relPath).split(/[\\/]/)[0] || "";
  if (!id || id.startsWith(".") || !SESSION_ID.test(id)) return "";
  return id === basename(root) && !existsSync(join(root, id)) ? "" : id;
}

function onChange(relPath) {
  if (!relPath) return;
  // The watcher's snapshot shows on every page: tell them all.
  if (relPath === WATCH_FILE) {
    clearTimeout(pending.get(WATCH_FILE));
    pending.set(
      WATCH_FILE,
      setTimeout(() => (pending.delete(WATCH_FILE), publish("*", { watch: true })), 120),
    );
    return;
  }
  const id = sessionOf(relPath);
  if (!id) return;
  if (/^[^\\/]+[\\/]inbox([\\/]|$)/.test(relPath)) return; // talk-back queue: the POST and ack file refresh the page
  const name = relPath.split(/[\\/]/).pop() || "";
  if (name.endsWith(".tmp")) return; // a write being staged: its rename fires for the real name
  if (hiddenChange(relPath)) return; // a body the page doesn't draw (auto-jobs)
  // sections.json is rewritten with a fresh `at` on every auto-jobs tick: only a change to its visible entries reloads.
  if (relPath === `${id}/sections.json` || relPath === `${id}\\sections.json`) {
    if (!sectionsChanged(ROOT, id, seenSections)) return;
  }
  clearTimeout(pending.get(id));
  pending.set(
    id,
    setTimeout(() => {
      pending.delete(id);
      publish(id, { id });
      publish("*", { id });
    }, 120),
  );
}

/**
 * meeting-capture's files, polled: four stats every 250 ms while recording
 * (live.json is rewritten that often), every 2 s otherwise. Polling, not
 * fs.watch: the files are replaced by rename and the folders come and go.
 * Every change is a "meeting" event; final: true (a new caption, slide or
 * state) is what session pages refresh their Meeting card on.
 */
function pollMeeting() {
  let ch = { final: false, live: false };
  try {
    ch = meeting.poll();
  } catch (e) {
    console.error(`${new Date().toISOString()} canvas daemon: meeting poll failed: ${e.message}`);
  }
  if (ch.final || ch.live) broadcast("meeting", { id: meeting.id, final: ch.final });
  setTimeout(pollMeeting, meeting.state?.recording ? 250 : 2000).unref();
}

export function start() {
  // Nothing the daemon writes (.daemon.json, clip copies, the vendor cache) is for anyone else.
  process.umask(0o077);
  mkdirSync(ROOT, { recursive: true, mode: 0o700 });
  chmodSync(ROOT, 0o700);
  // Last resort: a bug in a timer or watcher callback logs instead of taking every tab down.
  process.on("uncaughtException", (e) => console.error(`${new Date().toISOString()} canvas daemon: uncaught: ${e?.stack || e}`));
  prune(ROOT);
  setInterval(() => prune(ROOT), 6 * 3_600_000).unref();
  // The nightly cleanup (prune.mjs): the whole folder, its sections, the Files
  // changed tracking and orphans, once 10 minutes after startup and then daily
  // at 04:00 local. Imported here rather than at the top so prune.mjs can use
  // this file's liveness check (pidAlive, sessionState) without a cycle.
  void import("./prune.mjs")
    .then((m) => m.schedulePrune({ root: ROOT }))
    .catch((e) => console.error(`${new Date().toISOString()} canvas daemon: prune failed to load: ${e?.message || e}`));
  // Liveness is a pid check, so a pi that dies without session_shutdown only
  // flips to "ended" on the next poll. Nudge index viewers once a minute.
  setInterval(() => publish("*", { tick: true }), 60_000).unref();
  watch(ROOT, { recursive: true }, (_event, file) => onChange(file ? String(file) : ""));
  watchSystemTheme();
  pollMeeting();
  const server = createServer(safeHandler(handler));
  server.on("error", (e) => {
    // Another daemon won the race for the port: that one serves, this one goes.
    // Say so: if another program holds the port, this line in .daemon.log is
    // all the user has to go on.
    if (e.code === "EADDRINUSE") {
      console.error(`${new Date().toISOString()} canvas daemon: port ${PORT} is in use (another canvas daemon, or another program); exiting`);
      process.exit(0);
    }
    // Not listening is fatal: say why and go, rather than idle without a server.
    console.error(`${new Date().toISOString()} canvas daemon: ${e.message}; exiting`);
    process.exit(1);
  });
  // Written once listening, so a daemon that lost the race leaves no pid behind.
  server.on("listening", () => {
    writeDaemonFile(ROOT, { pid: process.pid, port: PORT, version: VERSION, started: new Date().toISOString() });
    settleAll(ROOT);
  });
  server.listen(PORT, "127.0.0.1");
  return server;
}

// pi runs this through the ~/.pi/agent/extensions symlink, so argv[1] and
// import.meta.url name the same file by different paths. Compare real paths.
function isMain() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}
if (isMain()) start();
