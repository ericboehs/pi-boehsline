/**
 * Session canvas: a live local web page for each pi session.
 *
 * - One shared daemon (daemon.mjs) serves http://127.0.0.1:8790, an
 *   index at / and one page per session at /s/<session-id>. It only reads
 *   ~/.pi/canvas/<session-id>/ and pushes changes over server-sent events.
 * - After each settled turn with tool calls, Haiku 5.5 rewrites the status
 *   block (goal, now, done, open, next) from a digest of that turn. In-process
 *   modelRegistry.complete(), the same pattern as auto-session-name.ts; the
 *   main model does nothing.
 * - The same Haiku call may add one auto- section per
 *   turn. After every turn the page also gets a Files changed table and a
 *   Screenshots gallery of images the agent read, with no model involved.
 * - The `canvas` tool lets the main agent add or replace sections: markdown,
 *   html, html-plan, image, mermaid and the rest of the kinds.
 * - Safari never opens by itself. `/canvas` opens or focuses this session's
 *   page on display 1, left half.
 *
 * Env: PI_CANVAS=0 disables everything; PI_CANVAS_STATUS=0 keeps the tool but
 * stops status runs; PI_CANVAS_MODEL=provider/id overrides the status model;
 * PI_CANVAS_AUTO=0 stops the auto sections, Agents, Files changed and
 * Screenshots widgets; PI_CANVAS_PORT / PI_CANVAS_ROOT move the daemon. Subagent children
 * (PI_SUBAGENT_CHILD=1) skip the canvas.
 */

import { spawn, spawnSync, execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, closeSync, constants, copyFileSync, existsSync, fstatSync, type FSWatcher, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, watch, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineTool, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
// pi-scheduler (packages/scheduler, developed here): read-only use of its
// registry path, validator and schedule wording for the Scheduled group.
import { describeSchedule, taskLabel, TASK_LABEL_MAX } from "../../packages/scheduler/extensions/lib/schedule-core.ts";
import { isClaimStale, isDurableTask, registryPath } from "../../packages/scheduler/extensions/lib/task-registry.ts";
import { continuityId } from "../../lib/fresh.ts";
import { NEEDS_KINDS } from "../../lib/needs-card.ts";
import { cardsRequest, cardsUnsupported } from "../../lib/botsun-cards.ts";
import { ActivityTracker } from "../../lib/program-status.ts";
import { writeAtomic } from "../../lib/fs-util.ts";
import { LIST_CONFIG, needsConfig, safeGitArgs, safeGitEnv } from "../../lib/safe-git.ts";
import { oneLine, textOf as joinText } from "../../lib/text.ts";
import { validRecipient } from "./actions.mjs";
import { readImageSecret, signBodyHtml, signPrImages } from "./image-proxy.mjs";

export const PORT = Number(process.env.PI_CANVAS_PORT || 8790);
export const STATUS_MODEL = process.env.PI_CANVAS_MODEL || "github-copilot/claude-haiku-5.5";
const HERE = dirname(fileURLToPath(import.meta.url));
const DAEMON = join(HERE, "daemon.mjs");
const PAGE = join(HERE, "page.mjs");
/** Everything the page loads from /assets/ as code, hashed by daemonVersion(). */
const PAGE_MODULES = [PAGE, join(HERE, "render.mjs"), join(HERE, "nav.mjs"), join(HERE, "theme.mjs"), join(HERE, "meeting-feed.mjs"), join(HERE, "meeting-page.mjs"), join(HERE, "meetings-page.mjs")];

const MAX_BODY = 2 * 1024 * 1024;
const MAX_FILE = 20 * 1024 * 1024;
const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg"]);

export const canvasRoot = () => resolve(process.env.PI_CANVAS_ROOT || join(homedir(), ".pi", "canvas"));
export const pageUrl = (sessionId: string) => `http://127.0.0.1:${PORT}/s/${encodeURIComponent(sessionId)}`;

/**
 * The daemon's environment: what it reads (PI_CANVAS_*, the meeting and usage
 * paths) plus PATH, HOME and TMPDIR, not all of pi's (API keys and the like).
 */
const DAEMON_ENV = new Set(["PATH", "HOME", "TMPDIR", "PI_CODING_AGENT_DIR", "PI_MEETING_NOTES_FILE", "PI_MEETING_NOTES_DIR", "MEETING_CAPTURE_STATE_DIR", "MEETING_CAPTURE_DATA_DIR", "XDG_DATA_HOME", "BOTSUN_STATE_DIR"]);
export function daemonEnv(env: NodeJS.ProcessEnv, root: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined && (DAEMON_ENV.has(k) || k.startsWith("PI_CANVAS_"))) out[k] = v;
  out.PI_CANVAS_ROOT = root;
  return out;
}

/** The canvas root, made private (700) whether it is new or not. */
export function makeRoot(root = canvasRoot()): string {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  chmodSync(root, 0o700);
  return root;
}

let imageSecret = "";
const imageKey = () => (imageSecret ||= readImageSecret(makeRoot()));

type ImageSigner = ((html: string) => string) & { prImages?: (spec: Record<string, unknown>) => Record<string, string> | undefined };

/** Signs remote email and PR images for that session's page. */
export function imageSigner(sessionId: string): ImageSigner {
  return Object.assign((html: string) => (sessionId ? signBodyHtml(html, sessionId, imageKey) : html), {
    prImages: (spec: Record<string, unknown>) => signPrImages(spec, sessionId, imageKey),
  });
}

/**
 * The tmux pane pi runs in and its server's socket, for follow mode (the
 * daemon maps a pane to a session and back). Empty outside tmux or with
 * PI_CANVAS_TMUX=0. $TMUX is "<socket>,<server pid>,<session index>".
 */
export function tmuxMeta(env: NodeJS.ProcessEnv = process.env): { tmux?: { pane: string; socket: string } } {
  const pane = env.TMUX_PANE || "";
  const socket = (env.TMUX || "").split(",")[0] || "";
  if (env.PI_CANVAS_TMUX === "0" || !/^%\d{1,6}$/.test(pane) || !isAbsolute(socket)) return {};
  return { tmux: { pane, socket } };
}

// ── pure helpers (tested) ────────────────────────────────────────────────────

export function isSectionId(id: unknown): id is string {
  return typeof id === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(id);
}

export type Turn = {
  user: string;
  tools: { name: string; arg: string; error: boolean }[];
  files: string[];
  /** Every successful edit or write, in order, for the Files changed widget. */
  ops?: FileOp[];
  /** Image files the agent read this turn (screenshots it looked at). */
  images?: string[];
  /** Sections the main agent added or replaced with the canvas tool this turn. */
  canvasSections?: number;
  reply: string;
};

/** An edit or write; `id` is the tool call's, to merge calls seen live with those in the transcript. */
export type FileOp = { tool: "edit" | "write"; path: string; id?: string };

type Part = { type?: string; text?: string; name?: string; arguments?: Record<string, unknown> };
type NestedCall = { id?: string; name?: string; arguments?: Record<string, unknown>; status?: string };
type Entry = {
  type?: string;
  message?: { role?: string; content?: unknown; toolName?: string; isError?: boolean; toolCallId?: string; nestedCalls?: { calls?: NestedCall[] } };
};

/** A message's text parts, newline-joined and trimmed (lib/text.ts). */
const textOf = (content: unknown): string => joinText(content).trim();

/** The newest user prompt and everything after it on the branch. */
export function lastTurn(branch: unknown[]): Turn {
  const entries = (branch || []) as Entry[];
  let start = -1;
  for (let i = entries.length - 1; i >= 0; i--) {
    const m = entries[i]?.message;
    if (entries[i]?.type === "message" && m?.role === "user") {
      const t = textOf(m.content);
      // Messages injected by other agents are not the user's turn.
      if (t.startsWith("[cross-agent") || t.startsWith("[reply from")) continue;
      start = i;
      break;
    }
  }
  const turn: Turn = { user: "", tools: [], files: [], ops: [], images: [], reply: "" };
  if (start < 0) return turn;
  turn.user = textOf(entries[start]?.message?.content);
  const files = new Set<string>();
  const errored = new Set<string>();
  // Edits a codemode script made: not toolCall parts, only a record on the script's result
  // (arguments omitted when large; the live tool_result hook catches those).
  const nested: FileOp[] = [];
  for (const e of entries.slice(start + 1)) {
    const m = e?.message;
    if (e?.type !== "message" || !m) continue;
    if (m.role === "toolResult" && m.isError && m.toolCallId) errored.add(m.toolCallId);
    if (m.role !== "toolResult") continue;
    for (const c of m.nestedCalls?.calls ?? []) {
      const path = c?.arguments?.path;
      if ((c?.name === "edit" || c?.name === "write") && c.status === "ok" && typeof path === "string" && path) {
        nested.push({ tool: c.name, path, ...(c.id ? { id: c.id } : {}) });
      }
    }
  }
  for (const e of entries.slice(start + 1)) {
    const m = e?.message;
    if (e?.type !== "message" || m?.role !== "assistant" || !Array.isArray(m.content)) continue;
    for (const p of m.content as (Part & { id?: string })[]) {
      if (p?.type === "text" && p.text?.trim()) turn.reply = p.text.trim();
      if (p?.type !== "toolCall" || !p.name) continue;
      const a = p.arguments ?? {};
      // A canvas post reads as its kind and section id (a path alone would hide both).
      const arg =
        p.name === "canvas"
          ? canvasCallText(a)
          : (a.command ?? a.path ?? a.query ?? a.url ?? a.pattern ?? a.id ?? a.op ?? "");
      const failed = Boolean(p.id && errored.has(p.id));
      turn.tools.push({ name: p.name, arg: oneLine(arg, 160), error: failed });
      if ((p.name === "edit" || p.name === "write") && typeof a.path === "string") {
        files.add(a.path);
        if (!failed) turn.ops!.push({ tool: p.name, path: a.path, ...(p.id ? { id: p.id } : {}) });
      }
      if (p.name === "read" && !failed && typeof a.path === "string" && IMAGE_EXT.has(extname(a.path).toLowerCase()) && !turn.images!.includes(a.path)) turn.images!.push(a.path);
      if (p.name === "canvas" && !failed && !a.remove && !a.decided && a.answered == null) turn.canvasSections = (turn.canvasSections ?? 0) + 1;
    }
  }
  for (const op of nested) {
    files.add(op.path);
    turn.ops!.push(op);
  }
  turn.files = [...files];
  return turn;
}

/** The turn's ops plus edits seen live that the transcript missed (a nested call's omitted arguments). */
export function mergeOps(ops: FileOp[], live: FileOp[]): FileOp[] {
  const seen = new Set(ops.map((o) => o.id).filter(Boolean));
  return [...ops, ...live.filter((o) => !o.id || !seen.has(o.id))];
}

export const REPLY_MAX = 100_000;
export const REPLY_PROMPT_MAX = 2_000;

/** Where pi-uniichat publishes its live stats (same pi process). */
export const UNIICHAT_KEY = Symbol.for("pi-uniichat");

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const str = (v: unknown, max = 200) => (typeof v === "string" && v ? v.slice(0, max) : undefined);

/**
 * pi-uniichat's snapshot, cut to the fields the info panel shows and checked
 * for type, so a newer or odd version can't put anything else on disk.
 */
export function uniichatInfo(snap: unknown): Record<string, unknown> | undefined {
  if (!snap || typeof snap !== "object") return undefined;
  const s = snap as Record<string, unknown>;
  const out: Record<string, unknown> = { enabled: s.enabled === true };
  for (const k of ["messages", "logBytes", "viewLines", "viewBytes", "viewLowBytes", "viewHighBytes", "queued", "inFlight", "requests", "failures"]) {
    const v = num(s[k]);
    if (v !== undefined) out[k] = v;
  }
  const c = str(s.compactor);
  if (c) out.compactor = c;
  return out;
}

/**
 * The info panel's session facts: model, thinking level, context use, and the
 * branch's prompt count and cost. Pure, so it can be tested; `live` holds what
 * only pi knows right now.
 */
export function sessionInfo(
  branch: unknown[],
  live: { model?: { provider?: string; id?: string; name?: string; reasoning?: boolean; contextWindow?: number }; thinking?: string; usage?: { tokens: number | null; contextWindow: number; percent: number | null }; uniichat?: unknown },
): Record<string, unknown> {
  let prompts = 0;
  let replies = 0;
  let cost = 0;
  for (const e of (branch || []) as Entry[]) {
    const m = e?.type === "message" ? e.message : undefined;
    if (m?.role === "user") prompts++;
    if (m?.role !== "assistant") continue;
    replies++;
    const c = num((m as { usage?: { cost?: { total?: unknown } } }).usage?.cost?.total);
    if (c) cost += c;
  }
  const m = live.model;
  const u = live.usage;
  return {
    ...(m ? { model: { provider: str(m.provider), id: str(m.id), name: str(m.name), reasoning: m.reasoning === true } } : {}),
    ...(m?.reasoning && live.thinking ? { thinking: str(live.thinking, 20) } : {}),
    ...(u ? { context: { tokens: num(u.tokens) ?? null, window: num(u.contextWindow) || num(m?.contextWindow) || null, percent: num(u.percent) ?? null } } : {}),
    prompts,
    replies,
    cost: Math.round(cost * 10000) / 10000,
    ...("uniichat" in live ? { uniichat: uniichatInfo(live.uniichat) ?? null } : {}),
  };
}

/**
 * The Status card's "Last response": the text of the newest assistant message
 * that has any, and the user prompt it answered (the last one that wasn't
 * from another agent). Null before there is a reply.
 */
export function lastReply(branch: unknown[]): { prompt: string; text: string; next?: string[] } | null {
  const entries = (branch || []) as Entry[];
  for (let i = entries.length - 1; i >= 0; i--) {
    const m = entries[i]?.message;
    if (entries[i]?.type !== "message" || m?.role !== "assistant") continue;
    const text = textOf(m.content);
    if (!text) continue;
    let prompt = "";
    for (let j = i - 1; j >= 0; j--) {
      const u = entries[j]?.message;
      if (entries[j]?.type !== "message" || u?.role !== "user") continue;
      const t = textOf(u.content);
      if (t.startsWith("[cross-agent") || t.startsWith("[reply from")) continue;
      prompt = t;
      break;
    }
    return { prompt: prompt.slice(0, REPLY_PROMPT_MAX), text: withoutNextSteps(text).slice(0, REPLY_MAX), ...nextOf(text) };
  }
  return null;
}
const nextOf = (text: string) => {
  const next = nextSteps(text);
  return next.length ? { next } : {};
};

/**
 * The numbered options of a reply's closing "Next steps" block, as plain
 * text (the page sends one back when clicked). Empty when there is none.
 */
export function nextSteps(text: string): string[] {
  let cut = -1;
  for (const m of text.matchAll(/^[ \t]*(?:#{1,6}[ \t]+)?(?:\*\*|__)?next steps\b/gim)) cut = m.index;
  if (cut < 0) return [];
  const out: string[] = [];
  for (const line of text.slice(cut).split("\n").slice(1)) {
    const m = line.match(/^\s*\d+[.)]\s+(.+)$/)?.[1];
    if (m) out.push(m.trim().replace(/^\*\*(.+)\*\*$/, "$1").slice(0, 1000));
  }
  return out.slice(0, 6);
}

// ── talk-back: the page's messages ──

export type InboxMessage = { id: string; text: string; mode: "steer" | "followUp"; note?: boolean };
export const INBOX_ACKS = 10;

/**
 * Take the waiting messages in <dir>/inbox (written by the daemon's POST
 * /s/<id>/send), oldest first. Each file is removed before it is returned,
 * so a message goes out once even if two drains overlap. Bad files are dropped.
 */
export function claimInbox(dir: string): InboxMessage[] {
  const inbox = join(dir, "inbox");
  let names: string[];
  try {
    // Names are <ms><seq>-<hex>. The counter keeps same-millisecond writes oldest first.
    names = readdirSync(inbox).filter((n) => /^\d+-[a-f0-9]+\.json$/.test(n)).sort();
  } catch {
    return [];
  }
  const out: InboxMessage[] = [];
  for (const n of names) {
    const p = join(inbox, n);
    let raw = "";
    try {
      raw = readFileSync(p, "utf8");
      rmSync(p);
    } catch {
      continue; // another drain took it
    }
    try {
      const m = JSON.parse(raw);
      if (typeof m?.text !== "string" || !m.text.trim()) continue;
      out.push({ id: n.slice(0, -5), text: m.text.slice(0, 20_000), mode: m.mode === "followUp" ? "followUp" : "steer", ...(m.kind === "note" ? { note: true } : {}) });
    } catch {}
  }
  return out;
}

/** Record how messages went out in <dir>/inbox-ack.json, newest last, keeping the last few: the page turns "Sending…" into "Sent". */
export function ackInbox(dir: string, acks: { id: string; how: string }[], at = new Date().toISOString()) {
  const p = join(dir, "inbox-ack.json");
  const prev = readJson<{ acks?: unknown[] }>(p, {}).acks;
  const all = [...(Array.isArray(prev) ? prev : []), ...acks.map((a) => ({ ...a, at }))].slice(-INBOX_ACKS);
  writeAtomic(p, JSON.stringify({ acks: all }));
}

export type InboxSender = {
  sendMessage: (message: { customType: string; content: string; display: boolean }, options: { deliverAs: "nextTurn" }) => unknown;
  sendUserMessage: (text: string, options?: { deliverAs: "steer" | "followUp" }) => unknown;
};

export function drainReadyInbox(dir: string, pi: InboxSender, ctx: Pick<ExtensionContext, "isIdle" | "signal">, tracker: ActivityTracker, onSend?: (text: string) => void) {
  const idle = ctx.isIdle();
  if (tracker.isCompacting || (!idle && ctx.signal?.aborted !== false)) return;
  const msgs = claimInbox(dir);
  if (!msgs.length) return;
  const acks = deliverInbox(msgs, pi, idle, onSend);
  try { ackInbox(dir, acks); } catch {}
}

/** `onSend` hears each message of the reader's just before pi gets it. */
export function deliverInbox(msgs: InboxMessage[], pi: InboxSender, idle: boolean, onSend?: (text: string) => void): { id: string; how: string }[] {
  const acks: { id: string; how: string }[] = [];
  let started = false;
  for (const m of msgs) {
    const how = m.note ? "note" : idle && !started ? "prompt" : started ? "followUp" : m.mode;
    try {
      if (!m.note) onSend?.(m.text);
      if (m.note) pi.sendMessage({ customType: "canvas-action", content: m.text, display: true }, { deliverAs: "nextTurn" });
      else if (how === "prompt") pi.sendUserMessage(m.text);
      else pi.sendUserMessage(m.text, { deliverAs: how as "steer" | "followUp" });
      if (!m.note) started = true;
      acks.push({ id: m.id, how });
    } catch {
      acks.push({ id: m.id, how: "failed" });
    }
  }
  return acks;
}

/**
 * A reply without its closing "Next steps:" block (the status already shows
 * what's next): from the last line that starts with it (as a heading or in
 * bold too) to the end. Kept whole when that is all there is.
 */
export function withoutNextSteps(text: string): string {
  let cut = -1;
  for (const m of text.matchAll(/^[ \t]*(?:#{1,6}[ \t]+)?(?:\*\*|__)?next steps\b/gim)) cut = m.index;
  const head = cut > 0 ? text.slice(0, cut).trimEnd() : text;
  return head || text;
}

export type Status = {
  goal: string;
  now: string;
  done: string[];
  open: string[];
  next: string[];
  model?: string;
  at?: string;
  runs?: number;
};

/** Should this turn trigger a status run? Short tool-free chat does not. */
export function worthStatus(turn: Turn): boolean {
  return turn.tools.length > 0 || turn.reply.length >= 400;
}

export function turnDigest(
  turn: Turn,
  prev: Status | null,
  extra: { name?: string; cwd?: string; todo?: string[]; sections?: { id: string; title: string; kind?: string; by?: string }[] } = {},
): string {
  const lines: string[] = [];
  lines.push(`Previous status: ${prev ? JSON.stringify({ goal: prev.goal, now: prev.now, done: prev.done, open: prev.open, next: prev.next }) : "none"}`);
  if (extra.name || extra.cwd) lines.push(`Session: ${extra.name || "(unnamed)"} in ${extra.cwd || "?"}`);
  lines.push("", `User said:\n${turn.user.slice(0, 1500)}`);
  if (turn.tools.length) {
    lines.push("", `Tools run (${turn.tools.length}):`);
    for (const t of turn.tools.slice(-25)) lines.push(`- ${t.name}${t.arg ? `: ${t.arg}` : ""}${t.error ? " (failed)" : ""}`);
  }
  if (turn.files.length) lines.push("", `Files changed: ${turn.files.slice(0, 20).join(", ")}`);
  if (extra.todo?.length) lines.push("", "Open tasks:", ...extra.todo.slice(0, 10).map((t) => `- ${t}`));
  lines.push("", "Sections on the page:", ...(extra.sections?.length ? extra.sections.map((x) => `- ${x.id}: ${x.title}${x.kind ? ` [${x.kind}]` : ""}${x.by === "auto" ? " (yours)" : " (agent's)"}`) : ["- none"]));
  lines.push("", `Agent's final reply:\n${turn.reply.slice(0, 4000)}`);
  return lines.join("\n");
}

export const STATUS_PROMPT = [
  "You keep a coding-agent session's live web page: a terse status panel and reference sections.",
  "Given the previous status and the latest turn, reply with JSON only, no prose and no code fence:",
  '{"goal": string, "now": string, "done": string[], "open": string[], "next": string[], "section": null | {"id": string, "title": string, "markdown": string}}',
  "goal: the overall objective of the session in at most 15 words. Keep the previous goal unless the user clearly changed direction.",
  "now: what the agent just finished or is waiting on, at most 15 words.",
  "done: completed items, newest first, at most 6, merged with the previous list. Each at most 12 words.",
  "open: questions or decisions waiting on the user, at most 4. Drop ones that were answered.",
  "next: at most 3 likely next actions.",
  "section: when the turn produced reference material worth keeping in view, such as a comparison or table, a state or option matrix, a set of commands, or a short design summary, return it as GitHub markdown (tables and ```mermaid fences allowed), at most 2500 characters, with a short title and a lowercase-slug id. To revise one of your own sections, reuse its id. Never copy an agent's section, or restate one on the same topic in another form. Otherwise null; most turns are null.",
  "Plain text in status fields, no markdown. Never include secrets, tokens, passwords or keys anywhere.",
].join("\n");

export type Extras = { section: { id: string; title: string; markdown: string } | null };

/** The sections the canvas writes itself: the side cards (WIDGETS) and the Running card (PINNED). */
export const WIDGETS = new Set(["auto-jobs", "auto-tasks", "auto-agents", "auto-files", "auto-screenshots"]);
// Kept out of Haiku's view and its trimming: the side cards and the Running card.
export const PINNED = new Set([...WIDGETS, "auto-running"]);

/** The section a status reply may carry. Section ids get an auto- prefix. */
export function parseExtras(text: string): Extras {
  const out: Extras = { section: null };
  const raw = String(text || "").replace(/^```(?:json)?\s*|\s*```$/g, "");
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return out;
  let v: Record<string, unknown>;
  try {
    v = JSON.parse(raw.slice(start, end + 1));
  } catch {
    return out;
  }
  const sec = v.section as Record<string, unknown> | null;
  if (sec && typeof sec === "object" && typeof sec.markdown === "string" && sec.markdown.trim()) {
    const slug = String(sec.id || sec.title || "notes").toLowerCase().replace(/^auto-/, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 50) || "notes";
    const id = `auto-${slug}`;
    // A pinned or widget id is the canvas's own card (auto-files, auto-screenshots,
    // auto-running…): a status reply never rewrites the body underneath it.
    if (PINNED.has(id) || WIDGETS.has(id)) return out;
    out.section = { id, title: oneLine(sec.title || slug, 80), markdown: sec.markdown.slice(0, 6000) };
  }
  return out;
}

const norm = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

export type FileStat = { edits: number; writes: number; at: string };

/** Fold this turn's edits and writes into the running per-file tally. */
export function tallyFiles(prev: Record<string, FileStat>, ops: { tool: "edit" | "write"; path: string }[], cwd: string, at = new Date().toISOString()) {
  const next = { ...prev };
  for (const op of ops) {
    const abs = isAbsolute(op.path) ? op.path : resolve(cwd, op.path);
    const cur = next[abs] ?? { edits: 0, writes: 0, at };
    next[abs] = { edits: cur.edits + (op.tool === "edit" ? 1 : 0), writes: cur.writes + (op.tool === "write" ? 1 : 0), at };
  }
  return next;
}

const clockTime = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
/**
 * A time the page shows as "4m ago" within the last 18 h (and keeps current);
 * older ones keep this text: the clock time today, else the date and time.
 */
export function relTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const abs = d.toDateString() === new Date().toDateString() ? clockTime(iso) : `${d.toLocaleDateString([], { month: "short", day: "numeric" })} ${clockTime(iso)}`;
  return `<time class="rel" datetime="${d.toISOString()}">${abs}</time>`;
}

/** A path as the page shows it: relative to the session's folder, else ~/…. */
export function displayPath(abs: string, cwd: string): string {
  const home = homedir();
  return abs.startsWith(`${cwd}/`) ? abs.slice(cwd.length + 1) : abs.startsWith(`${home}/`) ? `~/${abs.slice(home.length + 1)}` : abs;
}

// ── diffs: what the session changed in each file it edited or wrote ─────────────
// Before the first edit or write to a file, its contents are copied to
// base-<id> (none for a new file). After each turn, diff-<id>.patch holds the
// change from that base to the file as it is now.

/**
 * One tracked file's diff. mtimeMs/size are the file's stamp at its last diff,
 * so a settle only re-diffs what changed since (an old entry has neither and is
 * re-diffed once); mtimeMs is null when the file was gone at that diff.
 */
export type DiffEntry = { base: string | null; patch: string; skip?: string; adds?: number; dels?: number; mtimeMs?: number | null; size?: number | null };
const MAX_BASE = 1024 * 1024;
const MAX_PATCH = 512 * 1024;

/**
 * Files whose contents never get copied onto the page: by name (a key, `.env`, a
 * token file, pi's own `auth.json`) or by the folder they sit in (a home's
 * folders for keys, docker, gh, gcloud and pi's agent dir). The whole path is
 * lower-cased first: a case-insensitive volume — the default on a Mac — answers
 * `~/.SSH/config` with the same file as `~/.ssh/config`.
 */
export function isSensitivePath(p: string): boolean {
  const lower = p.toLowerCase();
  const name = basename(lower);
  return (
    /^\.env(\..*)?$|^\.netrc$|^\.npmrc$|^auth\.json$|\.(pem|key|p12|pfx|jks|keystore|kdbx)$|^id_(rsa|dsa|ecdsa|ed25519)/.test(name) ||
    /(^|[._-])(secrets?|credentials?|passwords?|passwd|tokens?|api[_-]?keys?)([._-]|$)/.test(name) ||
    /(^|\/)\.(ssh|aws|gnupg|kube|docker)\//.test(lower) ||
    /(^|\/)\.(config\/(gh|gcloud)|pi\/agent)\//.test(lower)
  );
}

/** A file opened once for a diff or a copy: the descriptor to read from, or why it gets none. */
export type PageFile = { fd: number; size: number; mtimeMs: number } | { skip: string };

function skipPageFile(fd: number, skip: string): PageFile {
  closeSync(fd);
  return { skip };
}

/**
 * Open a file and judge that descriptor rather than its path, so what is
 * diffed or copied is exactly what was checked. The path and where it really
 * leads are both judged (a link's own name says nothing), the real target is
 * opened with O_NOFOLLOW, and the descriptor has to be the file the path names
 * now: a link swapped in between the check and the open is another inode, so it
 * is skipped rather than read. A file with more than one link is refused as a
 * "hard link": a hard link to ~/.ssh/id_ed25519 has an ordinary path of its
 * own, which realpath can't tell from its twin's. The caller closes the fd.
 *
 * skip "" means there is nothing to read (a missing file: missing is a new file).
 *
 * A folder partway down the path is guarded too, since O_NOFOLLOW sees only the
 * last part: the path is realpath'd again after the open and has to lead where it
 * led before. It is compared with the target opened, so a swap to a sensitive
 * folder (through a link as `proj/sub`) is refused, and a swap back and forth in
 * that window is what neither check can see (Node has no `openat`).
 *
 * A skip of "changed" (the inode under the path moved between the open and the
 * check, as an editor's save-by-rename does) is tried once more at once, and a
 * later settle may try it again (see RETRY_SKIP).
 *
 * resolvePath is injected in tests: the swap the inode check refuses can't be
 * timed from outside.
 */
export function openPageFile(p: string, resolvePath: (p: string) => string = realpathSync): PageFile {
  const first = openPageFileOnce(p, resolvePath);
  return "skip" in first && first.skip === "changed" ? openPageFileOnce(p, resolvePath) : first;
}

/** Skip reasons a later read may cure: a file mid-save, or one that was busy. */
const RETRY_SKIP = new Set(["changed", "unreadable"]);

function openPageFileOnce(p: string, resolvePath: (p: string) => string): PageFile {
  if (isSensitiveFile(p)) return { skip: "sensitive" };
  let r: string;
  try {
    r = resolvePath(p);
  } catch (err) {
    return { skip: (err as { code?: string }).code === "ENOENT" ? "" : "unreadable" };
  }
  // Judged again on the path actually opened: the link may have moved since.
  if (isSensitivePath(r)) return { skip: "sensitive" };
  let fd: number;
  try {
    // O_NOFOLLOW: r is the target realpath named, so a link put in its place
    // since is refused, not followed. O_NONBLOCK keeps a FIFO named like a
    // source file from holding pi.
    fd = openSync(r, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
  } catch (err) {
    return { skip: (err as { code?: string }).code === "ENOENT" ? "" : "unreadable" };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return skipPageFile(fd, "not a file");
    if (st.nlink > 1) return skipPageFile(fd, "hard link");
    // The descriptor is the file p names now, not one a swap left behind it.
    const named = statSync(p);
    if (named.dev !== st.dev || named.ino !== st.ino) return skipPageFile(fd, "changed");
    // And the path still leads where it led before the open: a folder partway down
    // it (proj/sub → ~/.ssh) swapped in since is past what O_NOFOLLOW guards.
    let again: string;
    try {
      again = resolvePath(p);
    } catch {
      return skipPageFile(fd, "changed");
    }
    if (again !== r) return skipPageFile(fd, isSensitivePath(again) ? "sensitive" : "changed");
    if (st.size > MAX_BASE) return skipPageFile(fd, "too large");
    const head = Buffer.alloc(Math.min(8192, st.size));
    // A read at offset 0, so the descriptor still reads from the start.
    const n = head.length ? readSync(fd, head, 0, head.length, 0) : 0;
    if (head.subarray(0, n).includes(0)) return skipPageFile(fd, "binary");
    return { fd, size: st.size, mtimeMs: st.mtimeMs };
  } catch {
    return skipPageFile(fd, "unreadable");
  }
}

/**
 * A page file's bytes, as its fstat measured them: exactly that many, so a file
 * that grew after the checks can't be read past the limit (a short one stops).
 * Exported for tests.
 */
export function readPageFile(fd: number, size: number): Buffer {
  const len = Math.min(size, MAX_BASE);
  const buf = Buffer.alloc(len);
  let n = 0;
  while (n < len) {
    const got = readSync(fd, buf, n, len - n, n);
    if (!got) break;
    n += got;
  }
  return n === len ? buf : buf.subarray(0, n);
}

/** Why a file gets no diff, or "" when it can have one (a missing file is new). */
export function diffSkipReason(p: string): string {
  const f = openPageFile(p);
  if (!("fd" in f)) return f.skip;
  closeSync(f.fd);
  return "";
}

/**
 * Whether a path is sensitive, or points at something that is: a symlink's own
 * name says nothing, so notes.txt → ~/.ssh/id_ed25519 is judged by its target.
 */
export function isSensitiveFile(p: string): boolean {
  if (isSensitivePath(p)) return true;
  try {
    return isSensitivePath(realpathSync(p));
  } catch {
    return false; // gone (or a loop): it has no contents to leak
  }
}

/** Two files by absolute path. Run from "/" (NO_REPO), so no repo's config or attributes apply. */
const DIFF_ARGS = (a: string, b: string) => safeGitArgs(["diff", "--no-index", "--no-color", "-U3", "--", resolve(a), resolve(b)], "");
const NO_REPO = () => ({ cwd: "/", env: safeGitEnv() });
const MAX_DIFF = 32 * 1024 * 1024;

/** git diff's output as the page's patch: from the first hunk, under the display path. */
function patchText(out: string, a: string, b: string, label: string): { patch: string; adds: number; dels: number } {
  const at = out.search(/^@@/m);
  const body = at < 0 ? "" : out.slice(at);
  let adds = 0;
  let dels = 0;
  for (const l of body.split("\n")) {
    if (l.startsWith("+")) adds++;
    else if (l.startsWith("-")) dels++;
  }
  let patch = body ? `--- ${a === "/dev/null" ? a : `a/${label}`}\n+++ ${b === "/dev/null" ? b : `b/${label}`}\n${body}` : "";
  if (patch.length > MAX_PATCH) patch = `${patch.slice(0, MAX_PATCH)}\n\\ diff cut at ${MAX_PATCH / 1024} KB\n`;
  return { patch, adds, dels };
}

/**
 * A unified diff from base (null: nothing) to the file now, under the display
 * path. Blocks until git is done: updateWidgets uses makePatchAsync instead.
 */
export function makePatch(basePath: string | null, cur: string, label: string): { patch: string; adds: number; dels: number } {
  const a = basePath ?? "/dev/null";
  const b = existsSync(cur) ? cur : "/dev/null";
  if (a === "/dev/null" && b === "/dev/null") return { patch: "", adds: 0, dels: 0 };
  const r = spawnSync("git", DIFF_ARGS(a, b), { ...NO_REPO(), encoding: "utf8", maxBuffer: MAX_DIFF });
  if (r.status !== 0 && r.status !== 1) throw new Error(r.stderr || "git diff failed");
  return patchText(r.stdout || "", a, b, label);
}

/** The same patch off the event loop (execFile), so a settle never blocks it. */
function makePatchAsync(basePath: string | null, cur: string, label: string): Promise<{ patch: string; adds: number; dels: number }> {
  const a = basePath ?? "/dev/null";
  const b = existsSync(cur) ? cur : "/dev/null";
  if (a === "/dev/null" && b === "/dev/null") return Promise.resolve({ patch: "", adds: 0, dels: 0 });
  return new Promise((done, fail) => {
    // A timeout too: a FIFO or a huge file swapped in over a tracked one would
    // otherwise hold this git (and its slot in the pool) until it finishes.
    execFile("git", DIFF_ARGS(a, b), { ...NO_REPO(), encoding: "utf8", maxBuffer: MAX_DIFF, timeout: 30_000, killSignal: "SIGKILL" }, (err, stdout) => {
      // git diff --no-index exits 1 when the two files differ, which is the usual case.
      if (err && (err as { code?: unknown }).code !== 1) return fail(err);
      try {
        done(patchText(String(stdout ?? ""), a, b, label));
      } catch (error) {
        fail(error);
      }
    });
  });
}

/** git diff spawns in flight at once while re-diffing tracked files. */
const PATCH_POOL = 4;

/** At most n at a time, results in input order. */
async function mapPool<T, R>(items: T[], n: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    for (let i = next++; i < items.length; i = next++) out[i] = await fn(items[i]!);
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
  return out;
}

// ── the diff kind ────────────────────────────────────────────────────────────

/** A plain ref, "staged", or a range; never starts with "-", so never reads as an option. */
const DIFF_REF = /^(staged|[A-Za-z0-9_][A-Za-z0-9._/@^~{}:-]*(\.\.\.?[A-Za-z0-9_][A-Za-z0-9._/@^~{}:-]*)?)$/;

/** Drop the files of a git patch whose paths look like they hold secrets. */
export function dropSensitive(patch: string): { patch: string; dropped: string[] } {
  const dropped: string[] = [];
  const parts = patch.split(/^(?=diff --git )/m).filter((part) => {
    const m = part.match(/^diff --git a\/(.+?) b\/(.+)$/m);
    if (!m || !(isSensitivePath(m[1] ?? "") || isSensitivePath(m[2] ?? ""))) return true;
    dropped.push(m[2] ?? "");
    return false;
  });
  return { patch: parts.join(""), dropped };
}

/** git in dir with nothing its config names able to run (lib/safe-git.ts). */
function gitIn(dir: string, args: string[]) {
  const run = (argv: string[]) => spawnSync("git", ["-C", dir, "-c", "core.quotepath=off", ...argv], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: safeGitEnv() });
  if (!needsConfig(args)) return run(safeGitArgs(args));
  const config = run(LIST_CONFIG);
  return config.status === 0 ? run(safeGitArgs(args, config.stdout)) : config;
}

/**
 * git diff in repo against ref (HEAD by default; "staged" for the index; a
 * commit or a range), limited to paths. A path git doesn't track shows as a new
 * file. Secret-looking files are dropped and listed.
 */
export function gitDiff(repo: string, ref = "HEAD", paths: string[] = []): { patch: string; dropped: string[] } {
  if (!DIFF_REF.test(ref)) throw new Error(`ref "${ref}" is not a plain ref, a range or "staged"`);
  const top = gitIn(repo, ["rev-parse", "--show-toplevel"]);
  if (top.status !== 0) throw new Error(`${repo} is not inside a git repository`);
  const root = top.stdout.trim();
  const abs = paths.map((p) => (isAbsolute(p) ? p : resolve(repo, p)));
  const r = gitIn(root, ["diff", "--no-color", "-M", ...(ref === "staged" ? ["--cached"] : [ref]), "--", ...abs]);
  if (r.status !== 0) throw new Error((r.stderr || "git diff failed").trim());
  let patch = r.stdout;
  if (ref !== "staged" && !ref.includes("..")) {
    for (const p of abs) {
      try {
        if (!statSync(p).isFile()) continue;
      } catch {
        continue;
      }
      if (gitIn(root, ["ls-files", "--error-unmatch", "--", p]).status === 0) continue;
      // relative to the real path: git's toplevel has symlinks resolved (/var → /private/var).
      const n = gitIn(root, ["diff", "--no-index", "--no-color", "--", "/dev/null", relative(root, realpathSync(p))]);
      if (n.status === 1) patch += n.stdout;
    }
  }
  return dropSensitive(patch);
}

/** A changed file's name in the session folder: the first 12 hex of sha1(path). */
export const fileId = (abs: string) => createHash("sha1").update(abs).digest("hex").slice(0, 12);

/** A copy of a changed file as it is now, for the page's File tab, or why there is none. */
export type CopyEntry = { file: string; mtimeMs: number; size: number } | { skip: string };

/**
 * Bring the copies in d up to date with the files at paths: copy any that are
 * new or changed since last time, drop any now deleted or unfit (sensitive,
 * a hard link, binary, over 1 MB, not a file).
 */
export function syncCopies(d: string, paths: string[], prev: Record<string, CopyEntry>): Record<string, CopyEntry> {
  const next = { ...prev };
  for (const abs of paths) {
    const file = `cur-${fileId(abs)}.txt`;
    // One descriptor, checked then read (and only the bytes it measured): a link
    // swapped in between gets nothing copied.
    const src = openPageFile(abs);
    if ("skip" in src) {
      rmSync(join(d, file), { force: true });
      next[abs] = { skip: src.skip || "deleted" };
      continue;
    }
    const was = prev[abs];
    if (was && "file" in was && was.mtimeMs === src.mtimeMs && was.size === src.size && existsSync(join(d, file))) {
      closeSync(src.fd);
      continue;
    }
    try {
      writeAtomic(join(d, file), readPageFile(src.fd, src.size));
      next[abs] = { file, mtimeMs: src.mtimeMs, size: src.size };
    } catch {
      next[abs] = { skip: "unreadable" };
    } finally {
      closeSync(src.fd);
    }
  }
  return next;
}

/**
 * Before the first edit or write to a file, keep what it held so the page can
 * diff it. An entry a later read can cure (RETRY_SKIP) is judged again; every
 * other entry, once made, stands.
 */
export function snapshotBase(d: string, abs: string) {
  const idxPath = join(d, "auto-diffs.json");
  const idx = readJson<Record<string, DiffEntry>>(idxPath, {});
  const had = idx[abs];
  if (had && !RETRY_SKIP.has(had.skip ?? "")) return;
  const id = fileId(abs);
  // The same descriptor the checks ran on is the one copied, and only the
  // bytes its fstat measured (see openPageFile, readPageFile).
  const src = openPageFile(abs);
  let base: string | null = null;
  let skip = "";
  if ("fd" in src) {
    base = `base-${id}`;
    try {
      writeAtomic(join(d, base), readPageFile(src.fd, src.size));
    } finally {
      closeSync(src.fd);
    }
  } else {
    skip = src.skip;
  }
  idx[abs] = { base, patch: `diff-${id}.patch`, ...(skip ? { skip } : {}) };
  writeAtomic(idxPath, JSON.stringify(idx, null, 2));
}

/** The fields a settle measured for one entry; a null skip means it is no longer skipped. */
type DiffUpdate = { adds?: number; dels?: number; mtimeMs?: number | null; size?: number | null; skip?: string | null };

/**
 * Files changed' bookkeeping: bring the copies in d up to date with the files at
 * paths, then re-diff the ones that changed since their last diff from the copies
 * pi wrote — never from the live path, which a link swapped in since may point
 * anywhere. Returns the index and the copies the card is built from.
 */
export async function refreshFiles(d: string, files: Record<string, FileStat>, touched: Set<string>, cwd: string): Promise<{ diffs: Record<string, DiffEntry>; copies: Record<string, CopyEntry> }> {
  // The copies come first: a diff compares the base with what pi copied, so a link
  // put in the file's place after the copy can't be what the patch shows.
  const copiesPath = join(d, "auto-copies.json");
  const copies = syncCopies(d, Object.keys(files), readJson<Record<string, CopyEntry>>(copiesPath, {}));
  writeAtomicIfChanged(copiesPath, JSON.stringify(copies, null, 2));
  const idxPath = join(d, "auto-diffs.json");
  const idx = readJson<Record<string, DiffEntry>>(idxPath, {});
  // A file is re-diffed when this turn touched it or its (mtimeMs, size) moved, or
  // when its skip is one a later read may cure. Everything else keeps the patch it
  // already has: the old cost was a git spawn per tracked file on every settle, and
  // a rewrite of every patch.
  const stale = Object.keys(files).filter((abs) => {
    const e = idx[abs];
    if (!e) return false;
    if (e.skip) return RETRY_SKIP.has(e.skip) && (e.base !== null || e.mtimeMs !== undefined);
    if (touched.has(abs) || e.mtimeMs === undefined) return true;
    let st;
    try {
      st = statSync(abs);
    } catch {}
    return e.mtimeMs !== (st ? st.mtimeMs : null) || e.size !== (st ? st.size : null);
  });
  // Stat before diffing: a file that changes mid-diff gets caught next time.
  const stamps = stale.map((abs) => {
    try {
      const st = statSync(abs);
      return { mtimeMs: st.mtimeMs as number | null, size: st.size as number | null };
    } catch {
      return { mtimeMs: null, size: null };
    }
  });
  const patches = await mapPool(stale, PATCH_POOL, async (abs) => {
    const e = idx[abs]!;
    const c = copies[abs];
    const copied = c && "file" in c ? join(d, c.file) : "";
    // A deleted file is its base alone: there is nothing live to read, and the
    // base is a copy pi wrote.
    if (!copied && !(c && "skip" in c && c.skip === "deleted")) return { patch: "", adds: 0, dels: 0 };
    try {
      return await makePatchAsync(e.base ? join(d, e.base) : null, copied || join(d, `cur-${fileId(abs)}.txt`), displayPath(abs, cwd));
    } catch {
      return null;
    }
  });
  // Only what this pass measured: the merge below copies these fields and nothing else.
  const updates: Record<string, DiffUpdate> = {};
  stale.forEach((abs, i) => {
    const p = patches[i];
    const c = copies[abs];
    // Nothing of the file went into a copy (a key, a hard link, a binary), so
    // nothing goes into a patch: an old one is emptied, not left standing.
    const skipped = c && "skip" in c && c.skip !== "deleted" ? c.skip : null;
    if (skipped) {
      writeAtomicIfChanged(join(d, idx[abs]!.patch), "");
      updates[abs] = { adds: 0, dels: 0, skip: skipped, ...stamps[i] };
      return;
    }
    if (!p) {
      // A diff that failed (over git's buffer cap, a base the prune took) keeps its old patch,
      // but records the stamp too, so the next settle doesn't spawn git for it again unchanged.
      updates[abs] = { ...stamps[i] };
      return;
    }
    writeAtomicIfChanged(join(d, idx[abs]!.patch), p.patch);
    updates[abs] = { adds: p.adds, dels: p.dels, skip: null, ...stamps[i] };
  });
  // The card is built from the freshest read, so an entry snapshotBase added during the
  // diffs shows now rather than at the next settle.
  let latest = idx;
  if (Object.keys(updates).length) {
    // Read it again: a tool_call during the diffs may have added an entry, and the prune may
    // have dropped one. Only the fields this pass measured go in, and only into entries
    // still there: never a fresher base/patch, and never one someone deleted (its base is
    // gone, so its diff would fail from then on).
    latest = readJson<Record<string, DiffEntry>>(idxPath, {});
    for (const [abs, u] of Object.entries(updates)) {
      const cur = latest[abs];
      if (!cur) continue;
      const next: DiffEntry = { ...cur };
      if (u.adds !== undefined) next.adds = u.adds;
      if (u.dels !== undefined) next.dels = u.dels;
      if (u.mtimeMs !== undefined) next.mtimeMs = u.mtimeMs;
      if (u.size !== undefined) next.size = u.size;
      if (u.skip === null) delete next.skip;
      else if (u.skip !== undefined) next.skip = u.skip;
      latest[abs] = next;
    }
    writeAtomicIfChanged(idxPath, JSON.stringify(latest, null, 2));
  }
  return { diffs: latest, copies };
}

/** Whether text reads as a unified diff at all. */
export const looksLikeDiff = (text: string) => /^(@@ -\d|diff --git |Binary files )/m.test(text);

export function filesMarkdown(
  files: Record<string, FileStat>,
  cwd: string,
  max = 40,
  links: { diffs: Record<string, DiffEntry>; copies?: Record<string, CopyEntry>; sessionId: string } = { diffs: {}, sessionId: "" },
): string {
  const rows = Object.entries(files).sort((a, b) => b[1].at.localeCompare(a[1].at));
  const what = (f: FileStat) => [f.writes ? (f.writes === 1 ? "written" : `written ${f.writes}×`) : "", f.edits ? `${f.edits} edit${f.edits === 1 ? "" : "s"}` : ""].filter(Boolean).join(", ");
  const cell = (abs: string) => {
    const code = `\`${displayPath(abs, cwd).replace(/\|/g, "\\|")}\``;
    const e = links.diffs[abs];
    const c = links.copies?.[abs];
    const hasDiff = !!e && !e.skip && e.adds !== undefined;
    const copy = c && "file" in c ? c.file : "";
    if (!hasDiff && !copy) return code;
    // The link names one file; "#diff" on a copy's link tells the page a diff exists too.
    const f = (name: string) => `/s/${encodeURIComponent(links.sessionId)}/f/${encodeURIComponent(name)}`;
    return `[${code}](${copy ? f(copy) + (hasDiff ? "#diff" : "") : f(e!.patch)})`;
  };
  const delta = (abs: string) => {
    const e = links.diffs[abs];
    if (e?.skip) return ` · no diff (${e.skip})`;
    return e?.adds === undefined ? "" : ` · +${e.adds}\u00a0−${e.dels}`;
  };
  const lines = ["| File | Changes | Last |", "|---|---|---|", ...rows.slice(0, max).map(([abs, f]) => `| ${cell(abs)} | ${what(f)}${delta(abs)} | ${relTime(f.at)} |`)];
  if (rows.length > max) lines.push("", `…and ${rows.length - max} more`);
  return lines.join("\n");
}

export type Shot = { file: string; name: string; at: string };

export function shotsMarkdown(shots: Shot[], sessionId: string): string {
  const src = (f: string) => `/s/${encodeURIComponent(sessionId)}/f/${encodeURIComponent(f)}`;
  const esc = (t: string) => t.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
  return `<div class="gallery">${shots.map((x) => `<figure><a href="${src(x.file)}"><img src="${src(x.file)}" alt="${esc(x.name)}" loading="lazy" decoding="async"></a><figcaption>${esc(x.name)} · ${relTime(x.at)}</figcaption></figure>`).join("")}</div>`;
}

// ── Running: a live card for long bash commands ──

/** The last n lines of text. */
export function tailLines(text: string, n: number): string {
  const lines = String(text ?? "").split("\n");
  return lines.length > n ? lines.slice(-n).join("\n") : lines.join("\n");
}

/** pi's bash result ends with "Command exited with code N" on failure; split that off as the exit code. */
export function bashExit(text: string, isError: boolean): { output: string; exit: number | undefined } {
  const m = /\n*Command exited with code (\d+)\s*$/.exec(text);
  if (m) return { output: text.slice(0, m.index), exit: Number(m[1]) };
  // A timeout or abort has no code; a success has none either.
  return { output: text, exit: isError ? undefined : 0 };
}

/** Commands whose output is likely secret never stream to the page. */
export function streamable(command: string): boolean {
  return !/\b(op\s+(read|inject|run|item\s+get|signin)|security\s+find-(generic|internet)-password|printenv|gh\s+auth\s+token|aws\s+(configure\s+get|sts\s+get-session-token)|vault\s+(read|kv\s+get)|kubectl\s+get\s+secrets?)\b|(^|[;&|]\s*)env\s*($|[;&|])/.test(command);
}

/** A job as bg.ts reports it on `bg:jobs`. */
export type BgJob = { meta?: { kind?: string; host?: string; repo?: string; pr?: number }; id: string; name: string; title?: string; command: string; cwd?: string; logPath: string; startedAt: number; endedAt?: number; exitCode?: number | null; signal?: string | null; killedByUser?: boolean };

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
/** The last n lines of a log as plain text: colours dropped, and a line redrawn with \r (a progress bar) keeps only its last state. */
export function logTail(text: string, n = 20): string {
  const lines = text
    .replace(ANSI, "")
    .split("\n")
    .map((l) => l.split("\r").filter(Boolean).pop() ?? "");
  while (lines.length && !lines[lines.length - 1]?.trim()) lines.pop();
  return lines.slice(-n).join("\n");
}

/**
 * A scheduled task as the Background jobs card shows it: what, when, and how
 * the last run went. Never its prompt (only a short label), deliver command,
 * cwd, model, env, runner pid/host, or run output.
 *
 * scope: whose it is. "session" for this session's own timers (session-scheduler's, and a
 * durable task this session created: its createdBySession), "host" for a durable task that runs
 * on this Mac on its own. Botsun's info sheet groups by it.
 *
 * since: when the current run started (a durable task's runningSince), for a running clock;
 * null when it isn't running and for session-scheduler timers.
 *
 * runId: the running durable run's id (its runningSince in ms, as a string), null otherwise. Botsun
 * builds the run's output log from id + runId (scheduler/runs/<id>/<runId>.log) to tail it: no
 * path ever goes in the feed.
 */
export type ScheduledView = {
  id: string;
  name: string;
  kind: "once" | "interval" | "daily" | "cron";
  every: string;
  next: string | null;
  last: string | null;
  status: "armed" | "paused" | "running" | "ok" | "error" | "timeout" | "skipped" | "stopped";
  source: "session" | "agent" | "durable";
  scope: "session" | "host";
  since: string | null;
  runId: string | null;
};
export const MAX_SCHEDULED = 20;
const SCHED_KINDS = new Set(["once", "interval", "daily", "cron"]);
const SCHED_STATUSES = new Set(["armed", "paused", "running", "ok", "error", "timeout", "skipped", "stopped"]);
const isoOrNull = (v: unknown) => (typeof v === "string" && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : null);
const msIso = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? new Date(v).toISOString() : null);

/** session-scheduler's `scheduler:tasks` views, re-checked field by field (only the contract's fields pass). */
export function sessionViews(list: unknown): ScheduledView[] {
  if (!Array.isArray(list)) return [];
  const out: ScheduledView[] = [];
  for (const t of list as Record<string, unknown>[]) {
    if (!t || typeof t !== "object" || typeof t.id !== "string" || !SCHED_KINDS.has(t.kind as string)) continue;
    const name = typeof t.name === "string" ? taskLabel(t.name, "") : "";
    out.push({
      id: t.id.slice(0, 32),
      name,
      kind: t.kind as ScheduledView["kind"],
      every: typeof t.every === "string" ? t.every.slice(0, 60) : String(t.kind),
      next: isoOrNull(t.next),
      last: isoOrNull(t.last),
      status: t.status === "paused" ? "paused" : "armed",
      source: t.source === "agent" ? "agent" : "session",
      scope: "session",
      since: null,
      runId: null,
    });
  }
  return out;
}

/**
 * Every durable /schedule task on this Mac, as views, whatever its cwd: Botsun's "On this Mac"
 * shows memory-review, nightly-backup and the like in every session. A task whose createdBySession
 * is sessionId is this session's (scope "session"); every other is "host". After /fork the new
 * session has a new id, so a task its parent created shows as "host" there. A claim whose runner
 * is gone (or that outlived its timeout by CLAIM_STALE_MS) is not a run: such a task shows its
 * last status with since and runId null, so no clock ticks for a run that died.
 */
export function durableViews(tasks: unknown, sessionId = "", now = Date.now()): ScheduledView[] {
  if (!Array.isArray(tasks)) return [];
  const out: ScheduledView[] = [];
  for (const t of tasks) {
    if (!isDurableTask(t)) continue;
    const running = t.runningSince !== undefined && !isClaimStale(t, now);
    const status: ScheduledView["status"] = running ? "running" : t.paused ? "paused" : t.lastStatus && SCHED_STATUSES.has(t.lastStatus) ? t.lastStatus : "armed";
    // One task with an odd field (a non-string name, a time out of range) is skipped, not the list.
    try {
      out.push({
        id: t.id,
        name: taskLabel(typeof t.name === "string" ? t.name : undefined, t.prompt, TASK_LABEL_MAX),
        kind: t.kind,
        every: describeSchedule(t).slice(0, 60),
        next: t.paused ? null : msIso(t.nextRunAt),
        last: msIso(t.lastRunAt),
        status,
        source: "durable",
        scope: sessionId && (t as { createdBySession?: unknown }).createdBySession === sessionId ? "session" : "host",
        since: running ? msIso(t.runningSince) : null,
        runId: running && typeof t.runningSince === "number" && Number.isSafeInteger(t.runningSince) && t.runningSince > 0 ? String(t.runningSince) : null,
      });
    } catch {
      continue;
    }
  }
  return out;
}

/** Durable views straight from the registry file; [] when it is missing or unreadable. Read-only, no lock. */
export function readDurableViews(path = registryPath(), sessionId = "", now = Date.now()): ScheduledView[] {
  try {
    return durableViews((JSON.parse(readFileSync(path, "utf8")) as { tasks?: unknown } | null)?.tasks, sessionId, now);
  } catch {
    return [];
  }
}

/** Soonest next first, then any with no next time, paused last; at most MAX_SCHEDULED. */
export function scheduledSpec(views: ScheduledView[]): ScheduledView[] {
  const key = (v: ScheduledView) => (v.status === "paused" ? Infinity : v.next ? Date.parse(v.next) : Number.MAX_VALUE);
  return [...views].sort((a, b) => key(a) - key(b) || a.name.localeCompare(b.name)).slice(0, MAX_SCHEDULED);
}

/** The Background jobs card body, or null when it has neither a job nor a scheduled task (the card goes). */
export function jobsCard(jobs: BgJob[], scheduled: ScheduledView[], read: (path: string) => string | null): string | null {
  if (!jobs.length && !scheduled.length) return null;
  return JSON.stringify(jobsSpec(jobs, read, 200, scheduled), null, 2);
}

/** The Background jobs card: running jobs first (oldest first), then finished ones (newest first); then scheduled tasks. */
export function jobsSpec(jobs: BgJob[], read: (path: string) => string | null, lines = 200, scheduled: ScheduledView[] = []) {
  const iso = (ms?: number) => (typeof ms === "number" ? new Date(ms).toISOString() : null);
  const live = (j: BgJob) => j.endedAt == null;
  const order = jobs.filter(j => j.meta?.kind !== 'watch' || live(j)).sort((a, b) => (live(a) !== live(b) ? (live(a) ? -1 : 1) : live(a) ? a.startedAt - b.startedAt : (b.endedAt ?? 0) - (a.endedAt ?? 0)));
  return {
    jobs: order.map((j) => {
      const watch = j.meta?.kind === 'watch' ? j.meta : undefined;
      const hidden = !!watch || !streamable(j.command);
      const raw = hidden ? null : read(j.logPath);
      return {
        id: j.id,
        name: j.name,
        ...(watch ? { kind: 'watch', host: watch.host, repo: watch.repo, pr: watch.pr } : {}),
        // A subagent's or Cursor run's short title (bg:start's title), for its row; a plain bash job has none.
        ...(typeof j.title === "string" && j.title ? { title: j.title } : {}),
        command: j.command.replace(/\s+/g, " ").trim().slice(0, 300),
        log: j.logPath,
        started: iso(j.startedAt),
        ended: iso(j.endedAt),
        exit: j.exitCode ?? null,
        signal: j.signal ?? null,
        stopped: !!j.killedByUser,
        tail: raw == null ? null : logTail(raw, lines),
        hidden,
      };
    }),
    scheduled: scheduledSpec(scheduled),
  };
}

export type Run = { command: string; cwd: string; started: number; output: string; ended?: number; exit?: number; failed?: boolean };

/** The terminal spec for a run: ticking while it goes, then its exit and duration. */
export function runSpec(run: Run): string {
  return JSON.stringify({
    command: run.command,
    cwd: run.cwd,
    output: run.output,
    started: new Date(run.started).toISOString(),
    running: run.ended == null,
    ...(run.ended != null ? { duration: Math.round((run.ended - run.started) / 1000), exit: run.exit } : {}),
  });
}

// ── Agents: who this session talked to over agent-link ──

/** Live agents from agent-link's registry (~/.claude/sessions/<pid>.json), this process left out. */
export function readPeers(dir = join(homedir(), ".claude", "sessions")): Peer[] {
  let files: string[] = [];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".json"));
  } catch {
    return [];
  }
  const peers: Peer[] = [];
  for (const f of files) {
    try {
      const s = JSON.parse(readFileSync(join(dir, f), "utf8"));
      if (typeof s?.pid !== "number" || s.pid === process.pid) continue;
      process.kill(s.pid, 0); // throws when the process is gone
      peers.push({ pid: s.pid, name: typeof s.name === "string" ? s.name : `pid ${s.pid}`, cwd: typeof s.cwd === "string" ? s.cwd : "", status: typeof s.status === "string" ? s.status : "unknown", sessionId: typeof s.sessionId === "string" ? s.sessionId : undefined });
    } catch {}
  }
  return peers;
}

/** One agent-link message, as this session saw it. */
export type AgentMsg = { dir: "out" | "in"; who: string; mode: "send" | "ask" | "reply" | "answer" | "message" | "question"; text: string; at: string; failed?: boolean };
/** A live agent from the registry agent-link (and Claude Code) share. */
export type Peer = { pid: number; name: string; cwd: string; status: string; sessionId?: string };

/** agent-link's headers on a message it injects (see frameInbound in pi-agent-link). */
const INBOUND = [
  ["[cross-agent message", "message"],
  ["[cross-agent question", "question"],
  ["[reply from", "reply"],
] as const;

/** Every agent-link message on the branch, oldest first: our sends, asks and replies, and what came in. */
export function agentTraffic(branch: unknown[], peers: Peer[] = []): AgentMsg[] {
  const out: AgentMsg[] = [];
  const asks = new Map<string, AgentMsg>();
  const sent = new Map<string, AgentMsg>();
  let lastAsker = "";
  for (const raw of (branch || []) as (Entry & { timestamp?: string })[]) {
    const m = raw?.message as (Entry["message"] & { timestamp?: number }) | undefined;
    if (raw?.type !== "message" || !m) continue;
    const at = raw.timestamp || (m.timestamp ? new Date(m.timestamp).toISOString() : new Date(0).toISOString());
    if (m.role === "user") {
      const t = textOf(m.content);
      const kind = INBOUND.find(([head]) => t.startsWith(head));
      const from = kind && /^From (.+?): /m.exec(t);
      const who = from?.[1];
      if (!kind || !who) continue;
      const cut = t.indexOf("\n\n");
      out.push({ dir: "in", who, mode: kind[1], text: cut >= 0 ? t.slice(cut + 2) : t, at });
      if (kind[1] === "question") lastAsker = who;
    } else if (m.role === "assistant" && Array.isArray(m.content)) {
      for (const p of m.content as (Part & { id?: string })[]) {
        const a = (p?.type === "toolCall" && p.name === "agent-link" && p.arguments) || null;
        if (!a || !["send", "ask", "reply"].includes(String(a.action)) || typeof a.message !== "string") continue;
        const to = typeof a.to === "string" && a.to.trim() ? resolvePeerName(a.to.trim(), peers) : a.action === "reply" ? lastAsker : "";
        if (!to) continue;
        const msg: AgentMsg = { dir: "out", who: to, mode: a.action as AgentMsg["mode"], text: a.message, at };
        out.push(msg);
        if (p.id) (a.action === "ask" ? asks : sent).set(p.id, msg);
      }
    } else if (m.role === "toolResult" && m.toolName === "agent-link" && m.toolCallId) {
      const t = textOf(m.content);
      const mine = asks.get(m.toolCallId) ?? sent.get(m.toolCallId);
      if (!mine) continue;
      // The tool's result names the agent it resolved, so a prefix or pid becomes the real name.
      const named = /^(?:Delivered to|Reply from|Sent to|Replied to|Error delivering to|Error replying to) "(.+?)"/.exec(t);
      if (named?.[1]) mine.who = named[1];
      if (m.isError) mine.failed = true;
      else if (asks.has(m.toolCallId) && t.startsWith("Reply from")) out.push({ dir: "in", who: mine.who, mode: "answer", text: t.slice(t.indexOf("\n") + 1), at });
    }
  }
  return out;
}

/** What agent-link would resolve `to` to: exact name, a unique prefix, a pid, or a session id. */
export function resolvePeerName(to: string, peers: Peer[]): string {
  const exact = peers.find((p) => p.name === to);
  if (exact) return exact.name;
  const pre = peers.filter((p) => p.name.toLowerCase().startsWith(to.toLowerCase()));
  if (pre.length === 1 && pre[0]) return pre[0].name;
  return peers.find((p) => String(p.pid) === to || p.sessionId === to)?.name ?? to;
}

/** The Agents card: one expandable row per agent, the most recent exchange first. */
export function agentsMarkdown(traffic: AgentMsg[], peers: Peer[], hasCanvas: (sessionId: string) => boolean = () => false, max = 12): string {
  const esc = (t: string) => t.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
  const first = (t: string, n: number) => oneLine(t.split("\n").find((l) => l.trim()) ?? "", n);
  const byWho = new Map<string, AgentMsg[]>();
  for (const m of traffic) byWho.set(m.who, [...(byWho.get(m.who) ?? []), m]);
  for (const msgs of byWho.values()) msgs.sort((a, b) => a.at.localeCompare(b.at)); // oldest→newest, whatever order they came in
  const when = relTime;
  const rows = [...byWho.entries()].sort((a, b) => b[1].at(-1)!.at.localeCompare(a[1].at(-1)!.at)).slice(0, max);
  return rows
    .map(([who, msgs]) => {
      const peer = peers.find((p) => p.name === who);
      const state = !peer ? "gone" : peer.status === "idle" ? "idle" : "busy";
      const label = !peer ? "not running" : peer.status;
      const last = msgs.at(-1)!;
      const up = msgs.filter((m) => m.dir === "out").length;
      const down = msgs.length - up;
      const arrow = (m: AgentMsg) => (m.dir === "out" ? "↑" : "↓");
      // The modal shows the list: the last 30, each in full (newlines as &#10;, so the row stays one HTML block).
      const full = (t: string) => {
        const s = t.replace(/\r/g, "").trim();
        return esc(s.length > 4000 ? `${s.slice(0, 4000)}…` : s).replace(/\n/g, "&#10;");
      };
      const items = msgs
        .slice(-30)
        .reverse() // newest first
        .map((m) => `<li class="${m.dir}${m.failed ? " failed" : ""}"><span class="when">${arrow(m)} ${when(m.at)} · ${m.mode}${m.failed ? " (failed)" : ""}</span>${full(m.text)}</li>`)
        .join("");
      const where = peer ? [esc(peer.cwd.replace(homedir(), "~")), peer.sessionId && hasCanvas(peer.sessionId) ? `<a href="/s/${encodeURIComponent(peer.sessionId)}">canvas page</a>` : ""].filter(Boolean).join(" · ") : "";
      return (
        `<details class="agent ${state}" data-agent="${esc(who)}"><summary><span class="dot" title="${esc(label)}"></span><b>${esc(who)}</b>` +
        `<span class="n">↑${up} ↓${down} · ${when(last.at)}</span>` +
        `<span class="pv">${arrow(last)} ${esc(first(last.text, 90))}</span></summary>` +
        `<ul>${items}</ul>${where ? `<p class="where">${where}</p>` : ""}</details>`
      );
    })
    .join("\n");
}

export function parseStatus(text: string): Status | null {
  const raw = String(text || "").replace(/^```(?:json)?\s*|\s*```$/g, "");
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let v: Record<string, unknown>;
  try {
    v = JSON.parse(raw.slice(start, end + 1));
  } catch {
    return null;
  }
  const str = (x: unknown, n: number) => oneLine(typeof x === "string" ? x : "", n);
  const arr = (x: unknown, max: number) =>
    (Array.isArray(x) ? x : [])
      .filter((i) => typeof i === "string" && i.trim())
      .slice(0, max)
      .map((i) => oneLine(i, 160));
  const s: Status = { goal: str(v.goal, 200), now: str(v.now, 200), done: arr(v.done, 6), open: arr(v.open, 4), next: arr(v.next, 3) };
  return s.goal || s.now || s.done.length ? s : null;
}

/** Open, claimed and blocked lines of a project .pi/TODO.md. */
export function openTodos(text: string): string[] {
  return String(text || "")
    .split("\n")
    .filter((l) => /^- \[[ /!]\] /.test(l))
    .map((l) => oneLine(l.slice(2), 140));
}

/** The page sorts sections by `at`, newest first; `order` is only in old files. */
export type Section = { id: string; identity?: string; title: string; kind: string; file: string; at: string; by?: "auto"; order?: number; extra?: string[]; done?: { id: string; op?: string }[]; needs?: string; over?: boolean };

export function postThreadCard(pi: ExtensionAPI, ctx: ExtensionContext, section: Pick<Section, "id" | "kind" | "title" | "identity" | "needs">, thread: unknown) {
  if (thread !== true) return;
  const { id, kind, title, identity, needs } = section;
  if (id === "github-pr" && !identity) return;
  const exists = ctx.sessionManager.getBranch().some(entry => {
    if (entry.type !== "custom" || entry.customType !== "canvas-card") return false;
    const data = entry.data as Partial<Section> | undefined;
    return data?.id === id && data.kind === kind && (id !== "github-pr" || data.identity === identity);
  });
  if (!exists) pi.appendEntry("canvas-card", { id, kind, title, ...(identity ? { identity } : {}), ...(needs ? { needs } : {}) });
}

export function upsertSection(list: Section[], sec: Section): Section[] {
  const out = list.filter((s) => s.id !== sec.id);
  out.push(sec);
  return out;
}

/** Display 1 from `wrangle displays`, as AppleScript bounds for its left half. */
// ── activity: pi's own program states (OSC 7501), mirrored for the page ─────
// The tracker is shared with tmux-attention's passthrough (lib/program-status.ts),
// so the page, tmux and the terminal all agree. Re-exported for tests.

export { ActivityTracker, type Activity, type ActivityState } from "../../lib/program-status.ts";

export function leftHalfBounds(displays: string, index = 1): [number, number, number, number] | undefined {
  for (const line of displays.split("\n")) {
    const m = line.match(/^\s*(\d+)\s+x=(-?\d+)\s+y=(-?\d+)\s+(\d+)x(\d+)/);
    if (!m || Number(m[1]) !== index) continue;
    const [x, y, w, h] = [Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5])];
    return [x, y, x + Math.floor(w / 2), y + h];
  }
  return undefined;
}

// ── files ────────────────────────────────────────────────────────────────────

/** writeAtomic only when the text differs: an identical rewrite still moves the folder's mtime. */
function writeAtomicIfChanged(path: string, text: string) {
  try {
    if (readFileSync(path, "utf8") === text) return;
  } catch {}
  writeAtomic(path, text);
}

function readJson<T>(path: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return fallback;
  }
}

// ── daemon ───────────────────────────────────────────────────────────────────

/**
 * Hash of the daemon and page module code on disk, so every pi agrees on one
 * version, and so a change to any module restarts a running daemon and makes
 * open tabs reload.
 * PI_CANVAS_THEME is read once at daemon start, so it's part of the version:
 * setting it while a daemon runs restarts that daemon on the next canvas write
 * instead of waiting for a code change. (Same parse as theme.mjs themeDefault.)
 */
/** The daemon, the page's modules and every local module they import (actions.mjs, image-proxy.mjs, ...). */
export function daemonModules(): string[] {
  const seen = new Set<string>();
  const queue = [DAEMON, ...PAGE_MODULES];
  while (queue.length) {
    const f = queue.shift()!;
    if (seen.has(f)) continue;
    seen.add(f);
    let text = "";
    try {
      text = readFileSync(f, "utf8");
    } catch {
      continue;
    }
    for (const m of text.matchAll(/\b(?:from\s+|import\s*(?:\(\s*)?)["'](\.\/[\w.-]+\.mjs|\.\.\/\.\.\/lib\/[\w.-]+\.ts)["']/g)) queue.push(join(HERE, m[1] as string));
  }
  return [...seen];
}

export function daemonVersion(env: Record<string, string | undefined> = process.env): string {
  const h = createHash("sha1");
  for (const f of daemonModules()) {
    try {
      h.update(readFileSync(f));
    } catch {}
  }
  const theme = String(env.PI_CANVAS_THEME ?? "").trim().toLowerCase() === "system" ? "+theme=system" : "";
  return h.digest("hex").slice(0, 12) + theme;
}

async function health(): Promise<{ version?: string; pid?: number } | undefined> {
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/health`, { signal: AbortSignal.timeout(800) });
    return res.ok ? ((await res.json()) as { version?: string; pid?: number }) : undefined;
  } catch {
    return undefined;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let daemonReady: Promise<boolean> | undefined;

/**
 * Start the shared daemon unless a current one answers. Replaces a stale one.
 * Never rejects: callers fire and forget it (session_start, every write), and
 * an unhandled rejection ends pi. An unwritable canvas root or a failed spawn
 * resolves false, which reads as "no daemon" everywhere.
 */
export function ensureDaemon(): Promise<boolean> {
  daemonReady ??= startDaemon().catch(() => false);
  const attempt = daemonReady;
  // Only the attempt in flight is shared. Once it settles, the next call checks
  // /health again (one loopback request), so a daemon killed or crashed since
  // comes back on the next canvas write instead of never.
  void attempt.finally(() => {
    if (daemonReady === attempt) daemonReady = undefined;
  });
  return attempt;
}

async function startDaemon(): Promise<boolean> {
  const version = daemonVersion();
  const h = await health();
  if (h?.version === version) return true;
  const root = canvasRoot();
  // Stop only the daemon this root recorded, and only when it is what answers
  // the port: never a pid /health alone names (another root's daemon, or not one at all).
  const rec = readJson<{ pid?: number; port?: number }>(join(root, ".daemon.json"), {});
  if (h?.pid && Number.isInteger(rec.pid) && rec.pid === h.pid && (rec.port ?? PORT) === PORT) {
    try {
      process.kill(rec.pid, "SIGTERM");
    } catch {}
    for (let i = 0; i < 20 && (await health()); i++) await sleep(100);
  }
  makeRoot(root);
  const log = openSync(join(root, ".daemon.log"), "a");
  const node = basename(process.execPath).startsWith("node") ? process.execPath : "node";
  const child = spawn(node, [DAEMON, "--port", String(PORT), "--root", root, "--version", version], {
    detached: true,
    stdio: ["ignore", log, log],
    env: daemonEnv(process.env, root),
  });
  // A spawn failure (no node on PATH) arrives as an "error" event, which throws
  // when nothing listens. The health loop below then reports false.
  child.on("error", () => {});
  child.unref();
  for (let i = 0; i < 30; i++) {
    await sleep(100);
    if ((await health())?.version) return true;
  }
  return false;
}

// ── safari ───────────────────────────────────────────────────────────────────

// argv: the page URL (a tab already on it is focused, else a new tab opens
// it), then the window bounds.
const OPEN_SCRIPT = `
on run argv
  set u to item 1 of argv
  tell application "Safari"
    repeat with w in windows
      repeat with t in tabs of w
        try
          if (URL of t as text) starts with u then
            set current tab of w to t
            set index of w to 1
            activate
            return "focused"
          end if
        end try
      end repeat
    end repeat
    make new document with properties {URL:u}
    if (count of argv) is 5 then
      set bounds of front window to {(item 2 of argv) as integer, (item 3 of argv) as integer, (item 4 of argv) as integer, (item 5 of argv) as integer}
    end if
    activate
    return "opened"
  end tell
end run`;

function run(cmd: string, args: string[], timeout = 5000): Promise<string> {
  return new Promise((res) => {
    execFile(cmd, args, { timeout }, (err, stdout) => res(err ? "" : String(stdout)));
  });
}

/**
 * Where Eric's Canvas web app (a Safari "Add to Dock" app) may live, first found wins. PI_CANVAS_APP overrides the list (one path,
 * or several joined with ":"); set but empty turns the web app off.
 */
export function canvasAppCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  if (env.PI_CANVAS_APP !== undefined) return env.PI_CANVAS_APP.split(":").filter(Boolean);
  return [join(homedir(), "Applications", "Canvas.app"), "/Applications/Canvas.app"];
}

export async function openInSafari(url: string, opts: { apps?: string[]; run?: typeof run } = {}): Promise<string> {
  const exec = opts.run ?? run;
  const app = (opts.apps ?? canvasAppCandidates()).find((path) => existsSync(path));
  if (app) {
    await exec("open", ["-a", app, url]);
    return "opened in Canvas.app";
  }
  const bounds = leftHalfBounds(await exec("wrangle", ["displays"]));
  const out = await exec("osascript", ["-e", OPEN_SCRIPT, url, ...(bounds ? bounds.map(String) : [])]);
  return out.trim() || "failed";
}

// ── extension ────────────────────────────────────────────────────────────────

type CompleteResult = { stopReason?: string; errorMessage?: string; content?: Part[] };
type Registry = {
  find?: (provider: string, id: string) => unknown;
  hasConfiguredAuth?: (model: unknown) => boolean;
  complete?: (model: unknown, req: unknown, opts: Record<string, unknown>) => Promise<CompleteResult>;
};

export const KINDS = ["markdown", "html", "html-plan", "image", "mermaid", "chart", "terminal", "stats", "table", "compare", "steps", "pipeline", "kanban", "json", "timeline", "diff", "code", "tree", "options", "widget", "pdf", "video", "tracker"] as const;
export const TOOL_KINDS = [...KINDS, "help"] as const;

// Kinds whose body is a JSON spec the page draws, and the extension each is stored under.
// (Not .json for the json kind: a section called "meta" or "sections" would overwrite the page's own files.)
const SPEC_EXT: Record<string, string> = { terminal: "term", stats: "stats", table: "table", steps: "steps", pipeline: "pipe", kanban: "kanban", json: "jsonv", timeline: "timeline", tree: "tree", options: "options", widget: "widget", tracker: "tracker", jobs: "jobs" }; // jobs: the Background jobs card only, not a tool kind
const VIDEO_EXT = new Set([".mp4", ".m4v", ".webm", ".mov"]);
const VIDEO_MAX = 200 * 1024 * 1024;
const PDF_MAX = 50 * 1024 * 1024;

export const PIPE_STATUS = ["todo", "active", "done", "back", "ask", "failed", "skipped"] as const;

/**
 * A pipeline: stages left to right, each a single node, one row of steps, or
 * parallel lanes of steps, with an optional loop (an arc back, like "revise").
 * `steps` becomes one lane, so the page only ever sees lanes.
 */
export function normalizePipeline(s: any): string {
  const stages = Array.isArray(s) ? s : s?.stages;
  if (!Array.isArray(stages) || !stages.length) throw new Error("pipeline needs stages: [{ label, steps? | lanes?, status? }]");
  if (stages.length > 16) throw new Error("a pipeline takes at most 16 stages");
  const status = (v: unknown, where: string) => {
    if (v == null) return undefined;
    if (!(PIPE_STATUS as readonly string[]).includes(v as string)) throw new Error(`${where}.status must be one of ${PIPE_STATUS.join(", ")}`);
    return v as string;
  };
  const label = (v: unknown, where: string, max = 60) => {
    if (typeof v !== "string" || !v.trim()) throw new Error(`${where} needs a label`);
    return oneLine(v, max);
  };
  const opt = (v: unknown, where: string, max: number) => {
    optString(v, where);
    return typeof v === "string" && v.trim() ? oneLine(v, max) : undefined;
  };
  const step = (st: any, where: string) => {
    if (typeof st === "string") st = { label: st };
    if (!st || typeof st !== "object") throw new Error(`${where} must be an object`);
    const note = opt(st.note, `${where}.note`, 80);
    const badge = opt(st.badge, `${where}.badge`, 24);
    return { label: label(st.label, where), status: status(st.status, where) ?? "todo", ...(note ? { note } : {}), ...(badge ? { badge } : {}) };
  };
  const out = stages.map((g: any, i: number) => {
    const where = `stages[${i}]`;
    if (!g || typeof g !== "object") throw new Error(`${where} must be an object`);
    if (g.steps != null && g.lanes != null) throw new Error(`${where} takes steps or lanes, not both`);
    let lanes: { label?: string; steps: ReturnType<typeof step>[] }[] = [];
    if (g.steps != null) {
      if (!Array.isArray(g.steps) || !g.steps.length) throw new Error(`${where}.steps must be a non-empty array`);
      lanes = [{ steps: g.steps.map((st: unknown, j: number) => step(st, `${where}.steps[${j}]`)) }];
    } else if (g.lanes != null) {
      if (!Array.isArray(g.lanes) || !g.lanes.length) throw new Error(`${where}.lanes must be a non-empty array`);
      if (g.lanes.length > 8) throw new Error(`${where} takes at most 8 lanes`);
      lanes = g.lanes.map((ln: any, k: number) => {
        const lw = `${where}.lanes[${k}]`;
        if (!ln || !Array.isArray(ln.steps) || !ln.steps.length) throw new Error(`${lw} needs steps`);
        const lbl = opt(ln.label, `${lw}.label`, 40);
        return { ...(lbl ? { label: lbl } : {}), steps: ln.steps.map((st: unknown, j: number) => step(st, `${lw}.steps[${j}]`)) };
      });
    }
    if (lanes.some((ln) => ln.steps.length > 8)) throw new Error(`${where}: a lane takes at most 8 steps`);
    const note = opt(g.note, `${where}.note`, 80);
    let loop: { label: string; note?: string } | undefined;
    if (g.loop != null) {
      if (!lanes.length || lanes[0]!.steps.length < 2) throw new Error(`${where}.loop needs at least two steps to loop between`);
      const ln = typeof g.loop === "string" ? { label: g.loop } : g.loop;
      const lnote = opt(ln?.note, `${where}.loop.note`, 60);
      loop = { label: label(ln?.label, `${where}.loop`, 30), ...(lnote ? { note: lnote } : {}) };
    }
    const st = status(g.status, where);
    return { label: label(g.label, where, 40), ...(note ? { note } : {}), ...(st ? { status: st } : {}), lanes, ...(loop ? { loop } : {}) };
  });
  const title = Array.isArray(s) ? undefined : opt(s.title, "title", 120);
  return JSON.stringify({ ...(title ? { title } : {}), stages: out });
}

/**
 * A kanban board: columns left to right, each a stack of cards. A plain string
 * is a card with only a title. `limit` is a WIP limit (the page flags a column
 * past it); `more` counts cards left out, shown as "+N more".
 */
// ── code, tree, options ──

export const TREE_TAGS = ["added", "changed", "deleted", "renamed", "moved"] as const;
const CODE_MAX_LINES = 2000;
const CODE_LANG: Record<string, string> = {
  ".ts": "typescript", ".tsx": "typescript", ".mts": "typescript", ".cts": "typescript", ".js": "javascript", ".mjs": "javascript", ".cjs": "javascript", ".jsx": "javascript",
  ".rb": "ruby", ".rake": "ruby", ".gemspec": "ruby", ".py": "python", ".go": "go", ".rs": "rust", ".java": "java", ".kt": "kotlin", ".swift": "swift",
  ".sh": "bash", ".bash": "bash", ".zsh": "bash", ".fish": "bash", ".json": "json", ".yml": "yaml", ".yaml": "yaml", ".toml": "ini", ".ini": "ini",
  ".md": "markdown", ".html": "xml", ".erb": "erb", ".xml": "xml", ".css": "css", ".scss": "scss", ".sql": "sql", ".c": "c", ".h": "c", ".cpp": "cpp",
  ".lua": "lua", ".php": "php", ".tf": "hcl", ".hcl": "hcl", ".dockerfile": "dockerfile",
};
const CODE_NAMES: Record<string, string> = { dockerfile: "dockerfile", makefile: "makefile", gemfile: "ruby", rakefile: "ruby", brewfile: "ruby", "justfile": "makefile" };

/** "40-45", "42" or a number as [from, to], or null. */
export function parseLineRange(v: unknown): [number, number] | null {
  if (Number.isInteger(v) && (v as number) > 0) return [v as number, v as number];
  const m = typeof v === "string" ? v.trim().match(/^(\d+)(?:\s*[-–:]\s*(\d+))?$/) : null;
  if (!m) return null;
  const a = Number(m[1]);
  const b = m[2] ? Number(m[2]) : a;
  return a > 0 && b >= a ? [a, b] : null;
}

/**
 * A code section: lines of a file read at post time, with highlighted ranges
 * and notes (callouts under their lines). `source` is the file's text, `shown`
 * the path as the page prints it. Options (all optional): lines "40-80",
 * highlight ["42", "50-52"], notes [{ lines, text, tone? }], lang, caption.
 */
export function normalizeCode(opts: any, source: string, shown: string, ext = ""): string {
  if (opts != null && (typeof opts !== "object" || Array.isArray(opts))) throw new Error('code body must be a JSON object: {"lines"?: "40-80", "highlight"?: ["42"], "notes"?: [{"lines", "text", "tone"?}]}');
  const o = opts ?? {};
  if (source.includes("\u0000")) throw new Error("code takes a text file; that one looks binary");
  const all = source.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n");
  let [from, to] = [1, all.length];
  if (o.lines != null) {
    const r = parseLineRange(o.lines);
    if (!r) throw new Error('lines must be a range like "40-80" or one line like "42"');
    if (r[0] > all.length) throw new Error(`lines starts at ${r[0]}, but the file has ${all.length} lines`);
    [from, to] = [r[0], Math.min(r[1], all.length)];
  }
  if (to - from + 1 > CODE_MAX_LINES) throw new Error(`that is ${to - from + 1} lines; show at most ${CODE_MAX_LINES} (pass lines: "a-b")`);
  const inside = (v: unknown, where: string) => {
    const r = parseLineRange(v);
    if (!r) throw new Error(`${where} must be a range like "40-45" or one line like "42"`);
    if (r[0] < from || r[1] > to) throw new Error(`${where} (${r[0]}-${r[1]}) is outside the lines shown (${from}-${to})`);
    return r;
  };
  if (o.highlight != null && !Array.isArray(o.highlight)) throw new Error("highlight must be an array of ranges");
  const highlight = (o.highlight ?? []).map((v: unknown, i: number) => inside(v, `highlight[${i}]`));
  if (o.notes != null && !Array.isArray(o.notes)) throw new Error("notes must be an array");
  if ((o.notes ?? []).length > 50) throw new Error("code takes at most 50 notes");
  const notes = (o.notes ?? []).map((n: any, i: number) => {
    const where = `notes[${i}]`;
    if (!n || typeof n !== "object") throw new Error(`${where} must be an object`);
    if (typeof n.text !== "string" || !n.text.trim()) throw new Error(`${where} needs text`);
    if (n.tone != null && !TONES.includes(n.tone)) throw new Error(`${where}.tone must be one of ${TONES.join(", ")}`);
    const [a, b] = inside(n.lines, `${where}.lines`);
    return { from: a, to: b, text: n.text.trim().slice(0, 2000), ...(n.tone ? { tone: n.tone } : {}) };
  });
  optString(o.lang, "lang");
  optString(o.caption, "caption");
  const base = shown.split("/").pop()?.toLowerCase() ?? "";
  const lang = (o.lang && /^[a-z0-9_+#.-]{1,40}$/i.test(o.lang) ? o.lang.toLowerCase() : "") || CODE_LANG[ext] || CODE_NAMES[base] || "";
  return JSON.stringify({
    path: shown,
    ...(lang ? { lang } : {}),
    start: from,
    total: all.length,
    code: all.slice(from - 1, to).join("\n"),
    ...(highlight.length ? { highlight } : {}),
    ...(notes.length ? { notes } : {}),
    ...(o.caption?.trim() ? { caption: oneLine(o.caption, 300) } : {}),
  });
}

/**
 * A file tree from a flat list of paths: { "entries": { "src/a.ts": "added" }
 * } (a value is a tag, added|changed|deleted|renamed|moved, or a note; or
 * { tag?, note? }), an array of paths or { path, tag?, note? }, or the map on
 * its own. A path ending in / is a folder (to note it). The page builds the folders.
 */
export function normalizeTree(s: any): string {
  const src = s && typeof s === "object" && !Array.isArray(s) && (s.entries != null || s.title != null || s.root != null) ? s.entries : s;
  let list: { path: string; tag?: string; note?: string }[] = [];
  const one = (path: unknown, v: any, where: string) => {
    if (typeof path !== "string" || !path.trim()) throw new Error(`${where} needs a path`);
    const clean = path.trim().replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/\/{2,}/g, "/");
    if (!clean || clean === "/") throw new Error(`${where} needs a path`);
    let tag: string | undefined;
    let note: string | undefined;
    if (typeof v === "string") {
      if ((TREE_TAGS as readonly string[]).includes(v.trim().toLowerCase())) tag = v.trim().toLowerCase();
      else if (v.trim()) note = v;
    } else if (v && typeof v === "object") {
      if (v.tag != null && !(TREE_TAGS as readonly string[]).includes(v.tag)) throw new Error(`${where}.tag must be one of ${TREE_TAGS.join(", ")}`);
      optString(v.note, `${where}.note`);
      tag = v.tag;
      note = v.note?.trim() || undefined;
    } else if (v != null && v !== true) throw new Error(`${where} must be a tag, a note or { tag, note }`);
    list.push({ path: clean.slice(0, 400), ...(tag ? { tag } : {}), ...(note ? { note: oneLine(note, 300) } : {}) });
  };
  if (Array.isArray(src)) src.forEach((e: any, i: number) => (typeof e === "string" ? one(e, null, `entries[${i}]`) : one(e?.path, e, `entries[${i}]`)));
  else if (src && typeof src === "object") for (const [k, v] of Object.entries(src)) one(k, v, `entries["${k}"]`);
  else throw new Error('tree needs entries: { "src/a.ts": "added", "docs/": "a note" } or ["src/a.ts", ...]');
  if (!list.length) throw new Error("tree needs at least one entry");
  if (list.length > 2000) throw new Error("a tree takes at most 2000 entries");
  const seen = new Set<string>();
  list = list.filter((e) => !seen.has(e.path) && seen.add(e.path));
  const head = s && typeof s === "object" && !Array.isArray(s) ? s : {};
  optString(head.title, "title");
  optString(head.root, "root");
  optString(head.caption, "caption");
  return JSON.stringify({
    ...(head.root?.trim() ? { root: oneLine(head.root, 120) } : {}),
    ...(head.caption?.trim() ? { caption: oneLine(head.caption, 300) } : {}),
    entries: list,
  });
}

/**
 * Choices side by side: { question?, options: [{ label, summary?, pros?,
 * cons?, cost?, scores? { "Effort": 1-5 }, recommended?, pick? }] } or the
 * options array alone. 2 to 6 options; Pick sends pi `pick` (default
 * "Go with option B: <label>"), or copies it.
 */
export function normalizeOptions(s: any, needs?: string): string {
  const withNeeds = Boolean(needs);
  const opts = Array.isArray(s) ? s : (s?.options ?? (withNeeds ? [] : undefined));
  if (!Array.isArray(opts) || (!withNeeds && opts.length < 2)) throw new Error('options needs at least two: { "options": [{ "label", "summary"?, "pros"?, "cons"?, "scores"?, "recommended"? }] }');
  if (opts.length > (withNeeds ? 3 : 6)) throw new Error(withNeeds ? "options takes at most 3 choices" : "options takes at most 6 choices");
  const list = (v: unknown, where: string) => {
    if (v == null) return undefined;
    if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) throw new Error(`${where} must be an array of strings`);
    const out = (v as string[]).map((x) => oneLine(x, 300)).filter(Boolean).slice(0, 12);
    return out.length ? out : undefined;
  };
  const out = opts.map((o: any, i: number) => {
    const where = `options[${i}]`;
    if (typeof o === "string") o = { label: o };
    if (!o || typeof o !== "object") throw new Error(`${where} must be an object`);
    if (typeof o.label !== "string" || !o.label.trim()) throw new Error(`${where} needs a label`);
    for (const k of ["summary", "cost", "pick"]) optString(o[k], `${where}.${k}`);
    let scores: Record<string, number> | undefined;
    if (o.scores != null) {
      if (typeof o.scores !== "object" || Array.isArray(o.scores)) throw new Error(`${where}.scores must be { "criterion": 1-5 }`);
      const ents = Object.entries(o.scores);
      if (ents.length > 8) throw new Error(`${where}.scores takes at most 8 criteria`);
      for (const [k, v] of ents) if (!isNum(v) || (v as number) < 0 || (v as number) > 5) throw new Error(`${where}.scores["${k}"] must be a number from 0 to 5`);
      scores = Object.fromEntries(ents.map(([k, v]) => [oneLine(k, 40), v as number]));
    }
    const pros = list(o.pros, `${where}.pros`);
    const cons = list(o.cons, `${where}.cons`);
    return {
      label: oneLine(o.label, 120),
      ...(o.summary?.trim() ? { summary: o.summary.trim().slice(0, 1000) } : {}),
      ...(pros ? { pros } : {}),
      ...(cons ? { cons } : {}),
      ...(o.cost?.trim() ? { cost: oneLine(o.cost, 80) } : {}),
      ...(scores && Object.keys(scores).length ? { scores } : {}),
      ...(o.recommended === true ? { recommended: true } : {}),
      ...(o.pick?.trim() ? { pick: o.pick.trim().slice(0, 2000) } : {}),
    };
  });
  if (out.filter((o: any) => o.recommended).length > 1) throw new Error("at most one option can be recommended");
  const head = Array.isArray(s) ? {} : s;
  optString(head.question, "question");
  optString(head.caption, "caption");
  return JSON.stringify({
    ...(head.question?.trim() ? { question: oneLine(head.question, 300) } : {}),
    ...(head.caption?.trim() ? { caption: oneLine(head.caption, 300) } : {}),
    options: out,
  });
}

export function normalizeKanban(s: any): string {
  const cols = Array.isArray(s) ? s : s?.columns;
  if (!Array.isArray(cols) || !cols.length) throw new Error('kanban needs columns: [{ "label", "cards": ["text" or { "title", ... }] }]');
  if (cols.length > 8) throw new Error("a kanban takes at most 8 columns");
  const opt = (v: unknown, where: string, max: number) => {
    optString(v, where);
    return typeof v === "string" && v.trim() ? oneLine(v, max) : undefined;
  };
  const tone = (v: unknown, where: string) => {
    if (v == null) return undefined;
    if (!TONES.includes(v as string)) throw new Error(`${where}.tone must be one of ${TONES.join(", ")}`);
    return v as string;
  };
  const count = (v: unknown, where: string, min: number) => {
    if (v == null) return undefined;
    if (!Number.isInteger(v) || (v as number) < min) throw new Error(`${where} must be a whole number of at least ${min}`);
    return v as number;
  };
  const card = (k: any, where: string) => {
    if (typeof k === "string") k = { title: k };
    if (!k || typeof k !== "object") throw new Error(`${where} must be a string or an object`);
    if (typeof k.title !== "string" || !k.title.trim()) throw new Error(`${where} needs a title`);
    if (k.id != null && typeof k.id !== "string" && !Number.isInteger(k.id)) throw new Error(`${where}.id must be text or a whole number`);
    const id = k.id != null && String(k.id).trim() ? oneLine(String(k.id), 12) : undefined;
    const note = opt(k.note, `${where}.note`, 200);
    const tag = opt(k.tag, `${where}.tag`, 24);
    const owner = opt(k.owner, `${where}.owner`, 40);
    const t = tone(k.tone, where);
    optString(k.href, `${where}.href`);
    if (k.href != null && (!/^https?:\/\/\S+$/i.test(k.href) || k.href.length > 2000)) throw new Error(`${where}.href must be an http(s) URL`);
    const href = k.href || undefined;
    return { title: oneLine(k.title, 300), ...(id ? { id } : {}), ...(note ? { note } : {}), ...(tag ? { tag } : {}), ...(owner ? { owner } : {}), ...(t ? { tone: t } : {}), ...(href ? { href } : {}) };
  };
  let total = 0;
  const columns = cols.map((c: any, i: number) => {
    const where = `columns[${i}]`;
    if (!c || typeof c !== "object") throw new Error(`${where} must be an object`);
    if (typeof c.label !== "string" || !c.label.trim()) throw new Error(`${where} needs a label`);
    const cards = c.cards ?? [];
    if (!Array.isArray(cards)) throw new Error(`${where}.cards must be an array`);
    if (cards.length > 50) throw new Error(`${where} takes at most 50 cards (put the rest in "more")`);
    total += cards.length;
    const t = tone(c.tone, where);
    const limit = count(c.limit, `${where}.limit`, 1);
    const more = count(c.more, `${where}.more`, 0);
    const compact = c.compact === true;
    return { label: oneLine(c.label, 40), ...(t ? { tone: t } : {}), ...(limit ? { limit } : {}), ...(more ? { more } : {}), ...(compact ? { compact } : {}), cards: cards.map((k: unknown, j: number) => card(k, `${where}.cards[${j}]`)) };
  });
  if (total > 200) throw new Error("a kanban takes at most 200 cards");
  const title = Array.isArray(s) ? undefined : opt(s.title, "title", 120);
  const caption = Array.isArray(s) ? undefined : opt(s.caption, "caption", 200);
  const progress = !Array.isArray(s) && s.progress === true;
  return JSON.stringify({ ...(title ? { title } : {}), ...(progress ? { progress } : {}), columns, ...(caption ? { caption } : {}) });
}

const TODO_ITEM = /^\s*[-*] \[([ xX/!-])\](?: (.*))?$/;
const TODO_TAG = /\s*\[(@[\w.-]+|blocked:[^\]]*)\]$/;

/**
 * The Tasks board: a project's .pi/TODO.md (the todo tool's checklist) as
 * kanban columns. Open, Claimed, Blocked and Done; Done keeps the newest few
 * (lines are appended, so later is newer), dropped ones are only counted.
 * Null when the file has no tasks.
 */
export function todoBoard(text: string, doneShown = 5): Record<string, unknown> | null {
  type Card = { title: string; id?: string; owner?: string; note?: string };
  const by: Record<string, Card[]> = { open: [], active: [], blocked: [], done: [] };
  let dropped = 0;
  for (const line of String(text || "").split("\n")) {
    const m = TODO_ITEM.exec(line);
    if (!m) continue;
    const mark = m[1]!;
    if (mark === "-") {
      dropped++;
      continue;
    }
    let rest = (m[2] ?? "").trim();
    const card: Card = { title: "" };
    const idm = /^#(\d+)(?:\s+|$)/.exec(rest);
    if (idm) (card.id = `#${idm[1]}`), (rest = rest.slice(idm[0].length));
    for (let t = TODO_TAG.exec(rest); t; t = TODO_TAG.exec(rest)) {
      if (t[1]!.startsWith("@")) card.owner ??= t[1]!.slice(1);
      else card.note ??= `Blocked: ${t[1]!.slice("blocked:".length).trim()}`;
      rest = rest.slice(0, t.index);
    }
    card.title = rest.trim() || "(untitled)";
    const status = mark === " " ? "open" : mark === "/" ? "active" : mark === "!" ? "blocked" : "done";
    if (status !== "blocked") delete card.note;
    by[status]!.push(card);
  }
  const total = by.open!.length + by.active!.length + by.blocked!.length + by.done!.length;
  if (!total) return null;
  const cap = (cards: Card[], n = 50) => ({ cards: cards.slice(0, n), ...(cards.length > n ? { more: cards.length - n } : {}) });
  return {
    progress: true,
    columns: [
      { label: "Open", tone: "dim", ...cap(by.open!) },
      { label: "Claimed", tone: "c1", ...cap(by.active!) },
      { label: "Blocked", tone: "warn", ...cap(by.blocked!) },
      { label: "Done", tone: "ok", compact: true, ...cap([...by.done!].reverse(), doneShown) },
    ],
    ...(dropped ? { caption: `${dropped} dropped` } : {}),
  };
}
const STEP_STATUS = ["done", "active", "todo", "failed", "skipped", "blocked"];
const TONES = ["ok", "warn", "bad", "accent", "dim", "c1", "c2", "c3", "c4", "c5", "c6", "c7", "c8"];
const TABLE_TYPES = ["text", "number", "bar", "spark", "tag", "link", "code"];
const COMPARE_MODES = ["slider", "side", "onion"];

function parseJson(text: string, what: string): any {
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error(`${what} body must be JSON: ${(e as Error).message}`);
  }
}
const optString = (v: unknown, what: string) => {
  if (v != null && typeof v !== "string") throw new Error(`${what} must be a string`);
};

/** CSV or TSV as a table spec: the first row is the header; number-looking cells become numbers. */
export function parseDelimited(text: string, sep = ","): { columns: { label: string }[]; rows: unknown[][] } {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') (cell += '"'), i++;
      else quoted = false;
    } else if (c === '"' && cell === "") quoted = true;
    else if (c === sep) row.push(cell), (cell = "");
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell), rows.push(row), (row = []), (cell = "");
    } else cell += c;
  }
  if (cell !== "" || row.length) row.push(cell), rows.push(row);
  const [head = [], ...body] = rows.filter((r) => r.some((c) => c.trim() !== ""));
  const typed = (s: string) => (/^\s*-?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?\s*$/i.test(s) ? Number(s) : s);
  return { columns: head.map((label) => ({ label: label.trim() })), rows: body.map((r) => r.map(typed)) };
}

/**
 * One tracked item: a title, and an optional number, state, note and link.
 * The page draws it as a sidebar card above Contents. The section title names the tracker.
 */
export function normalizeTracker(s: any): string {
  if (!s || typeof s !== "object" || Array.isArray(s)) throw new Error('tracker needs { "title", "id"?, "state"?, "note"?, "href"? }');
  if (typeof s.title !== "string" || !s.title.trim()) throw new Error("tracker needs a title");
  if (s.id != null && s.id !== "" && typeof s.id !== "string" && !Number.isInteger(s.id)) throw new Error("tracker.id must be text or a whole number");
  for (const k of ["state", "note", "href"]) optString(s[k], k);
  if (s.href && (!/^https?:\/\/\S+$/i.test(s.href) || s.href.length > 2000)) throw new Error("tracker.href must be an http(s) URL");
  const rawId = s.id != null ? String(s.id).trim().replace(/^#/, "") : "";
  const id = rawId ? oneLine(rawId, 24) : undefined;
  return JSON.stringify({
    title: oneLine(s.title, 300),
    ...(id ? { id } : {}),
    ...(s.state?.trim() ? { state: oneLine(s.state, 24) } : {}),
    ...(s.note?.trim() ? { note: oneLine(s.note, 200) } : {}),
    ...(s.href ? { href: s.href } : {}),
  });
}

export const TEAMS_CHAT_TYPES = ["channel", "group", "oneOnOne", "meeting"];
export const WIDGET_TYPES = ["github-pr", "github-issue", "slack-thread", "teams-thread", "email", "imessage", "triage-deck", "reminders", "calendar"] as const;
export const WIDGET_MAX_BYTES = 256 * 1024;
export const WIDGET_MAX_MESSAGES = 50;
export const WIDGET_MAX_COMMENTS = 50;
export const WIDGET_MAX_REACTIONS = 10;
/** Slack hands a message's whole reaction list over; past this many rows it is refused whole. */
export const WIDGET_MAX_SLACK_REACTIONS = 200;
export const WIDGET_MAX_TEXT = 16 * 1024;
export const WIDGET_MAX_EMAIL_BODY = 64 * 1024;
export const WIDGET_MAX_DIFF_LINES = 400;
export const WIDGET_MAX_ACTIONS = 8;
export const WIDGET_MAX_QUICK = 6;
export const WIDGET_MAX_AVATAR_DATA = 32 * 1024;
export const WIDGET_MAX_DECK_ITEMS = 25;
export const WIDGET_MAX_REMINDERS = 50;
export const WIDGET_MAX_EVENTS = 30;
const WIDGET_AVATAR_DATA_RE = /^data:image\/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=]+$/i;
const DIRECT_KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
const DIRECT_OP_RE = /^[a-z][a-z0-9]*(\.[a-z][a-z0-9_]*){0,3}$/;
const DIRECT_MAX_KEYS = 12;
const DIRECT_MAX_BYTES = 2048;
const DIRECT_MAX_STRING = 160;
const SLACK_USER_ID_RE = /^[UWBA][A-Z0-9]{7,15}$/;
const SLACK_CHANNEL_ID_RE = /^[CGD][A-Z0-9]{6,}$/;
const SLACK_WORKSPACE_RE = /^[a-z0-9_-]{1,40}$/;
const DECK_WORKSPACE_RE = /^[A-Za-z0-9 ._-]{1,40}$/;
// A Slack channel as an id when it is one and as a lowercased name otherwise, so a card's
// `#name` and its reply's `name` are the same channel while an id never matches a name.
const slackChannelKey = (value: string): string => {
  const bare = value.trim().replace(/^#/, "");
  return SLACK_CHANNEL_ID_RE.test(bare) ? `id:${bare}` : `name:${bare.toLowerCase()}`;
};
const SLACK_CHANNEL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const SLACK_EMOJI: Record<string, string> = {
  "+1": "\u{1F44D}",
  thumbsup: "\u{1F44D}",
  "-1": "\u{1F44E}",
  thumbsdown: "\u{1F44E}",
  white_check_mark: "\u2705",
  heavy_check_mark: "\u2714\uFE0F",
  heart: "\u2764\uFE0F",
  eyes: "\u{1F440}",
  tada: "\u{1F389}",
  joy: "\u{1F602}",
  pray: "\u{1F64F}",
  raised_hands: "\u{1F64C}",
  fire: "\u{1F525}",
  "100": "\u{1F4AF}",
  rocket: "\u{1F680}",
  smile: "\u{1F604}",
  laughing: "\u{1F606}",
};
const GITHUB_LOGIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i;
const AVATAR_EXTS: [string, string][] = [
  ["jpg", "image/jpeg"],
  ["jpeg", "image/jpeg"],
  ["png", "image/png"],
  ["webp", "image/webp"],
  ["gif", "image/gif"],
];

function readCachedAvatar(cacheDir: string, stem: string): string | undefined {
  try {
    const dir = lstatSync(cacheDir);
    if (!dir.isDirectory() || dir.isSymbolicLink()) return undefined;
  } catch {
    return undefined;
  }
  for (const [ext, mime] of AVATAR_EXTS) {
    const file = join(cacheDir, `${stem}.${ext}`);
    let fd: number | undefined;
    try {
      fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      const st = fstatSync(fd);
      if (!st.isFile() || st.size <= 0 || st.size > 24 * 1024) continue;
      const uri = `data:${mime};base64,${readFileSync(fd).toString("base64")}`;
      if (uri.length <= WIDGET_MAX_AVATAR_DATA) return uri;
    } catch {
      // missing, a symlink, or not a regular file: try the next extension
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
  return undefined;
}

export function slackCachedAvatar(userId: unknown, cacheDir = join(homedir(), ".cache", "slk", "images")): string | undefined {
  if (typeof userId !== "string" || !SLACK_USER_ID_RE.test(userId)) return undefined;
  return readCachedAvatar(cacheDir, `avatar-${userId}`);
}

/** Reads one of slk's per-workspace JSON caches (~/.cache/slk/<prefix>-<workspace>.json) as a plain object. */
function readSlackCache(prefix: string, workspace: unknown, cacheDir: string): Record<string, unknown> | undefined {
  if (typeof workspace !== "string" || !SLACK_WORKSPACE_RE.test(workspace)) return undefined;
  let fd: number | undefined;
  try {
    const dir = lstatSync(cacheDir);
    if (!dir.isDirectory() || dir.isSymbolicLink()) return undefined;
    const file = join(cacheDir, `${prefix}-${workspace}.json`);
    const named = lstatSync(file);
    if (!named.isFile() || named.isSymbolicLink()) return undefined;
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile() || st.size <= 0 || st.size > 2 * 1024 * 1024) return undefined;
    const map = JSON.parse(readFileSync(fd, "utf8"));
    return map && typeof map === "object" && !Array.isArray(map) ? (map as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function slackCachedChannelName(channelId: unknown, workspace: unknown, cacheDir = join(homedir(), ".cache", "slk")): string | undefined {
  if (typeof channelId !== "string" || !SLACK_CHANNEL_ID_RE.test(channelId)) return undefined;
  const map = readSlackCache("channels", workspace, cacheDir);
  for (const [name, id] of Object.entries(map ?? {})) if (id === channelId && SLACK_CHANNEL_NAME_RE.test(name)) return name;
  return undefined;
}

/** The user id slk's users cache gives a display name, only when exactly one user has that name. */
export function slackUserIdIn(users: Record<string, unknown> | undefined, name: unknown): string | undefined {
  if (typeof name !== "string" || !name.trim()) return undefined;
  const ids = Object.entries(users ?? {}).filter(([id, who]) => SLACK_USER_ID_RE.test(id) && who === name.trim()).map(([id]) => id);
  return ids.length === 1 ? ids[0] : undefined;
}

/** slk's per-workspace users map, read once (a widget resolves every message against the same one). */
export function slackUsersCache(workspace: unknown, cacheDir = join(homedir(), ".cache", "slk")): Record<string, unknown> | undefined {
  return readSlackCache("users", workspace, cacheDir);
}

export function slackCachedUserId(name: unknown, workspace: unknown, cacheDir = join(homedir(), ".cache", "slk")): string | undefined {
  return slackUserIdIn(slackUsersCache(workspace, cacheDir), name);
}

/** Matches Teems::Services::AvatarCache#safe_key (~/.cache/teems/avatars/avatar-<safe>.<ext>). */
export function teemsCachedAvatar(userId: unknown, cacheDir = join(homedir(), ".cache", "teems", "avatars")): string | undefined {
  if (typeof userId !== "string") return undefined;
  const safe = userId.trim().toLowerCase().replace(/[^a-z0-9._-]/g, "_");
  if (!safe || safe === "." || safe === ".." || safe.includes("..") || safe.length > 160) return undefined;
  return readCachedAvatar(cacheDir, `avatar-${safe}`);
}

/** Resolves a cached GitHub avatar from ~/.cache/github/avatars/ (e.g. avatar-<login>.<ext> or <login>.<ext>). */
export function githubCachedAvatar(login: unknown, cacheDir = join(homedir(), ".cache", "github", "avatars")): string | undefined {
  if (typeof login !== "string") return undefined;
  const clean = login.trim().replace(/^@/, "").toLowerCase();
  if (!GITHUB_LOGIN_RE.test(clean)) return undefined;
  return readCachedAvatar(cacheDir, `avatar-${clean}`) ?? readCachedAvatar(cacheDir, clean);
}

/**
 * Resolves a contact avatar for an iMessage handle (phone number, email, or name):
 * checks ~/.cache/imsg/avatars/ first, then extracts and caches a 96px JPEG thumbnail
 * from macOS Contacts (AddressBook-v22.abcddb) when available.
 */
export function imessageCachedAvatar(
  handle: unknown,
  {
    cacheDir = join(homedir(), ".cache", "imsg", "avatars"),
    addressBookRoot = join(homedir(), "Library", "Application Support", "AddressBook"),
  }: { cacheDir?: string; addressBookRoot?: string } = {},
): string | undefined {
  if (typeof handle !== "string") return undefined;
  const trimmed = handle.trim();
  if (!trimmed || trimmed.length > 160) return undefined;
  const digits = trimmed.replace(/\D/g, "");
  const isPhone = digits.length >= 7 && !trimmed.includes("@");
  const key = isPhone ? digits.slice(-10) : trimmed.toLowerCase().replace(/[^a-z0-9._-]/g, "_");
  if (!key || key === "." || key === ".." || key.includes("..")) return undefined;

  const cached = readCachedAvatar(cacheDir, `avatar-${key}`);
  if (cached) return cached;

  if (!existsSync(addressBookRoot)) return undefined;
  const dbs: string[] = [];
  const rootDb = join(addressBookRoot, "AddressBook-v22.abcddb");
  if (existsSync(rootDb)) dbs.push(rootDb);
  const sourcesDir = join(addressBookRoot, "Sources");
  if (existsSync(sourcesDir)) {
    try {
      for (const entry of readdirSync(sourcesDir)) {
        const db = join(sourcesDir, entry, "AddressBook-v22.abcddb");
        if (existsSync(db)) dbs.push(db);
      }
    } catch {}
  }
  if (!dbs.length) return undefined;

  const outFile = join(cacheDir, `avatar-${key}.jpg`);
  const script = `
import os, re, sqlite3, subprocess, sys, tempfile, urllib.parse
handle, out_file, *dbs = sys.argv[1:]
digits = re.sub(r"\\D", "", handle)
tail = digits[-10:] if len(digits) >= 7 and "@" not in handle else ""
low = handle.strip().lower()
for db in dbs:
    try:
        con = sqlite3.connect(f"file:{urllib.parse.quote(os.path.abspath(db))}?mode=ro", uri=True)
        rows = con.execute("""
            SELECT r.ZFIRSTNAME, r.ZLASTNAME, r.ZTHUMBNAILIMAGEDATA, p.ZFULLNUMBER, e.ZADDRESS
            FROM ZABCDRECORD r
            LEFT JOIN ZABCDPHONENUMBER p ON p.ZOWNER=r.Z_PK
            LEFT JOIN ZABCDEMAILADDRESS e ON e.ZOWNER=r.Z_PK
            WHERE r.ZTHUMBNAILIMAGEDATA IS NOT NULL AND length(r.ZTHUMBNAILIMAGEDATA) > 100
        """).fetchall()
        con.close()
    except Exception:
        continue
    for fn, ln, blob, ph, em in rows:
        matched = False
        if tail and ph:
            pdig = re.sub(r"\\D", "", ph)
            if len(pdig) >= 7 and pdig[-10:] == tail:
                matched = True
        elif "@" in low and em and em.strip().lower() == low:
            matched = True
        elif not tail and "@" not in low:
            full = f"{fn or ''} {ln or ''}".strip().lower()
            if full == low or (fn or "").strip().lower() == low:
                matched = True
        if not matched:
            continue
        raw = blob[1:] if blob and blob[0] == 1 else blob
        if not raw or raw[:2] not in (b"\\xff\\xd8", b"\\x89P"):
            continue
        parent = os.path.dirname(out_file)
        if os.path.islink(parent):
            continue
        os.makedirs(parent, mode=0o700, exist_ok=True)
        with tempfile.NamedTemporaryFile(suffix=".img", delete=False) as tf:
            tf.write(raw)
            src = tf.name
        with tempfile.NamedTemporaryFile(dir=parent, prefix=".tmp-", suffix=".jpg", delete=False) as tf:
            tmp = tf.name
        try:
            subprocess.run(["sips", "-Z", "96", "-s", "format", "jpeg", "-s", "formatOptions", "75", src, "--out", tmp],
                           check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            os.chmod(tmp, 0o600)
            os.replace(tmp, out_file)
            sys.exit(0)
        finally:
            for p in (src, tmp):
                try: os.unlink(p)
                except OSError: pass
sys.exit(1)
`;
  try {
    const r = spawnSync("python3", ["-c", script, trimmed, outFile, ...dbs], { timeout: 4000, stdio: "ignore" });
    if (r.status === 0) return readCachedAvatar(cacheDir, `avatar-${key}`);
  } catch {}
  return undefined;
}

const EXTERNAL_BANNER_START = "ZjQcmQRYFpfptBannerStart";
const EXTERNAL_BANNER_END = "ZjQcmQRYFpfptBannerEnd";

export function hasExternalSenderBanner(text: unknown): boolean {
  const low = String(text ?? "").toLowerCase();
  return low.includes(EXTERNAL_BANNER_START.toLowerCase()) || low.includes(EXTERNAL_BANNER_END.toLowerCase());
}

export function withoutExternalBanner(text: string): string {
  const html = String(text ?? "");
  const start = EXTERNAL_BANNER_START.toLowerCase();
  const end = EXTERNAL_BANNER_END.toLowerCase();
  const low = html.toLowerCase();
  if (!low.includes(start) && !low.includes(end)) return html;
  const inTag = new Uint8Array(html.length);
  for (let i = 0; i < html.length; i++) {
    if (html[i] !== "<" || !/[a-zA-Z/!]/.test(html[i + 1] ?? "")) continue;
    let j = i + 1;
    let quote = "";
    for (; j < html.length; j++) {
      const ch = html[j];
      if (quote) {
        if (ch === quote) quote = "";
      } else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === ">") break;
    }
    if (j >= html.length) break;
    inTag.fill(1, i, j + 1);
    i = j;
  }
  const chars: number[] = [];
  let textOnly = "";
  for (let i = 0; i < html.length; i++) {
    if (inTag[i]) continue;
    chars.push(i);
    textOnly += html[i];
  }
  let scan = textOnly.toLowerCase();
  const cuts: Array<[number, number]> = [];
  const blank = (from: number, to: number) => {
    cuts.push([from, to]);
    scan = scan.slice(0, from) + " ".repeat(to - from) + scan.slice(to);
  };
  for (let guard = 0; guard < 20; guard++) {
    const at = scan.indexOf(start);
    if (at < 0) break;
    const at2 = scan.indexOf(end, at + start.length);
    blank(at, at2 < 0 ? at + start.length : at2 + end.length);
  }
  for (let guard = 0; guard < 20; guard++) {
    const at = scan.indexOf(end);
    if (at < 0) break;
    blank(at, at + end.length);
  }
  if (!cuts.length) return html;
  const drop = new Uint8Array(html.length);
  for (const [from, to] of cuts)
    for (let k = from; k < to; k++) {
      const at = chars[k];
      if (at !== undefined) drop[at] = 1;
    }
  let out = "";
  for (let i = 0; i < html.length; i++) if (!drop[i]) out += html[i];
  return out;
}

/**
 * A widget: one JSON object the page draws natively (a GitHub pull request or
 * issue, a Slack or Teams thread, an email, an iMessage thread) with its own
 * composer. A widget never acts: each control hands a short prompt back to pi,
 * where the usual approvals still apply.
 *
 * The body is checked and trimmed here, so the page only ever sees strings it
 * renders as text: a colour must be #rrggbb or a tone name, a link http(s), and
 * the caps keep one spec inside both the 2 MB body limit and Botsun's 256 KB
 * canvas limit. A message's own text may keep its newlines; everything that is
 * a label is flattened to one line.
 */
export function normalizeWidget(s: any, signHtml?: ImageSigner, slackCacheDir?: string): string {
  if (!s || typeof s !== "object" || Array.isArray(s)) throw new Error('widget needs a JSON object with a "type"');
  const type = s.type;
  if (typeof type !== "string" || !(WIDGET_TYPES as readonly string[]).includes(type)) throw new Error(`widget.type must be one of ${WIDGET_TYPES.join(", ")}`);

  // A label: one line, cut to max, optional.
  const line = (v: unknown, where: string, max: number): string | undefined => {
    optString(v, where);
    return typeof v === "string" && v.trim() ? oneLine(v, max) : undefined;
  };
  const need = (v: unknown, where: string, max: number): string => {
    const out = line(v, where, max);
    if (!out) throw new Error(`${where} is required`);
    return out;
  };
  // A body or a message: keeps its lines, capped at max (default WIDGET_MAX_TEXT).
  const body = (v: unknown, where: string, max = WIDGET_MAX_TEXT): string => {
    if (v == null || v === "") return "";
    if (typeof v !== "string") throw new Error(`${where} must be a string`);
    const text = v.replace(/\r\n?/g, "\n");
    if (Buffer.byteLength(text) > max) throw new Error(`${where} is over ${max / 1024} KB`);
    return text;
  };
  const color = (v: unknown, where: string): string | undefined => {
    optString(v, where);
    if (typeof v !== "string") return undefined;
    if (/^#[0-9a-f]{6}$/i.test(v)) return v;
    if (TONES.includes(v)) return v;
    return undefined; // never carried into a style
  };
  const href = (v: unknown, where: string): string | undefined => {
    optString(v, where);
    return typeof v === "string" && /^https?:\/\/\S+$/i.test(v) && v.length <= 2000 ? v : undefined;
  };
  // A Join or an Open link leaves the page, so it is https or nothing.
  const httpsHref = (v: unknown, where: string): string | undefined => {
    const out = href(v, where);
    return out && /^https:\/\/\S+$/i.test(out) ? out : undefined;
  };
  // A mail Open link: https, or the app scheme a mail client hands out. Never plain http.
  const openHref = (v: unknown, where: string): string | undefined => {
    optString(v, where);
    if (typeof v !== "string") return undefined;
    const out = v.trim();
    return out.length <= 2000 && /^(?:https:\/\/\S+|(?:message|ms-outlook):\S*)$/i.test(out) ? out : undefined;
  };
  const messageId = (v: unknown, where: string): string | undefined => {
    optString(v, where);
    const out = typeof v === "string" ? v.trim() : "";
    if (!out) return undefined;
    const wrapped = out.startsWith("<") || out.endsWith(">");
    if (wrapped && !(out.startsWith("<") && out.endsWith(">"))) throw new Error(`${where} must be a Message-ID like <local@domain>`);
    const bare = wrapped ? out.slice(1, -1) : out;
    if (!/^[!-;=?-~]{3,254}$/.test(bare) || !bare.includes("@")) throw new Error(`${where} must be a Message-ID like <local@domain>`);
    return bare;
  };
  const unread = (v: unknown, where: string): boolean | undefined => {
    if (v == null) return undefined;
    if (typeof v !== "boolean") throw new Error(`${where} must be true or false`);
    return v;
  };
  const avatarData = (v: unknown, where: string, fallback?: () => string | undefined): string | undefined => {
    optString(v, where);
    if (typeof v === "string" && v.length <= WIDGET_MAX_AVATAR_DATA && WIDGET_AVATAR_DATA_RE.test(v)) return v;
    return fallback?.();
  };
  const int = (v: unknown, where: string, max = Number.MAX_SAFE_INTEGER): number | undefined => {
    if (v == null || v === "") return undefined;
    const n = typeof v === "string" && /^\s*\d+\s*$/.test(v) ? Number(v.trim()) : v;
    if (!isNum(n) || !Number.isInteger(n) || n < 0) throw new Error(`${where} must be a whole number`);
    if (n > max) throw new Error(`${where} is over ${max}`);
    return n;
  };
  const issueNumber = (v: unknown, where: string): number | undefined => (typeof v === "string" ? int(v.replace(/^\s*#/, "").trim(), where) : int(v, where));
  const list = (v: unknown, where: string, max: number): any[] => {
    if (v == null) return [];
    if (!Array.isArray(v)) throw new Error(`${where} must be an array`);
    if (v.length > max) throw new Error(`${where} takes at most ${max}`);
    return v;
  };
  const reactions = (v: unknown, where: string, slack = false) => {
    const rows: { e: string; n: number; on: boolean }[] = [];
    if (v == null) return rows;
    if (!Array.isArray(v)) throw new Error(`${where} must be an array`);
    if (slack && v.length > WIDGET_MAX_SLACK_REACTIONS) throw new Error(`${where} takes at most ${WIDGET_MAX_SLACK_REACTIONS}`);
    if (!slack && v.length > WIDGET_MAX_REACTIONS) throw new Error(`${where} takes at most ${WIDGET_MAX_REACTIONS}`);
    // Slack repeats an emoji (one row per reacting user), so merge by name in one pass.
    const merged = slack ? new Map<string, { e: string; n: number; on: boolean }>() : undefined;
    for (let i = 0; i < v.length; i++) {
      const r: any = v[i];
      if (!r || typeof r !== "object") throw new Error(`${where}[${i}] must be an object`);
      const raw = slack ? need(r.e ?? r.emoji ?? r.name, `${where}[${i}].e`, 48) : need(r.e ?? r.emoji, `${where}[${i}].e`, 16);
      const name = slack ? raw.replace(/:+$/, "").replace(/::skin-tone-[2-6]$/, "").replace(/^:/, "") : raw;
      const e = slack && !/[^ -~]/.test(name) ? (SLACK_EMOJI[name] ?? (/^[a-z0-9_+-]{1,48}$/i.test(name) ? `:${name}:` : raw)) : raw;
      const n = int(slack ? r.n ?? r.count : r.n, `${where}[${i}].n`, 100000) ?? 0;
      const on = r.on === true;
      const seen = merged?.get(e);
      if (seen) {
        seen.n += n;
        seen.on = seen.on || on;
      } else {
        const row = { e, n, on };
        merged?.set(e, row);
        rows.push(row);
      }
    }
    return rows.slice(0, WIDGET_MAX_REACTIONS);
  };
  const mentions = (v: unknown, where: string) => list(v, where, 10).map((m: unknown, i: number) => need(m, `${where}[${i}]`, 80));
  const quick = (v: unknown, where: string) => list(v, where, WIDGET_MAX_QUICK).map((q: unknown, i: number) => need(q, `${where}[${i}]`, 200));
  const directValue = (v: unknown, where: string, depth: number): unknown => {
    if (typeof v === "string") {
      if (v.length > DIRECT_MAX_STRING) throw new Error(`${where} is over ${DIRECT_MAX_STRING} characters`);
      return v;
    }
    if (typeof v === "number") {
      if (!Number.isFinite(v)) throw new Error(`${where} must be a finite number`);
      return v;
    }
    if (typeof v === "boolean") return v;
    if (depth >= 2 || !v || typeof v !== "object" || Array.isArray(v)) throw new Error(`${where} must be text, a number, true/false or an object`);
    const out: Record<string, unknown> = Object.create(null);
    const keys = Object.keys(v as Record<string, unknown>);
    if (keys.length > DIRECT_MAX_KEYS) throw new Error(`${where} takes at most ${DIRECT_MAX_KEYS} keys`);
    for (const k of keys) {
      if (!DIRECT_KEY_RE.test(k)) throw new Error(`${where}.${k} is not a plain key`);
      out[k] = directValue((v as Record<string, unknown>)[k], `${where}.${k}`, depth + 1);
    }
    return out;
  };
  const direct = (v: unknown, where: string) => {
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`${where} must be an object`);
    const out = directValue(v, where, 0) as Record<string, unknown>;
    if (typeof out.op !== "string" || !DIRECT_OP_RE.test(out.op)) throw new Error(`${where}.op must be a dotted lowercase op such as mail.archive`);
    if (Buffer.byteLength(JSON.stringify(out)) > DIRECT_MAX_BYTES) throw new Error(`${where} is over ${DIRECT_MAX_BYTES} bytes`);
    return out;
  };
  const actions = (v: unknown, where = "actions") =>
    list(v, where, WIDGET_MAX_ACTIONS).map((a: any, i: number) => {
      if (!a || typeof a !== "object") throw new Error(`${where}[${i}] must be an object`);
      const prompt = body(a.prompt, `${where}[${i}].prompt`);
      const act = a.direct == null ? undefined : direct(a.direct, `${where}[${i}].direct`);
      if (act && (act.op === "slack.reply" || act.op === "mail.reply" || "text" in act)) throw new Error(`${where}[${i}].direct: a typed reply comes from the composer, never a button`);
      if (!prompt.trim() && !act) throw new Error(`${where}[${i}] needs a prompt or a direct action`);
      return { label: need(a.label, `${where}[${i}].label`, 40), prompt: prompt.slice(0, 3800), ...(act ? { direct: act } : {}), ...(a.role === "flag" || a.role === "trash" || a.role === "archive" || a.role === "read" ? { role: a.role } : {}), style: a.style === "primary" ? "primary" : "plain" };
    });
  // A typed reply is sent by the card's own composer, so its op must match the card. Only a
  // slack-thread card (the one that passes a card channel) can slack.reply, and only to its own
  // channel and workspace, so a card showing #eng-platform can never post somewhere else: the
  // composer's "Sends to" line is built from this same channel and is the only place the user
  // sees it. A triage-deck item has no channel of its own, so its slack.reply is dropped and its
  // sendPrompt (the prompt the composer would send to pi instead) stays. An email card and a
  // triage-deck item can only mail.reply, and a slack-thread card refuses that.
  const replyAddress = (to: unknown) => {
    if (to == null) return {};
    if (typeof to !== "string" || !validRecipient(to)) throw new Error("reply.to must be one email address");
    return { to };
  };
  const replyDirect = (
    v: unknown,
    where: string,
    card: { channel?: string; threadTs?: string; workspace?: string; account?: string; id?: string; messageId?: string },
    dropSlack = false,
  ): Record<string, unknown> | undefined => {
    if (v == null) return undefined;
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`${where} must be an object`);
    const d = (v as any).direct;
    if (d == null) return undefined;
    const out = direct(d, `${where}.direct`) as Record<string, unknown>;
    if (out.op === "mail.reply") {
      if (card.channel) throw new Error(`${where}.direct: a slack-thread card replies with slack.reply, not mail.reply`);
      if (!card.messageId) throw new Error(`${where}.direct: mail.reply needs a messageId`);
      for (const key of ["messageId", "account", "id"] as const) {
        const given = key === "messageId" ? messageId(out[key], `${where}.direct.messageId`) : out[key];
        if (!card[key] || (given != null && String(given) !== String(card[key]))) throw new Error(`${where}.direct.${key} must be the card's own ${key}`);
        out[key] = card[key];
      }
      return out;
    }
    if (out.op === "slack.reply") {
      if (!card.channel) {
        if (dropSlack) return undefined;
        throw new Error(`${where}.direct: slack.reply needs a card channel, so only a slack-thread card can send one`);
      }
      if (card.threadTs && out.thread !== card.threadTs) throw new Error(`${where}.direct.thread must be the card's own threadTs`);
      const channel = typeof out.channel === "string" ? out.channel : "";
      if (slackChannelKey(channel) !== slackChannelKey(card.channel)) {
        throw new Error(`${where}.direct.channel must be the card's own channel`);
      }
      // A channel name like general exists in every workspace, so the reply must name the
      // card's workspace too: without both there is nothing to compare, and slk would fall
      // back to its own default.
      const workspace = typeof out.workspace === "string" ? out.workspace.trim().toLowerCase() : "";
      const own = card.workspace ? card.workspace.trim().toLowerCase() : "";
      if (!workspace || workspace !== own) {
        throw new Error(`${where}.direct.workspace must be the card's own workspace`);
      }
    }
    return out;
  };
  const diff = (v: unknown) => {
    const one = (f: any, where: string) => {
      if (typeof f === "string") return { file: "changes.patch", patch: body(f, where) };
      if (!f || typeof f !== "object" || Array.isArray(f)) throw new Error(`${where} must be { file, patch } or a patch string`);
      return { file: need(f.file ?? f.path, `${where}.file`, 300), patch: body(f.patch, `${where}.patch`) };
    };
    const entries = v == null ? [] : typeof v === "string" || !Array.isArray(v) ? [one(v, "diff")] : v.map((f: unknown, i: number) => one(f, `diff[${i}]`));
    if (entries.length > 20) throw new Error("widget.diff takes at most 20 files");
    const lines = entries.reduce((n, f) => n + f.patch.split("\n").length, 0);
    if (lines > WIDGET_MAX_DIFF_LINES) throw new Error(`a widget diff takes at most ${WIDGET_MAX_DIFF_LINES} lines`);
    return entries;
  };
  const inlineComments = (v: unknown) =>
    list(v, "inlineComments", WIDGET_MAX_COMMENTS).map((c: any, i: number) => {
      if (!c || typeof c !== "object") throw new Error(`inlineComments[${i}] must be an object`);
      return { file: need(c.file, `inlineComments[${i}].file`, 300), line: int(c.line, `inlineComments[${i}].line`) ?? 0, body: body(c.body, `inlineComments[${i}].body`) };
    });
  const buttons: any = s.actions != null ? actions(s.actions) : [];
  const common = {
    type,
    ...(line(s.id, "id", 40) ? { id: oneLine(s.id, 40) } : {}),
    ...(line(s.title, "title", 300) ? { title: oneLine(s.title, 300) } : {}),
    ...(href(s.url, "url") ? { url: s.url } : {}),
    ...(buttons.length ? { actions: buttons } : {}),
  };

  let out: Record<string, unknown>;
  if (type === "github-pr") {
    out = {
      ...common,
      ...(line(s.repo, "repo", 140) ? { repo: oneLine(s.repo, 140) } : {}),
      ...(issueNumber(s.number, "number") != null ? { number: issueNumber(s.number, "number") } : {}),
      ...(line(s.state, "state", 20) ? { state: oneLine(s.state, 20).toLowerCase() } : {}),
      ...(line(s.author, "author", 80) ? { author: oneLine(s.author, 80) } : {}),
      ...(s.createdAt ? { createdAt: line(s.createdAt, "createdAt", 60) } : {}),
      ...(s.commits != null ? { commits: int(s.commits, "commits") } : {}),
      ...(s.revision ? { revision: line(s.revision, "revision", 64) } : {}),
      ...(s.stale ? { stale: line(s.stale, "stale", 40) } : {}),
      ...Object.fromEntries(["checkCount", "failedCount", "runningCount", "threadCount", "reviewCount", "commentCount"].filter(k => s[k] != null).map(k => [k, int(s[k], k)])),
      ...(s.decision ? { decision: line(s.decision, "decision", 40) } : {}),
      ...(s.requested ? { requested: line(s.requested, "requested", 120) } : {}),
      ...(s.edited === true ? { edited: true } : {}),
      ...(s.conflicts === true ? { conflicts: true } : {}),
      ...(s.running === true ? { running: true } : {}),
      ...(s.mergeStatus ? { mergeStatus: line(s.mergeStatus, "mergeStatus", 40) } : {}),
      ...(s.autoAllowed === true ? { autoAllowed: true } : {}),
      ...(s.autoMerge === true ? { autoMerge: true } : {}),
      ...(s.reviews != null ? { reviews: list(s.reviews, "reviews", 30).map((r: any) => ({
        author: need(r?.author, "review author", 80), state: need(r?.state, "review state", 40),
        at: line(r.at, "review time", 60), body: body(r.body, "review body"),
        ...(r.revision ? { revision: line(r.revision, "review revision", 64) } : {}),
      })) } : {}),
      ...(s.threads != null ? { threads: list(s.threads, "threads", 30).map((t: any) => ({
        author: need(t?.author, "thread author", 80), file: need(t.file, "thread file", 300),
        line: int(t.line, "thread line"), resolved: t.resolved === true, commentId: int(t.commentId, "thread comment"),
        at: line(t.at, "thread time", 60), body: body(t.body, "thread body"),
      })) } : {}),
      ...(line(s.chatName, "chatName", 60) ? { chatName: oneLine(s.chatName, 60) } : {}),
      ...(typeof s.mergeable === "boolean" ? { mergeable: s.mergeable } : {}),
      ...(line(s.statusText, "statusText", 180) ? { statusText: oneLine(s.statusText, 180) } : {}),
      ...(s.changedFiles != null ? { changedFiles: int(s.changedFiles, "changedFiles") } : {}),
      ...(line(s.head, "head", 160) ? { head: oneLine(s.head, 160) } : {}),
      ...(line(s.base, "base", 160) ? { base: oneLine(s.base, 160) } : {}),
      ...(int(s.additions, "additions", 1000000) != null ? { additions: int(s.additions, "additions", 1000000) } : {}),
      ...(int(s.deletions, "deletions", 1000000) != null ? { deletions: int(s.deletions, "deletions", 1000000) } : {}),
      ...(body(s.body, "body") ? { body: body(s.body, "body") } : {}),
      ...(Array.isArray(s.checks) ? { checks: list(s.checks, "checks", 30).map((c: any, i: number) => ({ name: need(c?.name, `checks[${i}].name`, 140), status: c?.status === "ok" || c?.status === "bad" ? c.status : "warn", ...(c?.detail ? { detail: line(c.detail, `checks[${i}].detail`, 160) } : {}) })) } : {}),
      ...(Array.isArray(s.comments)
        ? {
            comments: list(s.comments, "comments", WIDGET_MAX_COMMENTS).map((c: any, i: number) => {
              const author = need(c?.author, `comments[${i}].author`, 80);
              const img = avatarData(c?.avatarData ?? c?.avatarUrl, `comments[${i}].avatarData`, () => s.changedFiles == null ? githubCachedAvatar(c?.login ?? author) : undefined);
              return {
                ...(line(c?.id, `comments[${i}].id`, 40) ? { id: oneLine(c.id, 40) } : {}),
                author,
                ...(img ? { avatarData: img } : {}),
                ...(line(c?.at, `comments[${i}].at`, 60) ? { at: oneLine(c.at, 60) } : {}),
                body: body(c?.body, `comments[${i}].body`),
                reactions: reactions(c?.reactions, `comments[${i}].reactions`),
              };
            }),
          }
        : {}),
      ...(s.diff != null ? { diff: diff(s.diff) } : {}),
      ...(s.inlineComments != null ? { inlineComments: inlineComments(s.inlineComments) } : {}),
      ...(body(s.draft, "draft") ? { draft: body(s.draft, "draft") } : {}),
    };
    out.images = signHtml?.prImages?.(out);
  } else if (type === "github-issue") {
    if (!line(s.title, "title", 300)) throw new Error("title is required");
    out = {
      ...common,
      ...(line(s.repo, "repo", 140) ? { repo: oneLine(s.repo, 140) } : {}),
      ...(issueNumber(s.number, "number") != null ? { number: issueNumber(s.number, "number") } : {}),
      ...(s.state != null ? { state: s.state === "closed" ? "closed" : "open" } : {}),
      ...(line(s.author, "author", 80) ? { author: oneLine(s.author, 80) } : {}),
      ...(s.assignees != null ? { assignees: mentions(s.assignees, "assignees") } : {}),
      ...(s.labels != null
        ? {
            labels: list(s.labels, "labels", 12).map((l: any, i: number) => {
              const name = typeof l === "string" ? need(l, `labels[${i}]`, 60) : need(l?.name, `labels[${i}].name`, 60);
              const tone = typeof l === "object" ? color(l?.color, `labels[${i}].color`) : undefined;
              return { name, ...(tone ? { color: tone } : {}), on: typeof l === "object" ? l.on !== false : true };
            }),
          }
        : {}),
      messages: list(s.messages, "messages", WIDGET_MAX_MESSAGES).map((m: any, i: number) => {
        if (!m || typeof m !== "object") throw new Error(`messages[${i}] must be an object`);
        const author = need(m.author, `messages[${i}].author`, 80);
        const img = avatarData(m.avatarData ?? m.avatarUrl, `messages[${i}].avatarData`, () => githubCachedAvatar(m.login ?? author));
        return {
          ...(line(m.id, `messages[${i}].id`, 40) ? { id: oneLine(m.id, 40) } : {}),
          author,
          ...(img ? { avatarData: img } : {}),
          ...(line(m.role, `messages[${i}].role`, 40) ? { role: oneLine(m.role, 40) } : {}),
          ...(line(m.at, `messages[${i}].at`, 60) ? { at: oneLine(m.at, 60) } : {}),
          body: body(m.body, `messages[${i}].body`),
          reactions: reactions(m.reactions, `messages[${i}].reactions`),
        };
      }),
      ...(body(s.draft, "draft") ? { draft: body(s.draft, "draft") } : {}),
    };
  } else if (type === "slack-thread" || type === "teams-thread") {
    // A channel post names its team and subject; a group, 1:1 or meeting chat has neither, and
    // `channel` is the chat's name (the other person's, for a 1:1).
    const teamsWhere = (spec: any): Record<string, string> => {
      if (spec.chatType != null && !TEAMS_CHAT_TYPES.includes(spec.chatType)) {
        throw new Error(`chatType must be one of ${TEAMS_CHAT_TYPES.join(", ")}`);
      }
      if (spec.chatType == null && !line(spec.team, "team", 80)) {
        throw new Error("chatType is required when a teams-thread has no team (group, oneOnOne or meeting)");
      }
      const chatType = spec.chatType ?? "channel";
      const chat = line(spec.chat, "chat", 200);
      if (chat && !/^19:[A-Za-z0-9._:@-]{1,180}$/.test(chat)) throw new Error("chat must be a Teams chat id (19:...)");
      if (chatType === "channel") {
        return { chatType, team: need(spec.team, "team", 80), channel: need(spec.channel, "channel", 80), subject: need(spec.subject, "subject", 160) };
      }
      return {
        chatType,
        channel: need(spec.channel, "channel", 80),
        ...(line(spec.subject, "subject", 160) ? { subject: oneLine(spec.subject, 160) } : {}),
        ...(chat ? { chat } : {}),
      };
    };
    const slackWs = type === "slack-thread" ? (s.workspace ?? s.reply?.direct?.workspace ?? s.reply?.workspace) : undefined;
    const slackDir = slackCacheDir ?? join(homedir(), ".cache", "slk");
    // slk's users cache is up to 2 MB; every message of one widget asks the same workspace, so
    // it is read once here (and only when a name needs a lookup) rather than once per name
    // (up to WIDGET_MAX_MESSAGES times).
    let slackUsers: Record<string, unknown> | undefined;
    let slackUsersRead = false;
    const usersOf = () => {
      if (!slackUsersRead) {
        slackUsersRead = true;
        slackUsers = slackUsersCache(slackWs, slackDir);
      }
      return slackUsers;
    };
    const messages = list(s.messages, "messages", WIDGET_MAX_MESSAGES).map((m: any, i: number) => {
      if (!m || typeof m !== "object") throw new Error(`messages[${i}] must be an object`);
      const img = avatarData(
        m.avatarData ?? m.avatarUrl,
        `messages[${i}].avatarData`,
        type === "slack-thread"
          ? () => slackCachedAvatar(m.userId ?? m.user_id ?? slackUserIdIn(usersOf(), m.name ?? m.author), join(slackDir, "images"))
          : () => teemsCachedAvatar(m.userId ?? m.user_id ?? m.email ?? m.upn),
      );
      return {
        ...(line(m.id, `messages[${i}].id`, 40) ? { id: oneLine(m.id, 40) } : {}),
        name: need(m.name ?? m.author, `messages[${i}].name`, 80),
        ...(m.self === true ? { self: true } : {}),
        ...(m.from === "me" ? { from: "me" } : {}),
        ...(line(m.avatar, `messages[${i}].avatar`, 4) ? { avatar: oneLine(m.avatar, 4) } : {}),
        ...(img ? { avatarData: img } : {}),
        ...(color(m.color, `messages[${i}].color`) ? { color: color(m.color, `messages[${i}].color`) } : {}),
        ...(line(m.badge, `messages[${i}].badge`, 24) ? { badge: oneLine(m.badge, 24) } : {}),
        ...(line(m.at, `messages[${i}].at`, 60) ? { at: oneLine(m.at, 60) } : {}),
        ...(line(m.ts, `messages[${i}].ts`, 40) ? { ts: oneLine(m.ts, 40) } : {}),
        text: body(m.text ?? m.body, `messages[${i}].text`),
        reactions: reactions(m.reactions ?? m.rx, `messages[${i}].reactions`, type === "slack-thread"),
      };
    });
    if (!messages.length) throw new Error("messages needs at least one message");
    if (type === "slack-thread") {
      const where = need(s.channel, "channel", 80);
      const reply = replyDirect(s.reply, "reply", {
        channel: where,
        threadTs: line(s.threadTs, "threadTs", 40),
        workspace: line(s.workspace, "workspace", 80),
      });
      const given = line(s.channelName, "channelName", 80);
      const chanId = SLACK_CHANNEL_ID_RE.test(where) ? where : "";
      const cachedId = chanId && !given ? slackCachedChannelName(chanId, oneLine(s.workspace ?? reply?.workspace ?? "", 40), slackCacheDir) : undefined;
      const shown = given ?? (!chanId ? where.replace(/^#/, "") : (cachedId ?? (chanId.startsWith("D") ? "Direct message" : where)));
      const users = s.users != null && typeof s.users === "object" && !Array.isArray(s.users) ? s.users : {};
      const userMap: Record<string, string> = {};
      for (const [id, name] of Object.entries(users as Record<string, unknown>).slice(0, 100)) {
        if (!SLACK_USER_ID_RE.test(id)) continue;
        const who = line(name, `users.${id}`, 80);
        if (who) userMap[id] = who;
      }
      if (s.theme != null && (typeof s.theme !== "object" || Array.isArray(s.theme))) throw new Error("theme must be an object");
      const theme: Record<string, string> = {};
      for (const key of ["bar", "barText", "accent"]) {
        const color = s.theme?.[key];
        if (typeof color === "string" && /^#[0-9a-f]{6}$/i.test(color)) theme[key] = color;
      }
      const image = (value: unknown, kb: number): value is string => typeof value === "string" && value.length <= kb * 1024 && WIDGET_AVATAR_DATA_RE.test(value);
      const emoji: Record<string, string> = Object.create(null);
      let bytes = 0, count = 0;
      if (s.emoji && typeof s.emoji === "object" && !Array.isArray(s.emoji)) {
        for (const [name, src] of Object.entries(s.emoji)) {
          if (!/^[a-z0-9_+'-]{1,100}$/.test(name) || !image(src, 48)) continue;
          if (bytes + src.length > 160 * 1024) break;
          emoji[name] = src;
          bytes += src.length;
          if (++count === 40) break;
        }
      }
      out = {
        ...common,
        ...(Object.keys(theme).length ? { theme } : {}),
        ...(image(s.workspaceIcon, 64) ? { workspaceIcon: s.workspaceIcon } : {}),
        ...(count ? { emoji } : {}),
        ...(line(s.workspace, "workspace", 80) ? { workspace: oneLine(s.workspace, 80) } : {}),
        channel: where,
        channelName: shown,
        ...(Object.keys(userMap).length ? { users: userMap } : {}),
        ...(line(s.threadTs, "threadTs", 40) ? { threadTs: oneLine(s.threadTs, 40) } : {}),
        messages,
        ...(s.quickReplies != null ? { quickReplies: quick(s.quickReplies, "quickReplies") } : {}),
        ...(body(s.draft, "draft") ? { draft: body(s.draft, "draft") } : {}),
        ...(reply ? { reply: { direct: reply } } : {}),
        ...(s.broadcastDefault != null ? { broadcastDefault: s.broadcastDefault === true } : {}),
      };
    } else {
      out = {
        ...common,
        ...(line(s.tenant, "tenant", 80) ? { tenant: oneLine(s.tenant, 80) } : {}),
        ...(line(s.self, "self", 80) ? { self: oneLine(s.self, 80) } : {}),
        ...teamsWhere(s),
        messages,
        ...(s.mentions != null ? { mentions: mentions(s.mentions, "mentions") } : {}),
        ...(body(s.draft, "draft") ? { draft: body(s.draft, "draft") } : {}),
      };
    }
  } else if (type === "email") {
    const addr = (v: unknown, where: string) => {
      if (v == null) return undefined;
      if (typeof v === "string") return need(v, where, 400);
      if (typeof v === "object" && !Array.isArray(v)) {
        const name = line((v as any).name, `${where}.name`, 120);
        const address = line((v as any).addr ?? (v as any).address, `${where}.addr`, 200);
        if (!name && !address) throw new Error(`${where} needs a name or an addr`);
        return { ...(name ? { name } : {}), ...(address ? { addr: address } : {}) };
      }
      throw new Error(`${where} must be text or { name, addr }`);
    };
    const addrs = (v: unknown, where: string) => {
      if (v == null) return [];
      if (typeof v === "string") return [need(v, where, 400)];
      return list(v, where, 10).map((a: unknown, i: number) => addr(a, `${where}[${i}]`));
    };
    const attachments = (v: unknown) =>
      list(v, "attachments", 10).map((a: any, i: number) => {
        if (typeof a === "string") return { name: need(a, `attachments[${i}]`, 200) };
        if (!a || typeof a !== "object") throw new Error(`attachments[${i}] must be text or { name, size }`);
        return { name: need(a.name, `attachments[${i}].name`, 200), ...(a.size != null ? { size: need(a.size, `attachments[${i}].size`, 40) } : {}) };
      });
    // A "Name <a@b>" or bare "a@b" sender becomes { name, addr }, so the reply can bind to it.
    const fromText = typeof s.from === "string" ? s.from.trim().match(/^(?:"?([^"<>]*?)"?\s*<([^\s,<>@]+@[^\s,<>@]+)>|([^\s,<>@]+@[^\s,<>@]+))$/) : null;
    const sender = fromText?.[2] ?? fromText?.[3];
    const from = fromText && validRecipient(sender) ? addr({ name: fromText[1] || undefined, addr: sender }, "from") : addr(s.from, "from");
    const draft = s.draft && typeof s.draft === "object" && !Array.isArray(s.draft) ? s.draft : undefined;
    const rawHtml = body(s.bodyHtml, "bodyHtml", WIDGET_MAX_EMAIL_BODY);
    const rawBody = body(s.body, "body", WIDGET_MAX_EMAIL_BODY);
    const external = s.external === true || hasExternalSenderBanner(rawHtml) || hasExternalSenderBanner(rawBody);
    const emailHtml = withoutExternalBanner(rawHtml);
    const look = openHref(s.url, "url");
    const msgId = messageId(s.messageId, "messageId");
    const isUnread = unread(s.unread, "unread");
    const account = line(s.account, "account", 200);
    const reply = replyDirect(s.reply, "reply", { account, id: common.id, messageId: msgId });
    out = {
      ...common,
      ...(external ? { external: true } : {}),
      ...(s.client === "outlook" || s.client === "mail" ? { client: s.client } : {}),
      ...(look ? { url: look } : {}),
      ...(msgId ? { messageId: msgId } : {}),
      ...(isUnread === undefined ? {} : { unread: isUnread }),
      ...(reply ? { reply: { direct: reply, ...replyAddress(s.reply?.to) } } : {}),
      ...(account ? { account } : {}),
      ...(line(s.mailbox, "mailbox", 120) ? { mailbox: oneLine(s.mailbox, 120) } : {}),
      ...(line(s.folder, "folder", 120) ? { folder: oneLine(s.folder, 120) } : {}),
      subject: need(s.subject, "subject", 300),
      ...(from ? { from } : {}),
      ...(s.to != null ? { to: addrs(s.to, "to") } : {}),
      ...(s.cc != null ? { cc: addrs(s.cc, "cc") } : {}),
      ...(line(s.date, "date", 80) ? { date: oneLine(s.date, 80) } : {}),
      body: withoutExternalBanner(rawBody),
      ...(body(s.summary, "summary") ? { summary: body(s.summary, "summary") } : {}),
      ...(emailHtml ? { bodyHtml: signHtml ? signHtml(emailHtml) : emailHtml } : {}),
      ...(body(s.quoted, "quoted", WIDGET_MAX_EMAIL_BODY) ? { quoted: body(s.quoted, "quoted", WIDGET_MAX_EMAIL_BODY) } : {}),
      ...(s.attachments != null ? { attachments: attachments(s.attachments) } : {}),
      ...(draft
        ? {
            draft: {
              ...(draft.mode === "reply" || draft.mode === "reply-all" || draft.mode === "forward" ? { mode: draft.mode } : {}),
              ...(draft.to != null ? { to: addrs(draft.to, "draft.to") } : {}),
              ...(draft.cc != null ? { cc: addrs(draft.cc, "draft.cc") } : {}),
              ...(line(draft.subject, "draft.subject", 300) ? { subject: oneLine(draft.subject, 300) } : {}),
              ...(body(draft.body, "draft.body") ? { body: body(draft.body, "draft.body") } : {}),
            },
          }
        : {}),
    };
    if (!look) delete out.url;
  } else if (type === "triage-deck") {
    const layoutOf = (v: unknown): "list" | "stack" => {
      const out = typeof v === "string" ? v.trim().toLowerCase() : "";
      if (out !== "list" && out !== "stack") throw new Error("layout must be stack or list");
      return out;
    };
    const items = list(s.items, "items", WIDGET_MAX_DECK_ITEMS).map((it: any, i: number) => {
      if (!it || typeof it !== "object" || Array.isArray(it)) throw new Error(`items[${i}] must be an object`);
      const from = line(it.from, `items[${i}].from`, 120);
      optString(it.workspace, `items[${i}].workspace`);
      const workspaceLabel = typeof it.workspace === "string" ? it.workspace.trim() : "";
      if (workspaceLabel && !DECK_WORKSPACE_RE.test(workspaceLabel)) throw new Error(`items[${i}].workspace must be 1-40 letters, digits, spaces, dots, dashes or underscores`);
      const workspace = line(it.workspace, `items[${i}].workspace`, 40);
      const source = need(it.source, `items[${i}].source`, 24).toLowerCase();
      const cached =
        source === "slack"
          ? () => slackCachedAvatar(it.userId ?? it.user_id)
          : source === "teams"
            ? () => teemsCachedAvatar(it.userId ?? it.email ?? it.upn)
            : source === "pr" || source === "github" || source === "issue"
              ? () => githubCachedAvatar(it.login ?? from)
              : () => imessageCachedAvatar(it.handle ?? from);
      const img = avatarData(it.avatarData ?? it.avatarUrl ?? it.avatar, `items[${i}].avatarData`, cached);
      const reply = it.reply && typeof it.reply === "object" && !Array.isArray(it.reply) ? it.reply : undefined;
      const draftPrompt = reply ? body(reply.draftPrompt, `items[${i}].reply.draftPrompt`) : "";
      const sendPrompt = reply ? body(reply.sendPrompt, `items[${i}].reply.sendPrompt`) : "";
      const id = need(it.id, `items[${i}].id`, 40);
      const account = line(it.account, `items[${i}].account`, 200);
      const itemMsgId = messageId(it.messageId, `items[${i}].messageId`);
      const replyAct = replyDirect(reply, `items[${i}].reply`, { account, id, messageId: itemMsgId }, true);
      const itemUnread = unread(it.unread, `items[${i}].unread`);
      const itemHtml = body(it.bodyHtml, `items[${i}].bodyHtml`, WIDGET_MAX_EMAIL_BODY);
      return {
        id,
        source,
        ...(line(it.host, `items[${i}].host`, 80) ? { host: oneLine(it.host, 80) } : {}),
        ...(workspace ? { workspace } : {}),
        ...(account ? { account } : {}),
        ...(line(it.mailbox, `items[${i}].mailbox`, 120) ? { mailbox: oneLine(it.mailbox, 120) } : {}),
        ...(line(it.folder, `items[${i}].folder`, 120) ? { folder: oneLine(it.folder, 120) } : {}),
        ...(line(it.to, `items[${i}].to`, 200) ? { to: oneLine(it.to, 200) } : {}),
        ...(line(it.badge, `items[${i}].badge`, 160) ? { badge: oneLine(it.badge, 160) } : {}),
        ...(from ? { from } : {}),
        ...(img ? { avatarData: img } : {}),
        ...(line(it.at, `items[${i}].at`, 60) ? { at: oneLine(it.at, 60) } : {}),
        title: need(it.title, `items[${i}].title`, 300),
        ...(body(it.summary, `items[${i}].summary`) ? { summary: body(it.summary, `items[${i}].summary`) } : {}),
        ...(body(it.body, `items[${i}].body`, WIDGET_MAX_EMAIL_BODY) ? { body: body(it.body, `items[${i}].body`, WIDGET_MAX_EMAIL_BODY) } : {}),
        ...(itemHtml ? { bodyHtml: signHtml ? signHtml(itemHtml) : itemHtml } : {}),
        ...(httpsHref(it.url, `items[${i}].url`) ? { url: httpsHref(it.url, `items[${i}].url`) } : {}),
        ...(itemMsgId ? { messageId: itemMsgId } : {}),
        ...(itemUnread === undefined ? {} : { unread: itemUnread }),
        ...(reply
          ? {
              reply: {
                ...(line(reply.placeholder, `items[${i}].reply.placeholder`, 80) ? { placeholder: oneLine(reply.placeholder, 80) } : {}),
                ...(draftPrompt.trim() ? { draftPrompt: draftPrompt.slice(0, 3800) } : {}),
                ...(sendPrompt.trim() ? { sendPrompt: sendPrompt.slice(0, 3800) } : {}),
                ...(replyAct ? { direct: replyAct, ...replyAddress(reply?.to) } : {}),
              },
            }
          : {}),
        ...(it.actions != null ? { actions: actions(it.actions, `items[${i}].actions`) } : {}),
      };
    });
    out = {
      ...common,
      ...(line(s.subtitle, "subtitle", 160) ? { subtitle: oneLine(s.subtitle, 160) } : {}),
      ...(s.layout == null ? {} : { layout: layoutOf(s.layout) }),
      items,
    };
  } else if (type === "reminders") {
    const priority = (v: unknown) => (v === "high" ? "high" : v === "low" ? "low" : v === "med" || v === "medium" ? "med" : undefined);
    out = {
      ...common,
      ...(line(s.list, "list", 60) ? { list: oneLine(s.list, 60) } : {}),
      ...(s.canAdd != null ? { canAdd: s.canAdd === true } : {}),
      items: list(s.items, "items", WIDGET_MAX_REMINDERS).map((it: any, i: number) => {
        if (!it || typeof it !== "object" || Array.isArray(it)) throw new Error(`items[${i}] must be an object`);
        const notes = body(it.notes, `items[${i}].notes`);
        const prompt = body(it.prompt, `items[${i}].prompt`);
        return {
          id: need(it.id, `items[${i}].id`, 40),
          title: need(it.title, `items[${i}].title`, 300),
          ...(line(it.list, `items[${i}].list`, 60) ? { list: oneLine(it.list, 60) } : {}),
          ...(line(it.due, `items[${i}].due`, 80) ? { due: oneLine(it.due, 80) } : {}),
          ...(it.overdue === true ? { overdue: true } : {}),
          ...(priority(it.priority) ? { priority: priority(it.priority) } : {}),
          ...(it.done === true ? { done: true } : {}),
          ...(notes ? { notes } : {}),
          ...(it.direct != null ? { direct: direct(it.direct, `items[${i}].direct`) } : {}),
          ...(prompt.trim() ? { prompt: prompt.slice(0, 3800) } : {}),
        };
      }),
    };
  } else if (type === "calendar") {
    const status = (v: unknown) => (v === "accepted" || v === "tentative" || v === "declined" || v === "none" ? v : undefined);
    const rsvp = (v: unknown, where: string) => {
      if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`${where} must be an object`);
      const out: Record<string, unknown> = {};
      for (const key of ["accept", "maybe", "decline"]) {
        const val = (v as Record<string, unknown>)[key];
        if (val == null) continue;
        out[key] = val === true ? true : direct(val, `${where}.${key}`);
      }
      if (!Object.keys(out).length) throw new Error(`${where} needs accept, maybe or decline`);
      return out;
    };
    out = {
      ...common,
      ...(line(s.date, "date", 80) ? { date: oneLine(s.date, 80) } : {}),
      events: list(s.events, "events", WIDGET_MAX_EVENTS).map((ev: any, i: number) => {
        if (!ev || typeof ev !== "object" || Array.isArray(ev)) throw new Error(`events[${i}] must be an object`);
        const prepNote = body(ev.prepNote, `events[${i}].prepNote`);
        return {
          id: need(ev.id, `events[${i}].id`, 40),
          title: need(ev.title, `events[${i}].title`, 300),
          start: need(ev.start, `events[${i}].start`, 20),
          ...(line(ev.end, `events[${i}].end`, 20) ? { end: oneLine(ev.end, 20) } : {}),
          ...(line(ev.calendar, `events[${i}].calendar`, 60) ? { calendar: oneLine(ev.calendar, 60) } : {}),
          ...(color(ev.color, `events[${i}].color`) ? { color: color(ev.color, `events[${i}].color`) } : {}),
          ...(status(ev.status) ? { status: status(ev.status) } : {}),
          ...(ev.now === true ? { now: true } : {}),
          ...(line(ev.countdown, `events[${i}].countdown`, 40) ? { countdown: oneLine(ev.countdown, 40) } : {}),
          ...(httpsHref(ev.joinUrl, `events[${i}].joinUrl`) ? { joinUrl: httpsHref(ev.joinUrl, `events[${i}].joinUrl`) } : {}),
          ...(ev.attendees != null ? { attendees: list(ev.attendees, `events[${i}].attendees`, 12).map((a: unknown, n: number) => need(a, `events[${i}].attendees[${n}]`, 80)) } : {}),
          ...(prepNote ? { prepNote } : {}),
          ...(ev.rsvp != null ? { rsvp: rsvp(ev.rsvp, `events[${i}].rsvp`) } : {}),
        };
      }),
    };
  } else {
    const img = avatarData(s.avatarData ?? s.avatarUrl, "avatarData", () => imessageCachedAvatar(s.handle ?? s.sublabel ?? s.contact));
    out = {
      ...common,
      ...(s.protocol === "sms" || s.protocol === "imessage" ? { protocol: s.protocol } : {}),
      contact: need(s.contact, "contact", 80),
      ...(line(s.sublabel, "sublabel", 80) ? { sublabel: oneLine(s.sublabel, 80) } : {}),
      ...(line(s.avatar, "avatar", 4) ? { avatar: oneLine(s.avatar, 4) } : {}),
      ...(img ? { avatarData: img } : {}),
      messages: list(s.messages, "messages", WIDGET_MAX_MESSAGES).map((m: any, i: number) => {
        if (!m || typeof m !== "object") throw new Error(`messages[${i}] must be an object`);
        return {
          ...(line(m.id, `messages[${i}].id`, 40) ? { id: oneLine(m.id, 40) } : {}),
          from: m.from === "me" ? "me" : "them",
          text: body(m.text, `messages[${i}].text`),
          ...(line(m.at, `messages[${i}].at`, 60) ? { at: oneLine(m.at, 60) } : {}),
          ...(line(m.delivered, `messages[${i}].delivered`, 40) ? { delivered: oneLine(m.delivered, 40) } : {}),
          ...(line(m.tapback, `messages[${i}].tapback`, 16) ? { tapback: oneLine(m.tapback, 16) } : {}),
        };
      }),
      ...(s.quickReplies != null ? { quickReplies: quick(s.quickReplies, "quickReplies") } : {}),
      ...(body(s.draft, "draft") ? { draft: body(s.draft, "draft") } : {}),
    };
  }

  let json = JSON.stringify(out);
  if (type === "github-pr" && out.images && Buffer.byteLength(json) > WIDGET_MAX_BYTES) {
    const images = out.images as Record<string, string>;
    for (const url of Object.keys(images).reverse()) {
      delete images[url];
      if (!Object.keys(images).length) delete out.images;
      json = JSON.stringify(out);
      if (Buffer.byteLength(json) <= WIDGET_MAX_BYTES) break;
    }
  }
  // A theme's emoji (up to 160 KB) and icon (64 KB) can leave too little of the 256 KB budget
  // for the messages themselves; rather than throw away a whole valid thread, drop the extras
  // — emoji, then the workspace icon, then each message's cached avatar, oldest first — until it
  // fits, and only throw if it still doesn't.
  if (type === "slack-thread" && Buffer.byteLength(json) > WIDGET_MAX_BYTES) {
    const o = out as Record<string, unknown>;
    let bytes = Buffer.byteLength(json);
    const drop = (obj: Record<string, unknown>, key: string) => {
      if (typeof obj[key] !== "string") return;
      delete obj[key];
      json = JSON.stringify(out);
      bytes = Buffer.byteLength(json);
    };
    const emoji = o.emoji as Record<string, string> | undefined;
    if (emoji) {
      for (const [key] of Object.entries(emoji).sort(([, a], [, b]) => b.length - a.length)) {
        if (bytes <= WIDGET_MAX_BYTES) break;
        drop(emoji, key);
      }
      if (!Object.keys(emoji).length) {
        delete o.emoji;
        json = JSON.stringify(out);
        bytes = Buffer.byteLength(json);
      }
    }
    if (bytes > WIDGET_MAX_BYTES) drop(o, "workspaceIcon");
    for (const m of o.messages as Record<string, unknown>[]) {
      if (bytes <= WIDGET_MAX_BYTES) break;
      drop(m, "avatarData");
    }
  }
  if (Buffer.byteLength(json) > WIDGET_MAX_BYTES) throw new Error(`a widget spec is at most ${WIDGET_MAX_BYTES / 1024} KB`);
  return json;
}

export function formatDecided(rows: unknown[]): string {
  const lines = rows.slice(0, 50).map((row) => {
    const r = row as Record<string, unknown>;
    const question = oneLine(typeof r.question === "string" ? r.question : "", 160);
    const at = typeof r.at === "string" ? r.at : "";
    return `- ${question} -> ${oneLine(decidedWords(r), 300)}${at ? ` (${at})` : ""}`;
  });
  return `Notes, not approvals. Last 50 decisions in this chat:\n${lines.length ? lines.join("\n") : "- none"}`;
}

export function openQuestionsReminder(questions: unknown[]): string | null {
  const list = (Array.isArray(questions) ? questions : [])
    .filter((q): q is Record<string, unknown> => Boolean(q && typeof q === "object" && typeof (q as Record<string, unknown>).section === "string" && typeof (q as Record<string, unknown>).question === "string"))
    .slice(0, 3)
    .map((q) => `${q.section} "${oneLine(q.question, 100)}"`);
  if (!list.length) return null;
  return `Open questions in this chat: ${list.join("; ")}. If this message answers one, call canvas with that id and answered in this turn.`;
}

/** A decision's answer: the reply's label, and the words written with it. */
export function decidedWords(d: Record<string, unknown>): string {
  const label = typeof d.label === "string" ? d.label : "";
  const note = typeof d.note === "string" ? d.note : "";
  return label && note ? `${label} (${note})` : label || note;
}

const MINE_EVENT = "quiet:mine"; // extensions/quiet: "the next extension input is the owner's", good for 2 s
const MARK_TTL_MS = 2_000;

/** pi's `input` events since the last run started, each with whether the owner sent it. */
export class RunOrigin {
  private inputs: { text: string; mine: boolean }[] = [];
  private webTexts: { text: string; at: number }[] = [];
  private markAt = 0;

  /** quiet:mine: the next extension input within MARK_TTL_MS is the owner's. */
  mark(now = Date.now()) {
    this.markAt = now;
  }
  /** The web canvas is about to send this message of the owner's. */
  web(text: string, now = Date.now()) {
    this.webTexts.push({ text, at: now });
  }
  input(event: { source?: string; text?: string }, now = Date.now()) {
    const text = typeof event.text === "string" ? event.text : "";
    let mine = event.source === "interactive" || event.source === "rpc";
    if (event.source === "extension") {
      this.webTexts = this.webTexts.filter((w) => now - w.at <= MARK_TTL_MS);
      const web = this.webTexts.findIndex((w) => w.text === text);
      if (web >= 0) {
        this.webTexts.splice(web, 1);
        mine = true;
      } else if (this.markAt && now - this.markAt <= MARK_TTL_MS) {
        this.markAt = 0;
        mine = true;
      }
    }
    this.inputs.push({ text, mine });
  }
  /** Whether the run now starting with `prompt` is the owner's; no when that isn't known. */
  start(prompt: unknown): boolean {
    const seen = this.inputs.splice(0);
    const own = seen.filter((i) => i.text === prompt);
    // A prompt template or another extension may have rewritten the text.
    const from = own.length ? own : seen;
    return from.length > 0 && from.every((i) => i.mine);
  }
  settled() {
    this.inputs = [];
  }
}

/** A canvas call in few words: what the terminal and the status digest show. */
export function canvasCallText(a: { id?: unknown; kind?: unknown; remove?: unknown; answered?: unknown; decided?: unknown }): string {
  if (a.decided === true) return "decisions";
  return [a.remove ? "remove" : a.answered != null ? "answered" : a.kind, a.id].filter(Boolean).join(" ");
}

/**
 * A terminal, stats, table or tracker body checked and normalised to the JSON the page
 * draws. Throws with a message that says what to fix. `ext` is the source
 * file's extension when the body came from a path (.csv/.tsv for tables).
 */
export function normalizeSpec(kind: string, text: string, ext = "", signHtml?: ImageSigner, needs?: string): string {
  if (kind === "terminal") {
    let s: any;
    try {
      s = JSON.parse(text);
    } catch {}
    // Plain text, or JSON that isn't a spec (a command's own JSON output), is the output itself.
    if (!s || typeof s !== "object" || Array.isArray(s) || typeof s.output !== "string") s = { output: text };
    optString(s.command, "command");
    optString(s.cwd, "cwd");
    if (s.exit != null && !Number.isInteger(s.exit)) throw new Error("exit must be an integer");
    if (s.duration != null && typeof s.duration !== "string" && !isNum(s.duration)) throw new Error("duration must be seconds or text");
    // started + running: a command still going (the page ticks its elapsed time).
    const started = typeof s.started === "string" && !Number.isNaN(Date.parse(s.started)) ? s.started : undefined;
    return JSON.stringify({ command: s.command, cwd: s.cwd, exit: s.exit, duration: s.duration, output: s.output, ...(started ? { started, running: s.running === true } : {}) });
  }
  if (kind === "stats") {
    const s = parseJson(text, "stats");
    const items = Array.isArray(s) ? s : s?.items;
    if (!Array.isArray(items) || !items.length) throw new Error("stats needs items: [{ label, value }]");
    if (items.length > 24) throw new Error("stats takes at most 24 items");
    items.forEach((it: any, i: number) => {
      if (!it || typeof it.label !== "string" || !it.label) throw new Error(`items[${i}] needs a label`);
      if (!isNum(it.value) && typeof it.value !== "string") throw new Error(`items[${i}].value must be a number or text`);
      if (it.delta != null && !isNum(it.delta) && typeof it.delta !== "string") throw new Error(`items[${i}].delta must be a number or text`);
      if (it.good != null && !["up", "down", "none"].includes(it.good)) throw new Error(`items[${i}].good must be up, down or none`);
      if (it.spark != null && (!Array.isArray(it.spark) || !it.spark.every((v: unknown) => v === null || isNum(v)))) throw new Error(`items[${i}].spark must be numbers`);
      for (const k of ["unit", "prefix", "note"]) optString(it[k], `items[${i}].${k}`);
    });
    return JSON.stringify({ items });
  }
  if (kind === "tracker") return normalizeTracker(parseJson(text, "tracker"));
  if (kind === "table") {
    const s = ext === ".csv" || ext === ".tsv" ? parseDelimited(text, ext === ".tsv" ? "\t" : ",") : parseJson(text, "table");
    const spec = Array.isArray(s) ? { rows: s } : s;
    if (!spec || !Array.isArray(spec.rows) || !spec.rows.length) throw new Error("table needs rows: [[cells]] or [{ column: cell }]");
    if (spec.rows.length > 5000) throw new Error("a table takes at most 5000 rows");
    if (!spec.rows.every((r: unknown) => r && typeof r === "object")) throw new Error("each row must be an array of cells or an object");
    if (spec.columns != null) {
      if (!Array.isArray(spec.columns) || !spec.columns.length) throw new Error("columns must be a list");
      spec.columns.forEach((c: any, i: number) => {
        if (typeof c === "string") return;
        if (!c || typeof c !== "object" || (typeof c.label !== "string" && typeof c.key !== "string")) throw new Error(`columns[${i}] needs a label`);
        if (c.type != null && !TABLE_TYPES.includes(c.type)) throw new Error(`columns[${i}].type must be one of ${TABLE_TYPES.join(", ")}`);
      });
      const wide = spec.rows.findIndex((r: unknown) => Array.isArray(r) && r.length > spec.columns.length);
      if (wide >= 0) throw new Error(`rows[${wide}] has more cells than there are columns (${spec.columns.length})`);
    }
    return JSON.stringify(spec);
  }
  if (kind === "steps") {
    const s = parseJson(text, "steps");
    const list = Array.isArray(s) ? s : s?.steps;
    if (!Array.isArray(list) || !list.length) throw new Error("steps needs steps: [{ label, status }]");
    if (list.length > 200) throw new Error("steps takes at most 200 steps");
    const steps = list.map((st: any, i: number) => {
      if (typeof st === "string" && st) return { label: st, status: "todo" };
      if (!st || typeof st.label !== "string" || !st.label) throw new Error(`steps[${i}] needs a label`);
      if (st.status != null && !STEP_STATUS.includes(st.status)) throw new Error(`steps[${i}].status must be one of ${STEP_STATUS.join(", ")}`);
      for (const k of ["note", "detail"]) optString(st[k], `steps[${i}].${k}`);
      return { label: st.label, status: st.status ?? "todo", ...(st.note ? { note: st.note } : {}), ...(st.detail ? { detail: st.detail } : {}) };
    });
    if (!Array.isArray(s)) optString(s.title, "title");
    return JSON.stringify({ ...(!Array.isArray(s) && s.title ? { title: s.title } : {}), steps });
  }
  if (kind === "json") {
    parseJson(text, "json");
    return text; // kept as written: the page parses it, and key order and spacing stay the agent's
  }
  if (kind === "pipeline") return normalizePipeline(parseJson(text, "pipeline"));
  if (kind === "kanban") return normalizeKanban(parseJson(text, "kanban"));
  if (kind === "tree") return normalizeTree(parseJson(text, "tree"));
  if (kind === "options") return normalizeOptions(parseJson(text, "options"), needs);
  if (kind === "widget") return normalizeWidget(parseJson(text, "widget"), signHtml);
  if (kind === "timeline") {
    const s = parseJson(text, "timeline");
    const events = Array.isArray(s) ? s : s?.events;
    if (!Array.isArray(events) || !events.length) throw new Error("timeline needs events: [{ at, title }]");
    if (events.length > 1000) throw new Error("a timeline takes at most 1000 events");
    events.forEach((ev: any, i: number) => {
      if (!ev || typeof ev.title !== "string" || !ev.title) throw new Error(`events[${i}] needs a title`);
      if (ev.at != null && typeof ev.at !== "string" && !isNum(ev.at)) throw new Error(`events[${i}].at must be an ISO time, epoch ms or text`);
      if (ev.tone != null && !TONES.includes(ev.tone)) throw new Error(`events[${i}].tone must be one of ${TONES.join(", ")}`);
      for (const k of ["note", "tag"]) optString(ev[k], `events[${i}].${k}`);
    });
    if (!Array.isArray(s)) {
      optString(s.caption, "caption");
      if (s.order != null && !["time", "given"].includes(s.order)) throw new Error("order must be time or given");
    }
    return JSON.stringify(Array.isArray(s) ? { events } : { events, caption: s.caption, order: s.order });
  }
  throw new Error(`${kind} has no spec`);
}

/** compare's optional body: labels for the two images and the starting view. */
export function compareOptions(body: string | undefined): { labels?: [string, string]; mode?: string } {
  if (!body?.trim()) return {};
  const s = parseJson(body, "compare");
  if (!s || typeof s !== "object" || Array.isArray(s)) throw new Error("compare body must be a JSON object");
  if (s.labels != null && !(Array.isArray(s.labels) && s.labels.length === 2 && s.labels.every((l: unknown) => typeof l === "string"))) throw new Error("labels must be two strings: [before, after]");
  if (s.mode != null && !COMPARE_MODES.includes(s.mode)) throw new Error(`mode must be one of ${COMPARE_MODES.join(", ")}`);
  return { ...(s.labels ? { labels: s.labels } : {}), ...(s.mode ? { mode: s.mode } : {}) };
}

const CHART_TYPES = ["bar", "line", "area", "scatter", "pie", "donut"];
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** Why a chart spec won't draw, or "" when it will. The message is for the agent to fix it. */
export function checkChart(text: string): string {
  let s: any;
  try {
    s = JSON.parse(text);
  } catch (e) {
    return `chart body must be JSON: ${(e as Error).message}`;
  }
  if (!s || typeof s !== "object" || Array.isArray(s)) return "chart body must be a JSON object";
  if (!CHART_TYPES.includes(s.type)) return `chart type must be one of ${CHART_TYPES.join(", ")}`;
  if (!Array.isArray(s.series) || !s.series.length) return "chart needs series: [{ name, data: [...] }]";
  if (s.series.length > 12) return "a chart takes at most 12 series";
  const scatter = s.type === "scatter";
  for (const [i, x] of s.series.entries()) {
    if (!x || !Array.isArray(x.data)) return `series[${i}].data must be an array`;
    if (x.data.length > 5000) return `series[${i}] has over 5000 points`;
    const ok = scatter
      ? x.data.every((p: any) => (Array.isArray(p) ? isNum(p[0]) && isNum(p[1]) : p && isNum(p.x) && isNum(p.y)))
      : x.data.every((v: unknown) => v === null || isNum(v));
    if (!ok) return scatter ? `series[${i}].data must be [x, y] pairs of numbers` : `series[${i}].data must be numbers (null for a gap)`;
  }
  if (!scatter) {
    if (!Array.isArray(s.labels) || !s.labels.length) return "chart needs labels: one per data point";
    const n = s.labels.length;
    const bad = s.series.findIndex((x: any) => x.data.length !== n);
    if (bad >= 0) return `series[${bad}] has ${s.series[bad].data.length} values but there are ${n} labels`;
  }
  if ((s.type === "pie" || s.type === "donut") && (s.series.length > 1 || s.series[0].data.some((v: unknown) => isNum(v) && v < 0)))
    return `${s.type} takes one series of values that aren't negative`;
  return "";
}

// ── Canvas help (exact fields on request and on a wrong call) ──
// One copy of every kind's and widget type's exact fields: the always-loaded
// description is only a menu, `kind: "help"` returns these, and every
// validation error appends the matching one so the second try is right.
// Description lines are built from KIND_WHEN/KIND_SHAPE; e.g. - pipeline: agents/stages (ask=waits for the user).
const KIND_WHEN: Record<string, string> = {
  markdown: "prose/lists/short tables (GFM, ```mermaid)",
  table: ">~20 rows",
  stats: "headline numbers",
  chart: "trends/compare",
  terminal: "output/failures",
  steps: "live plan",
  options: "decide (not pros/cons table)",
  code: "walk file not fence",
  diff: "patch or git changes",
  image: "screenshot/photo",
  mermaid: "flows/structure",
  compare: "before/after screenshots",
  pipeline: "agents/stages (ask=waits for the user)",
  kanban: "queue by state",
  tracker: "one PR/issue card",
  timeline: "dated events",
  tree: "repo/touched files",
  json: "API reply/config",
  widget: "Slack/Teams/email/GitHub cards",
  html: "interactive (sliders/what-if)",
  "html-plan": "/html-plan packed page",
  pdf: "path .pdf",
  video: "UI flow/bug recording path",
};

const KIND_SHAPE: Record<string, string> = {
  markdown: "body/path",
  table: ".csv/.tsv path or {columns,rows,sort?,caption?}",
  stats: "[{label,value,unit?,delta?,good?:up|down|none,note?}]",
  chart: "{type:bar|line|area|scatter|pie|donut,labels,series:[{name,data}]}; null=gap; scatter [x,y]",
  terminal: "raw or {command,output,exit,duration,cwd}",
  steps: "[{label,status:done|active|todo|failed|skipped|blocked,note?,detail?}]; string=todo",
  options: "{question?,options:[{label,summary?,pros?,cons?,cost?,recommended?:true,pick?:'text its button sends'}]}, 2-6",
  code: 'path+body? {lines,highlight,notes}',
  diff: "body/path or ref/paths/repo",
  image: "path png/jpg/gif/webp/svg",
  mermaid: "body/path source",
};

const KIND_SPECS: Record<string, string> = {
  markdown: "body or path; GFM markdown, ```mermaid fences.",
  html:
    'body or path; interactive page in sandboxed frame (no network). CSS vars: --ink --dim --line --soft --card --accent --ok --warn --bad --c1..--c8 (--bg --code --font --mono --radius). Classes: k-row k-col k-grid k-card k-stat(b+span) k-field k-muted k-tag k-ok k-warn k-bad k-bar(>i) k-accent k-btn k-mono. Styled .primary buttons, inputs, sliders, tables. Opt out kit: <meta name="canvas-kit" content="off">.',
  "html-plan": "path to a packed /html-plan file.",
  image: "path png/jpg/gif/webp/svg (<=20 MB).",
  mermaid: "body or path; mermaid diagram source.",
  chart:
    "JSON body or path: {type: bar|line|area|scatter|pie|donut, labels?, series:[{name, data, color?}], stacked?, horizontal?, x?:{label}, y?:{label,unit,prefix,min,max}, height?, caption?}. Non-scatter needs labels, one per point; series data numbers or null gap, max 5000 points; scatter data [x,y] pairs and omits labels; pie/donut one non-negative series; max 12 series; use meaningful colors only.",
  terminal:
    "raw output text, or JSON {command?, output, exit?, duration?, cwd?, started?, running?}; exit integer; duration seconds or text; started ISO with running true; ANSI colours, long output folded, filter box.",
  stats:
    "JSON array or {items}: [{label, value, unit?, prefix?, delta?, good?: up|down|none, spark?: (number|null)[], note?}], max 24 items; value/delta number or text.",
  table:
    "path .csv/.tsv or JSON body: {columns?: [{label, key?, type?: text|number|bar|spark|tag|link|code, unit?, prefix?}] | [string], rows: [[cells]] | [{column: cell}], sort?: {column, desc?}, caption?}; max 5000 rows; each row cells <= columns; types inferred when omitted; spark is number[], link is URL or {text, href}.",
  compare:
    "paths: [before, after] image files (png/jpg/gif/webp/svg, <=20 MB each); body? JSON {labels?: [before, after], mode?: slider|side|onion}.",
  steps:
    "JSON array or {title?, steps}: steps [{label, status?: done|active|todo|failed|skipped|blocked, note?, detail?}]; string step = todo; max 200.",
  pipeline:
    "JSON array or {title?, stages}: stages [{label, note?, status?: todo|active|done|back|ask|failed|skipped, steps?: [{label, note?, badge?, status?}] | lanes?: [{label?, steps: [{label, note?, badge?, status?}]}], loop?: {label, note?} | string}]. Max 16 stages, 8 lanes, 8 steps/lane; steps or lanes not both; loop needs >=2 steps in first lane; lanes parallel, loop revision arc last->first.",
  kanban:
    "JSON array or {title?, progress?: true, columns, caption?}: columns [{label, tone?, limit?, more?, compact?, cards: [string | {title, id?, note?, tag?, owner?, tone?, href?}]}]. Max 8 columns, 50 cards/column, 200 cards; limit >=1; more >=0; href http(s); tone ok|warn|bad|accent|dim|c1..c8; card text takes `code`, **bold**, [links](https://..).",
  json: "any JSON body or .json path; kept as written.",
  timeline:
    "JSON array or {events, caption?, order?: time|given}: events [{at?: ISO time|epoch ms|text, title, note?, tag?, tone?}], max 1000; dates grouped by day when order time.",
  diff:
    "body/path unified patch, or git ref (default HEAD; commit, a..b, staged), paths?, repo? (cwd); max 2 MB; needs @@ hunks; secret-looking files omitted.",
  code:
    'path required (text file, <=2 MB); body? JSON {lines?: "40-80"|"42"|number, highlight?: ["42","50-52"], notes?: [{lines, text, tone?}], lang?, caption?}; max 2000 lines shown; max 50 notes; tone ok|warn|bad|accent|dim|c1..c8; note text takes `code`, **bold**, links.',
  tree:
    "JSON {root?, caption?, title?, entries} or array: entries {path: added|changed|deleted|renamed|moved|note|{tag?, note?}} or [{path, tag?, note?}] or [path]; trailing / folder; max 2000 entries; tags added|changed|deleted|renamed|moved.",
  options:
    "JSON {question?, caption?, options} or options array: options [{label, summary?, pros?: [string], cons?: [string], cost?, scores?: {criterion: 0-5}, recommended?: true, pick?}]. 2-6 options (0-3 with needs); max 12 pros/cons, 8 scores criteria; at most one recommended; pick = Pick button prompt (default 'Go with option B: <label>').",
  widget:
    "JSON {type, ...}: types github-pr, github-issue, slack-thread, teams-thread, email, imessage, triage-deck, reminders, calendar. Ask help widget <type> for its fields.",
  pdf: "path .pdf (<=50 MB).",
  video: "path .mp4/.m4v/.webm/.mov (<=200 MB).",
  tracker:
    "JSON {title, id?, state?, note?, href?}; section title names it; wide card above Contents; unique id each.",
};

const DIRECT_OPS_SPEC =
  "Actions/reply: actions [{label, prompt?, direct?: {op, ...}, role?: flag|trash|archive|read, style?: primary|plain}] max 8; prompt is a short editable instruction to pi; each action needs prompt or direct; omit actions text; Send fills reply.direct text; direct acts immediately (no prompt/turn), pi gets one fixed line next turn; a typed reply comes from the composer, never a direct action with text or op slack.reply/mail.reply. reply {to?, direct?}: reply.to one email address; slack.reply only on slack-thread card's own channel+workspace+threadTs; mail.reply only on email/triage-deck, needs card account+id+messageId, INBOX only, template matches one reply.to address (email default from.addr, deck required). Direct ops: slack.read {workspace,channel}; slack.reply {workspace,channel,thread?,text?}; mail.archive|mail.read|mail.trash {account,id,messageId?} INBOX uid (pass card messageId for 409 on reuse); mail.body {account,id,folder?,messageId?,html?} read-only text (INBOX default or account archive); mail.reply {account,id,messageId,text?}; mail.undo {account,token}; outlook.archive|outlook.read|outlook.trash {id} (Outlook card teems short or Graph id).";

const WIDGET_COMMON_SPEC =
  "Common widget fields: id?, title?, url? (http/https), actions? (see below); GitHub PR diff?: string|{file|path, patch}, inlineComments?: [{file, line?, body}]. " + DIRECT_OPS_SPEC;

const WIDGET_SPECS: Record<string, string> = {
  "github-pr":
    "Fields: repo?, number? (int or '#N'), state?, author?, createdAt?, commits?, revision?, stale?, checkCount?, failedCount?, runningCount?, threadCount?, reviewCount?, commentCount?, decision?, requested?: string, edited?, conflicts?, running?, mergeStatus?, autoAllowed?, autoMerge?, reviews?: [{author, state, at?, body?, revision?}] (max 30), threads?: [{author, file, line?, resolved?, commentId?, at?, body?}] (max 30), chatName?, mergeable?, statusText?, changedFiles?, head?, base?, additions?, deletions?, body?, checks?: [{name, status?: ok|bad|warn, detail?}] (max 30), comments?: [{id?, author, login?, avatarData?|avatarUrl?, at?, body, reactions?}] (max 50), diff?: string|{file|path, patch} (max 20 files, 400 lines), inlineComments?: [{file, line?, body}] (max 50), draft?. Counts ints; url http/https.",
  "github-issue":
    "Fields: title (required), repo?, number? (int or '#N'), state?: open|closed, author?, assignees?: [string] (max 10), labels?: [string|{name, color?, on?}] (max 12), messages?: [{id?, author, login?, avatarData?|avatarUrl?, role?, at?, body, reactions?}] (max 50), draft?.",
  "slack-thread":
    "Fields: channel (required; #name or Slack id), channelName? (group DM: member names), workspace?, users?: {userId: name} (max 100), threadTs?, messages: [{id?, name|author, userId?, user_id?, self?, from?: me, avatar?, avatarData?|avatarUrl?, color?, badge?, at?, ts?, text|body, reactions?: [{e|emoji|name, n?, on?}]}] (max 50; messages in order, parent first, full text only; from slk thread URL --widget), quickReplies?: [string] (max 6), draft?, theme?: {bar?, barText?, accent?} (#rrggbb), workspaceIcon? (data URI <=64KB), emoji?: {name: dataURI} (<=48KB each, max 40/160KB), broadcastDefault?, reply?: {to?, direct: {op: slack.reply, workspace, channel, thread?, text?}}. Top-level channel post alone: threadTs=reply.direct.thread=its ts; DM/group DM top-level run: ordered posts not thread, each ts, omit both thread fields.",
  "teams-thread":
    "Fields: chatType?: channel|group|oneOnOne|meeting (required when no team; default channel), team? (required for channel), channel (required; chat name for non-channel, 1:1 other person), subject (required for channel), chat?: '19:...' id, tenant?, self?, messages: [{id?, name|author, userId?|user_id?|email?|upn?, self?, from?: me, avatar?, avatarData?|avatarUrl?, color?, badge?, at?, ts?, text|body, reactions?: [{e|emoji|name, n?, on?}]}] (max 50; reactions max 10), mentions?: [string] (max 10), draft?. Post: team, channel, subject; chat: omit team, require chatType, channel=chat name.",
  email:
    "Fields: subject (required), from?: string|{name, addr|address}, to?, cc?: string|[{name, addr|address}] (max 10), date?, body?, bodyHtml? (<=64KB), summary?, quoted? (<=64KB), attachments?: [string|{name, size?}] (max 10), url? (https or message:/ms-outlook:), messageId? (Message-ID), unread?, external? (true for mail from outside; strips Outlook/Proofpoint banner), client?: outlook|mail, account?, mailbox?, folder?, draft?: {mode?: reply|reply-all|forward, to?, cc?, subject?, body?}, reply?: {to?, direct: {op: mail.reply, account, id, messageId, text?}}. account+id fetch on first expand unless body/bodyHtml given; include summary + bodyHtml + url for emails.",
  imessage:
    "Fields: contact (required), handle?, protocol?: sms|imessage, sublabel?, avatar?, avatarData?|avatarUrl?, messages: [{id?, from?: me|them, text, at?, delivered?, tapback?}] (max 50), quickReplies?: [string] (max 6), draft?.",
  "triage-deck":
    "Fields: title?, subtitle?, layout?: stack|list, items: [{id (required), source (required; email|slack|teams|pr|github|issue|imessage), from?, host?, workspace? (1-40 letters/digits/spaces/._-), account?, mailbox?, folder?, to?, badge?, avatarData?|avatarUrl?|avatar?, userId?, user_id?, email?, upn?, login?, handle?, at?, title (required), summary?, body?, bodyHtml? (<=64KB), url? (https), messageId?, unread?, reply?: {placeholder?, draftPrompt?, sendPrompt?, to?, direct?: mail.*}, actions?}] (max 25). Never sort; at ISO8601/Slack ts/date in viewer time; badge=state; avatarData=small photo data URI; name chip: workspace else account else host. First remaining card + two behind; Trash/Read/Archive, swipe/arrows handle; tap opens full body or summary + Open in <App> for url; list=plain; Send handles, Cancel keeps card. email/deck account+id fetch on first expand unless body/bodyHtml given.",
  reminders:
    "Fields: list?, canAdd?, items: [{id (required), title (required), list?, due?, overdue?, priority?: high|med|low, done?, notes?, direct?, prompt?}] (max 50).",
  calendar:
    "Fields: date?, events: [{id (required), title (required), start (required), end?, calendar?, color?, status?: accepted|tentative|declined|none, now?, countdown?, joinUrl? (https), attendees?: [string] (max 12), prepNote?, rsvp?: {accept?: true|direct, maybe?: true|direct, decline?: true|direct}}] (max 30); rsvp needs accept, maybe or decline.",
};

export const CANVAS_HELP_TOPICS: string[] = [
  ...KINDS,
  "widget",
  ...WIDGET_TYPES.map((t) => `widget ${t}`),
];

/** The exact fields of one kind or widget type, or undefined for an unknown topic. */
export function helpText(topic: string): string | undefined {
  if (topic === "widget") {
    return `kind: widget\n${KIND_WHEN.widget}\n${KIND_SPECS.widget}\n${WIDGET_COMMON_SPEC}`;
  }
  if (topic.startsWith("widget ")) {
    const type = topic.slice(7).trim();
    if ((WIDGET_TYPES as readonly string[]).includes(type)) {
      return `widget type: ${type}. Call: {kind:"widget", id, title, body: JSON {"type":"${type}", ...fields}}\n${WIDGET_SPECS[type]}\n${WIDGET_COMMON_SPEC}`;
    }
  }
  if (KINDS.includes(topic as (typeof KINDS)[number])) return `kind: ${topic}\n${KIND_WHEN[topic]}\n${KIND_SPECS[topic]}`;
  if ((WIDGET_TYPES as readonly string[]).includes(topic)) {
    return helpText(`widget ${topic}`);
  }
  return undefined;
}

/** Parses `body` of a help call: kinds, widget types, "widget <type>", several at once. */
export function parseHelpTopics(body: unknown): { topics: string[]; unknown: string[] } {
  const words = String(body ?? "")
    .split(/[\s,;]+/)
    .map((w) => w.trim())
    .filter(Boolean);
  const topics: string[] = [];
  const unknown: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!.toLowerCase();
    if (w === "widget" && words[i + 1] && (WIDGET_TYPES as readonly string[]).includes(words[i + 1]!.toLowerCase())) {
      topics.push(`widget ${words[i + 1]!.toLowerCase()}`);
      i++;
    } else if (w === "widget") topics.push("widget");
    else if (KINDS.includes(w as (typeof KINDS)[number])) topics.push(w);
    else if ((WIDGET_TYPES as readonly string[]).includes(w)) topics.push(`widget ${w}`);
    else if (w === "all") topics.push(...KINDS, "widget", ...WIDGET_TYPES.map((t) => `widget ${t}`));
    else unknown.push(words[i]!);
  }
  return { topics: [...new Set(topics)], unknown };
}

/** The help block appended to a validation error so the second try is right. */
export function specForError(kind: unknown, body?: unknown): string {
  if (typeof kind === "string" && kind === "widget") {
    let type = "";
    try {
      const parsed = typeof body === "string" ? JSON.parse(body) : body;
      if (parsed && typeof parsed === "object" && typeof (parsed as { type?: unknown }).type === "string") type = (parsed as { type: string }).type;
    } catch {}
    if ((WIDGET_TYPES as readonly string[]).includes(type)) return helpText(`widget ${type}`)!;
    return helpText("widget")!;
  }
  if (typeof kind === "string" && KINDS.includes(kind as (typeof KINDS)[number])) return helpText(kind)!;
  if (typeof kind === "string" && (WIDGET_TYPES as readonly string[]).includes(kind)) return helpText(`widget ${kind}`)!;
  return `Canvas kinds: ${KINDS.join(", ")}. Widget types: ${WIDGET_TYPES.join(", ")}. Ask exact fields with {kind:"help", body:"<kind or widget type>"}.`;
}

const CANVAS_DESCRIPTION = [
  'Live page beside terminal→URL. 1 section/call; same id replaces; remove:true deletes. Args: id(slug a-z 0-9 -),title,kind,body,path(rel cwd),ref/paths/repo(diff),remove,answered(for an options card: the answer in their own words, 1-300 chars; marks it answered and records it),decided(true: last 50 decisions of this chat; notes, not approvals). Help: kind:"help", body:"widget email" (several ok; no section); wrong call shows its fields.',
  ...KINDS.map((k) => `- ${k}: ${KIND_WHEN[k]}${KIND_SHAPE[k] ? `; ${KIND_SHAPE[k]}` : ""}`),
  "Safety: no secrets/tokens/passwords on canvas. Leave auto-* sections alone. direct acts immediately (no prompt/turn; pi gets one line next turn). Confirm: reply only own address/channel/workspace; mail archive/read/trash 409 on reused messageId; mail.reply one reply.to (email default from.addr, deck required).",
].join("\n");

const CANVAS_RULES = [
  "Pick the lightest canvas kind that fits (the tool says when each fits).",
  "Work via other agents (subagents, agent-link handoffs, a pstack run): post a pipeline section when it starts, a step per agent or role, and replace that id as each starts, finishes or sends work back.",
  "Pipeline stages run in order; independent work items moving at once (PRs, packages, repos) are labelled parallel lanes of one stage; for many, a kanban may fit better.",
  "One section per topic, stable id; replace it as the topic changes, never stack versions.",
  "After verifying UI work with screenshots, post the result as an image section, or a compare section when there is a clear before and after.",
  "Body over ~2 KB: write a file and pass path, keeping it out of your context.",
].join("\n");

const CANVAS_EVENT_RULE =
  "On `[event]` (Slack/Teams/Outlook/GitHub) or asked to inspect/reply one: get widget fields with canvas help, then post matching `widget` directly via `canvas` (never codemode); email summary+bodyHtml+url, external:true for outside mail.";

export default function canvas(pi: ExtensionAPI) {
  if (process.env.PI_CANVAS === "0" || process.env.PI_SUBAGENT_CHILD === "1") return;

  let sessionId = "";
  let statusOn = process.env.PI_CANVAS_STATUS !== "0";
  const autoOn = process.env.PI_CANVAS_AUTO !== "0";
  let inflight: AbortController | undefined;
  const tracker = new ActivityTracker();
  const origin = new RunOrigin();
  let lastActivity = "";
  let warned = false;
  let queue: Promise<unknown> = Promise.resolve();
  let rulesGiven = false;
  // Widget help already given with an [event]: many can arrive in one session.
  const eventHelpGiven = new Set<string>();
  const forgetRules = () => {
    rulesGiven = false;
    eventHelpGiven.clear();
  };
  const withRules = <T extends { content?: unknown }>(result: T): T => {
    if (rulesGiven || !result || !Array.isArray(result.content)) return result;
    const at = (result.content as { type?: string; text?: string }[]).findIndex((p) => p?.type === "text");
    if (at < 0) return result;
    rulesGiven = true;
    return {
      ...result,
      content: (result.content as { type?: string; text?: string }[]).map((p, i) => (i === at && p?.type === "text" ? { ...p, text: `${p.text}\n\nCanvas rules:\n${CANVAS_RULES}` } : p)),
    } as T;
  };

  const dir = () => join(canvasRoot(), sessionId);

  /** Write pi's current program state for the page, when it changed. */
  function writeActivity(force = false) {
    if (!sessionId || !existsSync(dir())) return;
    const a = tracker.current();
    const key = JSON.stringify(a);
    if (!force && key === lastActivity) return;
    lastActivity = key;
    try {
      writeAtomic(join(dir(), "activity.json"), JSON.stringify({ ...a, at: new Date().toISOString() }));
    } catch {}
  }

  // The current or last turn (one prompt's run, start to settle): the page
  // marks sections written since it started.
  let turn: { n: number; started: string; ended?: string } | null = null;
  /** Edits and writes codemode scripts made this run, from tool_result (the transcript can drop their paths). */
  let liveNested: FileOp[] = [];
  function writeTurn() {
    if (!turn || !sessionId || !existsSync(dir())) return;
    try {
      writeAtomic(join(dir(), "turn.json"), JSON.stringify(turn));
    } catch {}
  }

  // The Status card's "Last response": rewritten only when it changed.
  /** info.json for the info panel; cheap, so it is rewritten on every event that can change it. */
  function writeInfo(ctx: ExtensionContext) {
    try {
      if (!sessionId || !ctx.hasUI || !existsSync(dir())) return;
      const uni = (globalThis as Record<symbol, { snapshot?: () => unknown } | undefined>)[UNIICHAT_KEY];
      let snap: unknown;
      try {
        snap = uni?.snapshot?.();
      } catch {}
      const info = sessionInfo(ctx.sessionManager.getBranch() || [], {
        model: ctx.model,
        thinking: pi.getThinkingLevel(),
        usage: ctx.getContextUsage(),
        ...(uni ? { uniichat: snap } : {}),
      });
      const body = JSON.stringify(info);
      const p = join(dir(), "info.json");
      const prev = readJson<Record<string, unknown> | null>(p, null);
      if (prev && JSON.stringify({ ...prev, at: undefined }) === body) return;
      writeAtomic(p, JSON.stringify({ ...info, at: new Date().toISOString() }));
    } catch {}
  }

  function writeReply(ctx: ExtensionContext) {
    try {
      const r = lastReply(ctx.sessionManager.getBranch() || []);
      if (!r || !existsSync(dir())) return;
      const p = join(dir(), "reply.json");
      const prev = readJson<{ prompt?: string; text?: string } | null>(p, null);
      if (prev?.text === r.text && prev?.prompt === r.prompt) return;
      writeAtomic(p, JSON.stringify({ ...r, at: new Date().toISOString() }));
    } catch {}
  }

  /** Create the folder and meta.json on first write, never for idle sessions. */
  function ensureDir(ctx: ExtensionContext): string {
    const d = dir();
    const fresh = !existsSync(join(d, "activity.json"));
    mkdirSync(d, { recursive: true, mode: 0o700 });
    if (fresh) writeActivity(true);
    if (fresh) writeTurn();
    const metaPath = join(d, "meta.json");
    const prev = readJson<Record<string, unknown>>(metaPath, {});
    const meta = {
      id: sessionId,
      name: pi.getSessionName() || "",
      cwd: ctx.cwd,
      pid: process.pid,
      started: (prev.started as string) || new Date().toISOString(),
      ...tmuxMeta(),
    };
    // Compare against prev as stored: a stale "ended" from an earlier
    // shutdown must count as a change, so the page shows live again.
    if (JSON.stringify(prev) !== JSON.stringify(meta)) writeAtomic(metaPath, JSON.stringify(meta, null, 2));
    return d;
  }

  const serial = <T>(fn: () => T | Promise<T>): Promise<T> => {
    const next = queue.then(fn, fn);
    queue = next.catch(() => {});
    return next;
  };

  /** Add or replace a markdown (or terminal, or kanban) section; skips identical rewrites so the page does not flash. */
  function putMarkdown(d: string, sec: { id: string; title: string; body: string; by?: "auto"; kind?: "markdown" | "terminal" | "kanban" | "jobs" }): boolean {
    const listPath = join(d, "sections.json");
    const list = readJson<Section[]>(listPath, []);
    const old = list.find((x) => x.id === sec.id);
    const kind = sec.kind ?? "markdown";
    const file = `${sec.id}.${kind === "markdown" ? "md" : SPEC_EXT[kind]}`;
    try {
      if (old && old.file === file && old.title === sec.title && readFileSync(join(d, file), "utf8") === sec.body) return false;
    } catch {}
    if (old && old.file !== file) rmSync(join(d, old.file), { force: true });
    writeAtomic(join(d, file), sec.body);
    const entry: Section = { id: sec.id, title: sec.title, kind, file, at: new Date().toISOString(), ...(sec.by ? { by: sec.by } : {}) };
    writeAtomic(listPath, JSON.stringify(upsertSection(list, entry), null, 2));
    return true;
  }

  const AUTO_SECTIONS_KEPT = 6;

  // ── Running ──
  const RUN_SHOW_AFTER_MS = 5000;
  const RUN_WRITE_EVERY_MS = 1000;
  const RUN_LINES = 200;
  type Live = Run & { shown: boolean; showTimer?: ReturnType<typeof setTimeout>; writeTimer?: ReturnType<typeof setTimeout>; lastWrite: number };
  const runs = new Map<string, Live>();
  let runOwner: string | undefined; // the run the card shows; a newer long run takes it over

  function writeRun(ctx: ExtensionContext, callId: string, run: Live) {
    if (runOwner !== callId) return;
    clearTimeout(run.writeTimer);
    run.writeTimer = undefined;
    run.lastWrite = Date.now();
    try {
      putMarkdown(ensureDir(ctx), { id: "auto-running", title: run.ended == null ? "Running" : "Last long command", body: runSpec(run), by: "auto", kind: "terminal" });
    } catch {}
  }
  /** At most one write a second while output streams. */
  function scheduleRun(ctx: ExtensionContext, callId: string, run: Live) {
    if (!run.shown || run.writeTimer) return;
    const wait = Math.max(0, run.lastWrite + RUN_WRITE_EVERY_MS - Date.now());
    run.writeTimer = setTimeout(() => writeRun(ctx, callId, run), wait);
  }
  /** A card left "running" by a pi that died mid-command says it was cut off. */
  function settleStaleRun(d: string) {
    const sec = readJson<Section[]>(join(d, "sections.json"), []).find((x) => x.id === "auto-running");
    if (!sec) return;
    const spec = readJson<{ running?: boolean } | null>(join(d, sec.file), null);
    if (!spec?.running) return;
    putMarkdown(d, { id: "auto-running", title: "Last long command", body: JSON.stringify({ ...spec, running: false, duration: "interrupted" }), by: "auto", kind: "terminal" });
  }

  /**
   * Background jobs: bg.ts's jobs, from its `bg:jobs` events (no import). A
   * running job joins the card; a finished one stays, with its exit, for 10
   * minutes. Log tails are re-read every 2 s while the card shows a job, and
   * the card is only rewritten when something changed. The canvas page no
   * longer draws it (daemon.mjs hiddenSections; PI_CANVAS_SHOW_JOBS=1 does),
   * but the section, its list entry and fields stay exactly as written here:
   * Botsun reads auto-jobs as its jobs and scheduled-tasks feed.
   */
  const JOBS_EVERY_MS = 2000;
  const JOBS_KEEP_MS = 10 * 60_000; // how long a finished job stays on the card
  const JOB_TAIL_BYTES = 65536; // enough for the modal's 200 lines
  let bgJobs: BgJob[] = [];
  const bgShown = new Set<string>();
  let bgTimer: ReturnType<typeof setInterval> | undefined;
  let bgCtx: ExtensionContext | undefined;
  function readLogTail(p: string): string | null {
    if (!p.endsWith(".log")) return null;
    try {
      const fd = openSync(p, "r");
      try {
        const size = fstatSync(fd).size;
        const len = Math.min(size, JOB_TAIL_BYTES);
        const buf = Buffer.alloc(len);
        readSync(fd, buf, 0, len, size - len);
        return buf.toString("utf8");
      } finally {
        closeSync(fd);
      }
    } catch {
      return null;
    }
  }
  function writeJobs() {
    const ctx = bgCtx;
    if (!ctx || !sessionId) return;
    const stale = Date.now() - JOBS_KEEP_MS;
    for (const j of bgJobs) if (j.endedAt != null && j.endedAt < stale) bgShown.delete(j.id);
    syncJobsTimer();
    const shown = bgJobs.filter((j) => bgShown.has(j.id));
    const body = jobsCard(shown, [...schedSession, ...schedDurable], readLogTail);
    if (body) return void putMarkdown(ensureDir(ctx), { id: "auto-jobs", title: "Background jobs", body, by: "auto", kind: "jobs" });
    // No jobs and no timers left: drop the card (and never create a page just to say so).
    const listPath = join(dir(), "sections.json");
    const list = existsSync(listPath) ? readJson<Section[]>(listPath, []) : [];
    const old = list.find((s) => s.id === "auto-jobs");
    if (!old) return;
    rmSync(join(dir(), old.file), { force: true });
    writeAtomic(listPath, JSON.stringify(list.filter((s) => s.id !== "auto-jobs"), null, 2));
  }
  function syncJobsTimer() {
    // Ticks while the card shows any job: running ones for their logs, finished ones to leave after JOBS_KEEP_MS.
    const live = bgJobs.some((j) => j.meta?.kind !== 'watch' && bgShown.has(j.id));
    if (live && !bgTimer) {
      bgTimer = setInterval(() => void serial(writeJobs).catch(() => {}), JOBS_EVERY_MS);
      bgTimer.unref?.();
    } else if (!live && bgTimer) {
      clearInterval(bgTimer);
      bgTimer = undefined;
    }
  }
  function onJobs(list: unknown) {
    if (!Array.isArray(list) || !autoOn || !bgCtx?.hasUI) return;
    bgJobs = list as BgJob[];
    for (const j of bgJobs) if (j.endedAt == null) bgShown.add(j.id);
    for (const id of [...bgShown]) if (!bgJobs.some((j) => j.id === id)) bgShown.delete(id);
    syncJobsTimer();
    void serial(writeJobs).catch(() => {});
  }
  pi.events?.on?.("bg:jobs", onJobs);

  /**
   * Scheduled: session timers from session-scheduler's `scheduler:tasks`
   * events (kept even before session_start, which may run in either order),
   * and durable /schedule tasks for this cwd, read-only from the registry and
   * re-checked by mtime every 30 s while the session lives.
   */
  const SCHED_EVERY_MS = 30_000;
  let schedSession: ScheduledView[] = [];
  let schedDurable: ScheduledView[] = [];
  let schedTimer: ReturnType<typeof setInterval> | undefined;
  let durableKey = "";
  function onSchedTasks(list: unknown) {
    schedSession = sessionViews(list);
    if (!autoOn || !bgCtx?.hasUI) return;
    void serial(writeJobs).catch(() => {});
  }
  /** Re-read the registry only when it changed (or the session did); true when the views changed. */
  function checkDurable(): boolean {
    let key = sessionId;
    let views: ScheduledView[] = [];
    try {
      const path = registryPath();
      const st = statSync(path);
      key = `${sessionId}\0${st.mtimeMs}\0${st.size}`;
      // Unchanged file: nothing new, unless a run shows. Its runner can die without touching
      // the file, and that claim then has to stop showing as running.
      if (key === durableKey && !schedDurable.some((v) => v.status === "running")) return false;
      // The session id: a task this session created is its own (scope "session").
      views = readDurableViews(path, sessionId);
    } catch {} // no registry: no durable tasks
    durableKey = key;
    const changed = JSON.stringify(views) !== JSON.stringify(schedDurable);
    schedDurable = views;
    return changed;
  }
  function watchDurable() {
    clearInterval(schedTimer);
    durableKey = "";
    checkDurable();
    schedTimer = setInterval(() => {
      try {
        if (checkDurable()) void serial(writeJobs).catch(() => {});
      } catch {}
    }, SCHED_EVERY_MS);
    schedTimer.unref?.();
  }
  pi.events?.on?.("scheduler:tasks", onSchedTasks);

  /**
   * Watching: watch.ts's snapshot, from its `watch:state` events (no import).
   * One watcher per machine, so it goes to <root>/.watch.json for every
   * session's page, not to this session's sections; the daemon serves it while
   * this process lives. Mode 600: it holds Slack and notification text.
   * Rewritten only when it changed; null (the watcher stopped) removes it.
   */
  const watchFile = () => join(canvasRoot(), ".watch.json");
  let watchLast = "";
  function dropWatch() {
    watchLast = "";
    try {
      if (readJson<{ pid?: number }>(watchFile(), {}).pid === process.pid) rmSync(watchFile(), { force: true });
    } catch {}
  }
  function onWatch(snap: unknown) {
    if (!autoOn) return;
    if (!snap || typeof snap !== "object") return dropWatch();
    const body = JSON.stringify(snap);
    if (body === watchLast) return;
    watchLast = body;
    try {
      makeRoot();
      const tmp = `${watchFile()}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ pid: process.pid, at: new Date().toISOString(), ...snap }), { mode: 0o600 });
      renameSync(tmp, watchFile());
    } catch {}
  }
  pi.events?.on?.("watch:state", onWatch);

  /**
   * Tasks: the project's .pi/TODO.md as a board. Shown once the file has a
   * task; kept current by a watch on .pi/, so claims from other sessions
   * show without waiting for a turn here.
   */
  function updateTasks(ctx: ExtensionContext) {
    let text: string | null = null;
    try {
      text = readFileSync(join(ctx.cwd, ".pi", "TODO.md"), "utf8");
    } catch {}
    const board = text == null ? null : todoBoard(text);
    const shown = existsSync(join(dir(), "auto-tasks.kanban"));
    if (!board && !shown) return;
    const body = normalizeKanban(board ?? { columns: [{ label: "Open", tone: "dim" }], caption: "No tasks in .pi/TODO.md" });
    putMarkdown(ensureDir(ctx), { id: "auto-tasks", title: "Tasks", body, by: "auto", kind: "kanban" });
  }
  let tasksWatch: FSWatcher | undefined;
  let tasksTimer: ReturnType<typeof setTimeout> | undefined;
  function stopTasksWatch() {
    clearTimeout(tasksTimer);
    tasksWatch?.close();
    tasksWatch = undefined;
  }
  function watchTasks(ctx: ExtensionContext) {
    stopTasksWatch();
    try {
      tasksWatch = watch(join(ctx.cwd, ".pi"), (_e, f) => {
        if (f && f !== "TODO.md") return; // lock and temp files
        clearTimeout(tasksTimer);
        tasksTimer = setTimeout(() => void serial(() => updateTasks(ctx)).catch(() => {}), 300);
      });
      tasksWatch.on("error", stopTasksWatch);
      tasksWatch.unref();
    } catch {} // no .pi/ here; the per-turn refresh still picks a new file up
  }

  // Talk-back: the page's messages arrive as files in <session>/inbox (the
  // daemon writes them). A watch picks them up at once; the 1 s poll covers a
  // missed event and an inbox made after start.
  let inboxWatch: FSWatcher | undefined;
  let inboxTimer: ReturnType<typeof setInterval> | undefined;
  let inboxCtx: ExtensionContext | undefined;
  function stopInbox() {
    clearInterval(inboxTimer);
    inboxTimer = undefined;
    inboxWatch?.close();
    inboxWatch = undefined;
    inboxCtx = undefined;
  }
  function drainInbox() {
    const ctx = inboxCtx;
    if (!ctx || !sessionId) return;
    try {
      drainReadyInbox(dir(), pi, ctx, tracker, (text) => origin.web(text));
    } catch {
      stopInbox(); // stale ctx after reload: leave the inbox for the live instance
    }
  }
  function watchInbox(ctx: ExtensionContext) {
    stopInbox();
    inboxCtx = ctx;
    const tryWatch = () => {
      const inbox = join(dir(), "inbox");
      if (inboxWatch || !sessionId || !existsSync(inbox)) return;
      try {
        inboxWatch = watch(inbox, () => safeDrain());
        inboxWatch.on("error", () => (inboxWatch?.close(), (inboxWatch = undefined)));
        inboxWatch.unref();
      } catch {}
    };
    // Timer and watcher callbacks must never throw: that kills pi.
    const safeDrain = () => {
      try {
        drainInbox();
      } catch {}
    };
    inboxTimer = setInterval(() => {
      try {
        tryWatch();
      } catch {}
      safeDrain();
    }, 1000);
    inboxTimer.unref();
    tryWatch();
    drainInbox();
  }

  /** Agents: rebuilt from the branch each time, so it backfills and follows branch switches. */
  function updateAgents(ctx: ExtensionContext) {
    const peers = readPeers();
    const traffic = agentTraffic(ctx.sessionManager.getBranch() || [], peers);
    if (!traffic.length && !existsSync(join(dir(), "auto-agents.md"))) return;
    const d = ensureDir(ctx);
    const body = traffic.length ? agentsMarkdown(traffic, peers, (sid) => existsSync(join(canvasRoot(), sid, "meta.json"))) : "No agent-link messages on this branch.";
    putMarkdown(d, { id: "auto-agents", title: "Agents", body, by: "auto" });
  }

  /** Record Haiku's section, then trim old auto sections. */
  function applyExtras(d: string, extras: Extras, agentWroteSection: boolean) {
    // When the main agent already put this turn's material on the page, a
    // Haiku section would only repeat it.
    if (!extras.section || agentWroteSection) return;
    const listPath = join(d, "sections.json");
    const current = readJson<Section[]>(listPath, []);
    const taken = current.find((x) => x.id === extras.section!.id);
    // Never overwrite a section the main agent wrote, even under an auto- id,
    // and never echo one under another id.
    if (taken && taken.by !== "auto") return;
    if (current.some((x) => x.by !== "auto" && norm(x.title) === norm(extras.section!.title))) return;
    putMarkdown(d, { id: extras.section.id, title: extras.section.title, body: extras.section.markdown, by: "auto" });
    const list = readJson<Section[]>(listPath, []);
    const auto = list.filter((x) => x.by === "auto" && !PINNED.has(x.id)).sort((a, b) => b.at.localeCompare(a.at));
    const drop = new Set(auto.slice(AUTO_SECTIONS_KEPT).map((x) => x.id));
    if (!drop.size) return;
    for (const x of list) if (drop.has(x.id)) rmSync(join(d, x.file), { force: true });
    writeAtomic(listPath, JSON.stringify(list.filter((x) => !drop.has(x.id)), null, 2));
  }

  const SHOTS_KEPT = 12;

  /** Before the first edit or write to a file, keep what it held so the page can diff it. */
  function snapshot(ctx: ExtensionContext, raw: string) {
    snapshotBase(ensureDir(ctx), isAbsolute(raw) ? raw : resolve(ctx.cwd, raw));
  }

  /** Files changed and Screenshots: plain bookkeeping from the turn's tool calls. */
  async function updateWidgets(ctx: ExtensionContext, turn: Turn) {
    const ops = turn.ops ?? [];
    const images = (turn.images ?? []).map((p) => (isAbsolute(p) ? p : resolve(ctx.cwd, p))).filter((p) => {
      try {
        const st = statSync(p);
        return st.isFile() && st.size <= MAX_FILE;
      } catch {
        return false;
      }
    });
    // Files changed refreshes every turn once it exists: files also change by
    // shell commands, and a turn without edits still brings old rows up to date.
    const tracked = existsSync(join(dir(), "auto-files.json"));
    const shotsTracked = existsSync(join(dir(), "auto-shots.json"));
    if (!ops.length && !images.length && !tracked && !shotsTracked) return;
    const d = ensureDir(ctx);
    if (ops.length || tracked) {
      const path = join(d, "auto-files.json");
      const files = tallyFiles(readJson<Record<string, FileStat>>(path, {}), ops, ctx.cwd);
      if (ops.length) writeAtomic(path, JSON.stringify(files, null, 2));
      // The copies are synced first and the diffs read them, never the live path (see refreshFiles).
      const touched = new Set(ops.map((op) => (isAbsolute(op.path) ? op.path : resolve(ctx.cwd, op.path))));
      const { diffs, copies } = await refreshFiles(d, files, touched, ctx.cwd);
      putMarkdown(d, { id: "auto-files", title: "Files changed", body: filesMarkdown(files, ctx.cwd, 40, { diffs, copies, sessionId }), by: "auto" });
    }
    if (images.length) {
      const path = join(d, "auto-shots.json");
      let shots = readJson<Shot[]>(path, []);
      for (const src of images) {
        const ext = extname(src).toLowerCase().replace(".jpeg", ".jpg");
        const file = `shot-${createHash("sha1").update(src).update(String(statSync(src).mtimeMs)).digest("hex").slice(0, 12)}${ext}`;
        if (!existsSync(join(d, file))) {
          copyFileSync(src, join(d, `${file}.tmp`));
          renameSync(join(d, `${file}.tmp`), join(d, file));
        }
        shots = [{ file, name: basename(src), at: new Date().toISOString() }, ...shots.filter((x) => x.file !== file)];
      }
      for (const x of shots.slice(SHOTS_KEPT)) rmSync(join(d, x.file), { force: true });
      shots = shots.slice(0, SHOTS_KEPT);
      writeAtomic(path, JSON.stringify(shots, null, 2));
      putMarkdown(d, { id: "auto-screenshots", title: "Screenshots", body: shotsMarkdown(shots, sessionId), by: "auto" });
    } else if (shotsTracked) {
      // No new images: redraw from the saved list (a no-op unless the markup changed).
      putMarkdown(d, { id: "auto-screenshots", title: "Screenshots", body: shotsMarkdown(readJson<Shot[]>(join(d, "auto-shots.json"), []), sessionId), by: "auto" });
    }
  }

  /**
   * One status run. Never rejects: turn_end fires it and forgets it, so an
   * error (say ensureDir on an unwritable canvas root) becomes the result
   * string instead of an unhandled rejection, which would end pi.
   */
  async function refreshStatus(ctx: ExtensionContext, force = false): Promise<string> {
    try {
      return await refreshStatusOnce(ctx, force);
    } catch (error) {
      return `failed: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  async function refreshStatusOnce(ctx: ExtensionContext, force: boolean): Promise<string> {
    const turn = lastTurn(ctx.sessionManager.getBranch() || []);
    if (!force && !worthStatus(turn)) return "skipped: short turn";
    const reg = ctx.modelRegistry as unknown as Registry;
    const slash = STATUS_MODEL.indexOf("/");
    const model = slash > 0 ? reg.find?.(STATUS_MODEL.slice(0, slash), STATUS_MODEL.slice(slash + 1)) : undefined;
    if (!model || typeof reg.complete !== "function" || (reg.hasConfiguredAuth && !reg.hasConfiguredAuth(model))) {
      if (!warned && ctx.hasUI) ctx.ui.notify(`canvas: status model ${STATUS_MODEL} is not available; status runs are off`, "warning");
      warned = true;
      return `unavailable: ${STATUS_MODEL}`;
    }
    const d = ensureDir(ctx);
    const prev = readJson<Status | null>(join(d, "status.json"), null);
    let todo: string[] = [];
    try {
      todo = openTodos(readFileSync(join(ctx.cwd, ".pi", "TODO.md"), "utf8"));
    } catch {}
    const sections = readJson<Section[]>(join(d, "sections.json"), [])
      .filter((x) => !PINNED.has(x.id))
      .map((x) => ({ id: x.id, title: x.title, kind: x.kind, by: x.by }));
    const digest = turnDigest(turn, prev, { name: pi.getSessionName(), cwd: ctx.cwd, todo, ...(autoOn ? { sections } : {}) });

    inflight?.abort();
    const ac = new AbortController();
    inflight = ac;
    const timer = setTimeout(() => ac.abort(), 30_000);
    try {
      const res = await reg.complete(
        model,
        { systemPrompt: STATUS_PROMPT, messages: [{ role: "user", content: digest }] },
        { maxTokens: autoOn ? 2000 : 700, cacheRetention: "none", signal: ac.signal, sessionId: randomUUID(), samplingParams: { enable_thinking: false, thinking: { type: "disabled" } } },
      );
      if (ac.signal.aborted) return "aborted";
      if (res?.stopReason === "error" || res?.stopReason === "aborted") return `error: ${res.errorMessage || res.stopReason}`;
      const status = parseStatus(textOf(res?.content));
      if (!status) return "error: unparseable reply";
      // The session may have switched while Haiku ran.
      if (basename(d) !== sessionId) return "stale";
      writeAtomic(join(d, "status.json"), JSON.stringify({ ...status, model: STATUS_MODEL.split("/").pop(), at: new Date().toISOString(), runs: (prev?.runs ?? 0) + 1 }, null, 2));
      if (autoOn) await serial(() => applyExtras(d, parseExtras(textOf(res?.content)), (turn.canvasSections ?? 0) > 0));
      return "updated";
    } catch (e) {
      return `error: ${(e as Error).message}`;
    } finally {
      clearTimeout(timer);
      if (inflight === ac) inflight = undefined;
    }
  }

  function anchorPR(ctx: ExtensionContext) {
    const section = readJson<Section[]>(join(dir(), "sections.json"), []).find(s => s.id === "github-pr");
    if (section?.identity) postThreadCard(pi, ctx, section, true);
  }

  // Which runs are the owner's, by the same rule as quiet (extensions/quiet), whether quiet is on or not.
  // "user" alone says nothing: the scheduler, agent-link, goal and failover send user messages too.
  pi.events?.on?.(MINE_EVENT, () => origin.mark());
  pi.on("input", (event) => origin.input(event));
  pi.on("before_agent_start", async (event) => {
    try {
      const ev = event as { messageType?: string; message?: { content?: unknown }; prompt?: unknown };
      const mine = origin.start(ev.prompt);
      if (ev.messageType === "custom") {
        const text = textOf(ev.message?.content);
        const m = /^\[event\] (github|slack|teams|outlook):/i.exec(text);
        if (m) {
          const source = m[1]!.toLowerCase();
          if (eventHelpGiven.has(source)) return;
          eventHelpGiven.add(source);
          const topics = source === "github" ? ["widget github-pr", "widget github-issue"] : source === "slack" ? ["widget slack-thread"] : source === "teams" ? ["widget teams-thread"] : ["widget email"];
          const help = topics.map((t) => helpText(t)!).join("\n\n");
          const external = source === "outlook" ? " An email from outside the organization: pass external: true." : "";
          return {
            message: {
              customType: "canvas-event-help",
              content: `Canvas event widget help (post the matching widget directly via the canvas tool, never nested in codemode):${external}\n${help}`,
              display: false,
            },
          };
        }
        return;
      }
      if (ev.messageType !== "user" || !mine) return;
      if (!sessionId) return;
      const reply = await cardsRequest({ do: "state", session: sessionId }, { timeoutMs: 300 });
      if (!reply || typeof reply.error === "string" || !Array.isArray(reply.questions)) return;
      const content = openQuestionsReminder(reply.questions);
      if (!content) return;
      return { message: { customType: "needs-questions", content, display: false } };
    } catch {
      return;
    }
  });

  pi.on("session_tree", (_event, ctx) => {
    forgetRules();
    anchorPR(ctx);
  });
  pi.on("session_start", (event, ctx) => {
    forgetRules();
    sessionId = continuityId(ctx.sessionManager);
    anchorPR(ctx);
    if (existsSync(dir())) {
      ensureDir(ctx);
      // A reload keeps the session and whatever state it was in; any other
      // start begins idle, as pi's own status does.
      if (event.reason !== "reload") writeActivity(true);
      if (autoOn && ctx.hasUI) {
        void serial(() => updateAgents(ctx)).catch(() => {});
        // Redraw Files changed and Screenshots too, so a /reload shows new markup at once.
        void serial(() => updateWidgets(ctx, { user: "", tools: [], files: [], reply: "" })).catch(() => {});
      }
      try {
        settleStaleRun(dir());
      } catch {}
      if (ctx.hasUI) writeReply(ctx);
      writeInfo(ctx);
    }
    if (ctx.hasUI) watchInbox(ctx);
    if (autoOn && ctx.hasUI) {
      void serial(() => updateTasks(ctx)).catch(() => {});
      watchTasks(ctx);
      // Catch up with bg.ts (jobs started before a /reload); with none, a stale card goes.
      bgCtx = ctx;
      watchDurable();
      pi.events?.emit?.("scheduler:list", { reply: (l: unknown) => void (schedSession = sessionViews(l)) });
      let answered = false;
      pi.events?.emit?.("bg:list", { reply: (l: unknown) => ((answered = true), onJobs(l)) });
      if (!answered) onJobs([]);
      // And with watch.ts: a watcher that was already running shows again.
      pi.events?.emit?.("watch:query", {});
    }
    void ensureDaemon();
  });

  pi.on("session_info_changed", (_e, ctx) => {
    if (sessionId && existsSync(dir())) ensureDir(ctx);
  });

  const track = (event: { type: string }) => {
    tracker.handle(event);
    writeActivity();
  };
  pi.on("agent_start", (event) => {
    track(event);
    turn = { n: (turn?.n ?? 0) + 1, started: new Date().toISOString() };
    liveNested = [];
    writeTurn();
  });
  pi.on("message_end", (event, ctx) => {
    track(event);
    // A message from another agent shows in Agents right away, not after the turn it starts.
    const m = (event as { message?: { role?: string; content?: unknown } }).message;
    if (m?.role === "assistant") writeInfo(ctx); // context use and cost move with each reply
    if (!autoOn || !ctx.hasUI || !sessionId || m?.role !== "user") return;
    const t = textOf(m.content);
    if (t.startsWith("[cross-agent") || t.startsWith("[reply from")) void serial(() => updateAgents(ctx)).catch(() => {});
  });
  pi.on("session_before_compact", track);
  pi.on("session_compact", (event, ctx) => {
    forgetRules();
    track(event);
    writeInfo(ctx);
  });
  pi.on("model_select", (_e, ctx) => writeInfo(ctx));
  pi.on("thinking_level_select", (_e, ctx) => writeInfo(ctx));
  pi.on("session_compact_failed", track);
  pi.on("ui_prompt_start", track);
  pi.on("ui_prompt_end", track);

  // Never throw here: a failing tool_call handler blocks the tool.
  pi.on("tool_call", (event, ctx) => {
    try {
      if (!autoOn || !ctx.hasUI || !sessionId || (event.toolName !== "edit" && event.toolName !== "write")) return;
      const p = (event.input as { path?: unknown }).path;
      if (typeof p === "string" && p) snapshot(ctx, p);
    } catch {}
  });

  pi.on("tool_result", (event) => {
    try {
      if (!event.parentToolCallId || event.isError || (event.toolName !== "edit" && event.toolName !== "write")) return;
      const p = (event.input as { path?: unknown }).path;
      if (typeof p === "string" && p) liveNested.push({ tool: event.toolName, path: p, id: event.toolCallId });
    } catch {}
  });

  pi.on("agent_settled", (event, ctx) => {
    origin.settled();
    track(event);
    if (turn && !turn.ended) {
      turn.ended = new Date().toISOString();
      writeTurn();
    }
    if (!ctx.hasUI || !sessionId) return;
    // pi awaits each agent_settled handler in load order, and botsun-owner's
    // idle comes after this one: reply/info read the whole branch, and the
    // widgets spawn a git diff per tracked file. A macrotask, so every other
    // extension's settled handler (and its idle write) runs first.
    const sid = sessionId;
    const live = liveNested;
    liveNested = [];
    // The turn and its ops, read and merged now, before the timer: a run that starts first
    // (botsun-owner's afterStop, the scheduler, goal, agent-link) has already put its user entry
    // on the branch, and lastTurn would hand back that new, empty turn, so this turn's ops never
    // reached Files changed. getBranch is an in-memory walk; the cost was in the writes below.
    const settled = autoOn ? lastTurn(ctx.sessionManager.getBranch() || []) : undefined;
    if (settled) settled.ops = mergeOps(settled.ops ?? [], live);
    setTimeout(() => {
      if (sessionId !== sid) return; // the session switched while we waited
      try {
        writeReply(ctx);
        writeInfo(ctx);
        if (settled) {
          void serial(() => updateWidgets(ctx, settled)).catch(() => {});
          void serial(() => updateAgents(ctx)).catch(() => {});
          void serial(() => updateTasks(ctx)).catch(() => {});
        }
        if (!event.aborted && statusOn) void refreshStatus(ctx);
      } catch {}
    }, 0);
  });

  // Running: a bash command still going after 5 s gets a live card.
  pi.on("tool_execution_start", (event, ctx) => {
    try {
      if (!autoOn || !ctx.hasUI || !sessionId || event.toolName !== "bash") return;
      const command = String((event.args as { command?: unknown })?.command ?? "");
      if (!command.trim() || !streamable(command)) return;
      const run: Live = { command, cwd: ctx.cwd, started: Date.now(), output: "", shown: false, lastWrite: 0 };
      run.showTimer = setTimeout(() => {
        run.shown = true;
        runOwner = event.toolCallId;
        writeRun(ctx, event.toolCallId, run);
      }, RUN_SHOW_AFTER_MS);
      runs.set(event.toolCallId, run);
    } catch {}
  });
  pi.on("tool_execution_update", (event, ctx) => {
    const run = runs.get(event.toolCallId);
    if (!run) return;
    run.output = tailLines(textOf((event.partialResult as { content?: unknown })?.content), RUN_LINES);
    scheduleRun(ctx, event.toolCallId, run);
  });
  pi.on("tool_execution_end", (event, ctx) => {
    const run = runs.get(event.toolCallId);
    if (!run) return;
    runs.delete(event.toolCallId);
    clearTimeout(run.showTimer);
    if (!run.shown) return;
    const done = bashExit(textOf((event.result as { content?: unknown })?.content), event.isError);
    const code = (event.result as { structuredContent?: { exit_code?: unknown } })?.structuredContent?.exit_code;
    run.output = tailLines(done.output, RUN_LINES);
    run.exit = Number.isInteger(code) ? (code as number) : done.exit;
    run.ended = Date.now();
    writeRun(ctx, event.toolCallId, run);
  });

  pi.on("session_shutdown", (event) => {
    stopTasksWatch();
    stopInbox();
    dropWatch();
    clearInterval(bgTimer);
    bgTimer = undefined;
    clearInterval(schedTimer);
    schedTimer = undefined;
    for (const r of runs.values()) clearTimeout(r.showTimer), clearTimeout(r.writeTimer);
    runs.clear();
    inflight?.abort();
    inflight = undefined;
    // /reload keeps the same session in the same process; it is not an end.
    if (!sessionId || event.reason === "reload") return;
    const metaPath = join(dir(), "meta.json");
    if (!existsSync(metaPath)) return;
    try {
      writeAtomic(metaPath, JSON.stringify({ ...readJson(metaPath, {}), ended: new Date().toISOString() }, null, 2));
    } catch {}
  });

  pi.registerCommand("canvas", {
    description: "Open this session's live canvas page. Args: on | off | url | status",
    handler: async (args, ctx) => {
      const arg = String(args || "").trim();
      if (arg === "off" || arg === "on") {
        statusOn = arg === "on";
        ctx.ui.notify(`canvas: status runs ${statusOn ? "on" : "off"} for this session`, "info");
        return;
      }
      const url = pageUrl(sessionId);
      if (arg === "url") {
        ctx.ui.notify(url, "info");
        return;
      }
      if (arg === "status") {
        ctx.ui.notify("canvas: refreshing status…", "info");
        ctx.ui.notify(`canvas: ${await refreshStatus(ctx, true)}`, "info");
        return;
      }
      ensureDir(ctx);
      if (!(await ensureDaemon())) {
        const logPath = join(canvasRoot(), ".daemon.log");
        // Its last line usually says why (a port in use, a bad root), so show it.
        let last = "";
        try {
          // The tail only: the log appends across runs and can grow.
          const fd = openSync(logPath, "r");
          try {
            const size = fstatSync(fd).size;
            const buf = Buffer.alloc(Math.min(size, 4096));
            readSync(fd, buf, 0, buf.length, size - buf.length);
            last = buf.toString("utf8").trim().split("\n").at(-1)?.trim().slice(0, 200) ?? "";
          } finally {
            closeSync(fd);
          }
        } catch {}
        ctx.ui.notify(`canvas: daemon did not start${last ? `: ${last}` : ""}; see ${logPath}`, "error");
        return;
      }
      const how = await openInSafari(url);
      ctx.ui.notify(how === "failed" ? `canvas: could not drive Safari; open ${url}` : `canvas: ${how} ${url}`, how === "failed" ? "warning" : "info");
    },
  });

  const canvasTool = defineTool({
    name: "canvas",
    label: "Canvas",
    description: CANVAS_DESCRIPTION,
    promptSnippet: "canvas: put tables, charts, checklists, command output, timelines, diagrams and screenshots on this session's live web page",
    promptGuidelines: [
      "The user keeps the canvas open and expects it to grow as you work, unasked: tables, option or state matrices, diagrams, plans (steps), command lists and work via other agents (pipeline) go there as sections of their own; keep chat short.",
      "Drafts (Slack post, email, PR or issue comment, reply) go in a markdown blockquote, > on every line, not a code fence.",
      CANVAS_EVENT_RULE,
    ],
    parameters: Type.Object({
      id: Type.Optional(Type.String()),
      title: Type.Optional(Type.String()),
      // A plain string enum: a union of literals serializes as 24 {const,type} objects.
      kind: Type.Optional(Type.Unsafe<(typeof TOOL_KINDS)[number]>({ type: "string", enum: [...TOOL_KINDS] })),
      body: Type.Optional(Type.String()),
      path: Type.Optional(Type.String()),
      ref: Type.Optional(Type.String()),
      paths: Type.Optional(Type.Array(Type.String())),
      repo: Type.Optional(Type.String()),
      remove: Type.Optional(Type.Boolean()),
      answered: Type.Optional(Type.String()),
      decided: Type.Optional(Type.Boolean()),
    }),
    executionMode: "sequential",
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const result = await serial(async () => {
        if (params.kind === "help") {
          const { topics, unknown } = parseHelpTopics(params.body);
          if (!topics.length && !unknown.length) {
            return {
              content: [{ type: "text" as const, text: `Canvas help topics:\nKinds: ${KINDS.join(", ")}\nWidget types: ${WIDGET_TYPES.join(", ")}\nAsk exact fields with {kind:"help", body:"widget email"} (several topics ok; no section is made).` }],
              details: { help: [] },
            };
          }
          const parts: string[] = [];
          for (const topic of topics) parts.push(helpText(topic)!);
          if (unknown.length) parts.push(`Unknown help topic: ${unknown.join(", ")}. Known kinds: ${KINDS.join(", ")}. Widget types: ${WIDGET_TYPES.join(", ")}.`);
          return { content: [{ type: "text" as const, text: parts.join("\n\n") }], details: { help: topics } };
        }
        if (!sessionId) sessionId = continuityId(ctx.sessionManager);
        const url = pageUrl(sessionId);
        if (params.decided === true) {
          const reply = await cardsRequest({ do: "decided", session: sessionId });
          if (!reply || typeof reply.error === "string" || !Array.isArray(reply.decided)) {
            if (!reply || cardsUnsupported(reply) || reply.error === "cards unavailable" || reply.error === "unknown chat") {
              return { content: [{ type: "text" as const, text: "Canvas: no decisions record for this chat (the inbox isn't available)." }], details: { decided: [] } };
            }
            throw new Error(`decided: ${String(reply.error ?? "no answer")}`);
          }
          return { content: [{ type: "text" as const, text: formatDecided(reply.decided) }], details: { decided: reply.decided } };
        }
        try {
        const d = ensureDir(ctx);
        void ensureDaemon();

        if (params.answered !== undefined && params.answered !== null) {
          if (params.remove) throw new Error("answered cannot be combined with remove");
          if (!isSectionId(params.id)) throw new Error("id must be a lowercase slug: a-z, 0-9 and '-', at most 64 characters");
          const id = params.id;
          const words = typeof params.answered === "string" ? params.answered : "";
          const length = [...words].length;
          if (!words.trim() || length < 1 || length > 300) throw new Error("answered must be 1 to 300 characters");
          const listPath = join(d, "sections.json");
          const list = readJson<Section[]>(listPath, []);
          const old = list.find((s) => s.id === id);
          if (!old) throw new Error(`no card "${id}"`);
          if (old.kind !== "options") throw new Error(`"${id}" is not an options card`);
          const reply = await cardsRequest({ do: "settle", session: sessionId, section: id, words });
          const already = reply && reply.error === "already answered" && reply.decided && typeof reply.decided === "object" ? (reply.decided as Record<string, unknown>) : null;
          const changed = Boolean(reply && reply.error === "the question changed");
          const recorded = Boolean(reply && reply.ok === true);
          if (!old.over) {
            old.over = true;
            writeAtomic(listPath, JSON.stringify(list, null, 2));
          }
          try {
            pi.events?.emit?.("quiet:done", { card: id });
          } catch {}
          let text: string;
          if (recorded) text = `Canvas: recorded the answer to "${id}" in the inbox and marked it closed.`;
          else if (already) {
            const said = decidedWords(already);
            const at = typeof already.at === "string" ? already.at : "";
            text = `Canvas: "${id}" was already answered${said ? `: "${oneLine(said, 300)}"` : ""}${at ? ` (${at})` : ""}. Marked closed; the recorded words were not changed.`;
          } else if (changed) text = `Canvas: the question changed; the answer to "${id}" was not recorded and the inbox has no record of it. Marked closed.`;
          else text = `Canvas: marked "${id}" closed with the answer, but the inbox has no record of it.`;
          return { content: [{ type: "text" as const, text }], details: { id, answered: true, over: true, ...(recorded ? { recorded: true } : {}), ...(already ? { already: true } : {}), ...(changed ? { changed: true } : {}) } };
        }

        if (!isSectionId(params.id)) throw new Error("id must be a lowercase slug: a-z, 0-9 and '-', at most 64 characters");
        const id = params.id;
        const listPath = join(d, "sections.json");
        let list = readJson<Section[]>(listPath, []);
        const old = list.find((s) => s.id === id);
        const fromEvent = _id === "canvas:put";
        const tracked = fromEvent && id === "github-pr" ? params as { identity?: string; stale?: number | true } : undefined;
        const extraParams = params as typeof params & { needs?: unknown; over?: unknown };
        let needs: string | undefined;
        if (fromEvent && extraParams.needs !== undefined) {
          if (typeof extraParams.needs !== "string" || !(NEEDS_KINDS as readonly string[]).includes(extraParams.needs)) throw new Error(`needs must be one of ${NEEDS_KINDS.join(", ")}`);
          needs = extraParams.needs;
        }
        const over = fromEvent && extraParams.over === true ? true : undefined;
        if (tracked?.stale) {
          const prior = old?.kind === "widget" && old.file === `${id}.${SPEC_EXT.widget}` ? readJson<Record<string, unknown> | null>(join(d, old.file), null) : null;
          if (!prior || !old || prior.stale) return { content: [], details: { id } };
          tracked.identity = old.identity;
          params.body = JSON.stringify({ ...prior, stale: tracked.stale === true ? old.at : new Date(tracked.stale).toISOString() });
        }

        if (params.remove) {
          if (old) for (const f of [old.file, ...(old.extra ?? [])]) rmSync(join(d, f), { force: true });
          writeAtomic(listPath, JSON.stringify(list.filter((s) => s.id !== id), null, 2));
          if (old?.needs) {
            try {
              pi.events?.emit?.("quiet:done", { card: id });
            } catch {}
          }
          return { content: [{ type: "text" as const, text: `Canvas: removed "${id}". Page: ${url}` }], details: { id, removed: true, url } };
        }

        if (!params.kind) throw new Error("kind is required");
        if (!KINDS.includes(params.kind as (typeof KINDS)[number])) throw new Error(`kind must be one of ${KINDS.join(", ")} (or help)`);
        let file: string;
        let note = "";
        const extra: string[] = [];
        if (params.kind === "compare") {
          if (params.paths?.length !== 2) throw new Error("compare needs paths: [before, after] image files");
          const opts = compareOptions(params.body);
          const names = params.paths.map((p, i) => {
            const src = isAbsolute(p) ? p : resolve(ctx.cwd, p);
            const st = statSync(src);
            if (!st.isFile()) throw new Error(`${p} is not a file`);
            if (st.size > MAX_FILE) throw new Error(`${p} is over 20 MB`);
            const ext = extname(src).toLowerCase().replace(".jpeg", ".jpg");
            if (!IMAGE_EXT.has(ext)) throw new Error(`${p}: compare takes ${[...IMAGE_EXT].join(", ")}`);
            return { src, name: `${id}-${i ? "after" : "before"}${ext}` };
          });
          for (const { src, name } of names) {
            copyFileSync(src, join(d, `${name}.tmp`));
            renameSync(join(d, `${name}.tmp`), join(d, name));
            extra.push(name);
          }
          file = `${id}.compare`;
          if (old && old.file !== file) rmSync(join(d, old.file), { force: true });
          writeAtomic(join(d, file), JSON.stringify({ before: extra[0], after: extra[1], ...opts }));
        } else if (params.kind === "code") {
          // The source is read now and kept, so the section stays as it was when the file changes later.
          if (!params.path) throw new Error('code needs path (the source file); body takes {"lines": "40-80", "highlight", "notes"}');
          const src = isAbsolute(params.path) ? params.path : resolve(ctx.cwd, params.path);
          if (isSensitivePath(src)) throw new Error(`${params.path} may hold secrets; it is not shown on the canvas`);
          const st = statSync(src);
          if (!st.isFile()) throw new Error(`${params.path} is not a file`);
          if (st.size > MAX_BODY) throw new Error(`${params.path} is over 2 MB`);
          const rel = relative(ctx.cwd, src);
          const shown = rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : src.replace(homedir(), "~");
          const opts = params.body?.trim() ? parseJson(params.body, "code") : null;
          file = `${id}.code`;
          const spec = normalizeCode(opts, readFileSync(src, "utf8"), shown, extname(src).toLowerCase());
          if (old && old.file !== file) rmSync(join(d, old.file), { force: true });
          writeAtomic(join(d, file), spec);
        } else if (SPEC_EXT[params.kind]) {
          let text: string;
          let ext = "";
          if (params.path) {
            const src = isAbsolute(params.path) ? params.path : resolve(ctx.cwd, params.path);
            if (statSync(src).size > MAX_BODY) throw new Error(`${params.path} is over 2 MB`);
            text = readFileSync(src, "utf8");
            ext = extname(src).toLowerCase();
          } else text = String(params.body ?? "");
          if (!text.trim() && params.kind !== "terminal") throw new Error("body is empty");
          if (Buffer.byteLength(text) > MAX_BODY) throw new Error("body is over 2 MB; write a file and pass path");
          file = `${id}.${SPEC_EXT[params.kind]}`;
          const spec = normalizeSpec(params.kind, text, ext, imageSigner(sessionId), needs);
          if (old && old.file !== file) rmSync(join(d, old.file), { force: true });
          writeAtomic(join(d, file), spec);
        } else if (params.kind === "diff") {
          let patch: string;
          if (params.path || params.body) {
            if (params.ref || params.paths?.length) throw new Error("diff takes body or path, or ref/paths, not both");
            if (params.path) {
              const src = isAbsolute(params.path) ? params.path : resolve(ctx.cwd, params.path);
              if (statSync(src).size > MAX_BODY) throw new Error(`${params.path} is over 2 MB`);
              patch = readFileSync(src, "utf8");
            } else patch = String(params.body);
          } else {
            const repo = params.repo ? (isAbsolute(params.repo) ? params.repo : resolve(ctx.cwd, params.repo)) : ctx.cwd;
            const got = gitDiff(repo, params.ref || "HEAD", params.paths ?? []);
            patch = got.patch;
            if (got.dropped.length) note = ` Left out as possibly secret: ${got.dropped.join(", ")}.`;
            if (!patch.trim()) throw new Error(`git diff ${params.ref || "HEAD"} found no changes${params.paths?.length ? " in those paths" : ""}.${note}`);
          }
          if (!looksLikeDiff(patch)) throw new Error("that isn't a unified diff (no @@ hunks)");
          if (Buffer.byteLength(patch) > MAX_BODY) throw new Error("the diff is over 2 MB; narrow it with paths");
          file = `${id}.patch`;
          if (old && old.file !== file) rmSync(join(d, old.file), { force: true });
          writeAtomic(join(d, file), patch);
        } else if (params.path) {
          const src = isAbsolute(params.path) ? params.path : resolve(ctx.cwd, params.path);
          const st = statSync(src);
          if (!st.isFile()) throw new Error(`${params.path} is not a file`);
          const ext = extname(src).toLowerCase();
          const cap = params.kind === "video" ? VIDEO_MAX : params.kind === "pdf" ? PDF_MAX : MAX_FILE;
          if (st.size > cap) throw new Error(`${params.path} is over ${cap / 1024 / 1024} MB`);
          if (params.kind === "image") {
            if (!IMAGE_EXT.has(ext)) throw new Error(`image must be one of ${[...IMAGE_EXT].join(", ")}`);
            file = `${id}${ext === ".jpeg" ? ".jpg" : ext}`;
          } else if (params.kind === "video") {
            if (!VIDEO_EXT.has(ext)) throw new Error(`video must be one of ${[...VIDEO_EXT].join(", ")}`);
            file = `${id}${ext}`;
          } else if (params.kind === "pdf") {
            if (ext !== ".pdf") throw new Error("pdf takes a .pdf file");
            file = `${id}.pdf`;
          } else if (params.kind === "html" || params.kind === "html-plan") {
            file = `${id}.html`;
          } else if (params.kind === "markdown") {
            file = `${id}.md`;
          } else if (params.kind === "chart") {
            const why = checkChart(readFileSync(src, "utf8"));
            if (why) throw new Error(why);
            file = `${id}.chart`;
          } else {
            file = `${id}.mmd`;
          }
          if (old && old.file !== file) rmSync(join(d, old.file), { force: true });
          copyFileSync(src, join(d, `${file}.tmp`));
          renameSync(join(d, `${file}.tmp`), join(d, file));
        } else {
          if (params.kind === "image" || params.kind === "html-plan" || params.kind === "pdf" || params.kind === "video") throw new Error(`${params.kind} needs path`);
          const body = String(params.body ?? "");
          if (!body.trim()) throw new Error("body is empty");
          if (Buffer.byteLength(body) > MAX_BODY) throw new Error("body is over 2 MB; write a file and pass path");
          if (params.kind === "chart") {
            const why = checkChart(body);
            if (why) throw new Error(why);
          }
          file = `${id}.${params.kind === "markdown" ? "md" : params.kind === "mermaid" ? "mmd" : params.kind === "chart" ? "chart" : "html"}`;
          if (old && old.file !== file) rmSync(join(d, old.file), { force: true });
          writeAtomic(join(d, file), body);
        }

        for (const f of old?.extra ?? []) if (f !== file && !extra.includes(f)) rmSync(join(d, f), { force: true });
        const sec: Section = { id, ...(tracked?.identity ? { identity: tracked.identity } : {}), title: params.title || old?.title || id, kind: params.kind, file, at: new Date().toISOString(), ...(extra.length ? { extra } : {}), ...(needs ? { needs } : {}), ...(over ? { over } : {}) };
        const replaced: string[] = [];
        if (needs) {
          for (const s of list) {
            if (s.id === id || !s.needs) continue;
            if (!s.over) replaced.push(s.title);
            s.over = true;
          }
        }
        list = upsertSection(list, sec);
        writeAtomic(listPath, JSON.stringify(list, null, 2));
        if (fromEvent) postThreadCard(pi, ctx, sec, (params as { thread?: boolean }).thread);
        let answeredNote = "";
        if (params.kind === "options") {
          const state = await cardsRequest({ do: "state", session: sessionId });
          const rows = state && typeof state.error !== "string" && Array.isArray(state.cards) ? state.cards : [];
          const row = rows.find((r): r is Record<string, unknown> => Boolean(r && typeof r === "object" && (r as Record<string, unknown>).id === id));
          const answered = row && row.answered && typeof row.answered === "object" ? (row.answered as Record<string, unknown>) : null;
          if (row && answered) {
            const said = typeof answered.text === "string" ? answered.text : typeof answered.label === "string" ? answered.label : "";
            answeredNote = ` Already answered: "${oneLine(said, 300)}".`;
          }
        }
        return {
          content: [{ type: "text" as const, text: `Canvas: ${old ? "replaced" : "added"} "${id}" (${params.kind}). Page: ${url}#sec-${id}${note}${answeredNote}` }],
          details: { id, kind: params.kind, url, ...(replaced.length ? { replaced } : {}) },
        };
        } catch (e) {
          if (e instanceof Error && !e.message.includes("\n\nShape (canvas help")) {
            const spec = specForError(params.kind ?? (params.answered != null ? "options" : undefined), params.body);
            if (spec) throw new Error(`${e.message}\n\nShape (canvas help "${typeof params.kind === "string" ? params.kind : "kinds"}"):\n${spec}`);
          }
          throw e;
        }
      });
      return withRules(result);
    },
    renderCall(args, theme) {
      const a = args as { id?: string; kind?: string; title?: string; remove?: boolean; answered?: string; decided?: boolean };
      const what = canvasCallText(a);
      return new Text(`${theme.fg("toolTitle", theme.bold("canvas"))} ${theme.fg("muted", what)}${a.title ? theme.fg("dim", ` · ${a.title}`) : ""}`, 0, 0);
    },
  });
  pi.registerTool(canvasTool);

  // Other extensions post sections without a tool call: pi.events.emit("canvas:put", { params, ctx, reply? }).
  pi.events?.on?.("canvas:put", (p: any) => {
    if (!p?.params || !p?.ctx) return;
    canvasTool
      .execute("canvas:put", p.params, undefined, undefined, p.ctx)
      .then((r: unknown) => p.reply?.(null, r), (e: unknown) => p.reply?.(e));
  });
}
