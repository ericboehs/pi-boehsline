/**
 * The subagents a pi session is running, as one list: the subagent tool's foreground children
 * (pi and Cursor), its background ones (bg jobs), and the cursor tool's runs. Each is tracked
 * from where it starts; botsun-owner sends the list to Eric's phone, which draws them under
 * their session on Home and can stop one.
 *
 * One store per process (globalThis + Symbol.for, so a /reload's fresh modules share it), each
 * child tagged with the pi session it was started in: a session only ever lists, and stops,
 * its own. A finished child stays 10 minutes, then goes.
 *
 * Every change is also emitted as "subagents:update" ({ children }) on each pi.events bus that
 * called bindChildren.
 *
 * What a child is doing comes from its output: a foreground pi child's JSON events, a Cursor
 * run's reducer state, a background job's log (the subagent progress filter's lines, or the
 * cursor runner's). The log parse is best effort: a line it doesn't know is skipped.
 *
 * Each child also keeps its conversation (childTranscript), so the phone can draw it as a chat:
 * entries in a pi session file's shape (the task as the user's message, the assistant's text,
 * thinking and tool calls, the tool results, short), numbered so Botsun asks only for what is
 * new. A finished Cursor run adds one last entry, type "custom" / customType "cursor_diff"
 * ({diff, diffStats, diffPath?}); a reader that only handles type "message" skips it. At most
 * LOG_ENTRIES or LOG_BYTES: past either, the oldest work goes first; the task and the newest
 * entry always stay. A background or Cursor child's is what its log or run state says, its steps
 * as tool calls. An edit whose event carried a patch is on that call's arguments.
 *
 * A pi child also says how full its conversation is: usage.context is the last turn's input,
 * cache reads and writes and output, and window is the context window of the model it runs
 * (modelWindow; known only when pi's own models name it). Cursor runs report no such thing.
 */

import { randomBytes } from "node:crypto";
import { closeSync, openSync, readSync, rmSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { maskSecrets } from "../extensions/opt-in/op-broker/broker.ts";
import { jobTitle } from "./job-title.ts";
import { commandRunsCursorRunner, type CursorDiffInfo, type CursorEditArg, maskDiffSecrets, readJobDetails, trustCursorDiff, trustEdit } from "./cursor-diff.ts";

export type ChildKind = "pi" | "cursor";
export type ChildState = "running" | "done" | "failed" | "stopped";

export interface ChildUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	/**
	 * What its conversation holds after its last turn: that turn's input, cache reads and writes,
	 * and output. Absent until a turn says (a Cursor run, or a background pi child whose log only
	 * totals the run).
	 */
	context?: number;
	/** Dollars. */
	cost: number;
}

/** One child as other extensions see it ("subagents:update", listChildren). */
export interface ChildInfo {
	id: string;
	kind: ChildKind;
	agent: string;
	/** The first 200 characters, likely secrets masked. */
	task: string;
	/** A short title for its row (lib/job-title.ts): the caller's, else derived from the task. Masked. */
	title: string;
	model?: string;
	thinking?: string;
	state: ChildState;
	startedAt: number;
	endedAt?: number;
	turns: number;
	/** What it is doing now ("Read foo.rb", "Ran bin/test", "Thinking…"); "" once it ended. */
	activity: string;
	/** Its latest text (the answer once done), about 600 characters. */
	lastText: string;
	/** Its last work lines, oldest first. A failed step starts with "✗ ", a note with "> ". */
	tail: string[];
	usage?: ChildUsage;
	/** The context window of the model it runs, when pi knows that model (a pi child's). */
	window?: number;
	/** A Cursor run's worktree, or a pi child's linked-worktree root. */
	worktree?: string;
	/** The pi session it was started in. */
	sessionId: string | null;
}

/** A block of a child's message, as pi writes it in a session file. */
export type ChildBlock =
	| { type: "text"; text: string }
	| { type: "thinking"; thinking: string }
	| { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> };

export type ChildMessage =
	| { role: "user"; content: { type: "text"; text: string }[] }
	| { role: "assistant"; content: ChildBlock[] }
	| { role: "toolResult"; toolCallId: string; toolName: string; content: { type: "text"; text: string }[]; isError: boolean };

/**
 * One entry of a child's conversation in a pi session file's shape (what Botsun reads from a
 * session's own transcript), with its number: Botsun asks for what is past the last one it has.
 *
 * A Cursor run's diff is one more entry, of `type: "custom"` (pi's own shape for an entry that
 * is not a message): a reader that only knows `type: "message"` skips it and still works.
 */
export type ChildEntry =
	| {
			seq: number;
			type: "message";
			id: string;
			timestamp: string;
			message: ChildMessage;
	  }
	| {
			seq: number;
			type: "custom";
			customType: "cursor_diff";
			id: string;
			timestamp: string;
			data: CursorDiffInfo;
	  };

export type { CursorDiffInfo };

/** A page of a child's conversation (childTranscript). */
export interface ChildTranscript {
	entries: ChildEntry[];
	/** The newest entry's number. */
	last: number;
	/** More past these: ask again from the last one returned. */
	more: boolean;
	/** The reply it is writing now, masked; "" once it ended. */
	live: string;
	state: ChildState;
}

export const KEEP_MS = 10 * 60_000;
export const MAX_CHILDREN = 16;
export const TAIL_LINES = 30;
export const LOG_ENTRIES = 400;
export const LOG_BYTES = 512 * 1024;
/** One entry at most, as JSON: always a page of its own. */
export const ENTRY_BYTES = 32 * 1024;
/** A page's entries at most, as JSON: under OwnerSessions::MAX_LINE (64 KB) with the live text and envelope. */
export const PAGE_BYTES = 40 * 1024;
const TASK_MAX = 200;
const LINE_MAX = 160;
const ACTIVITY_MAX = 120;
const TEXT_MAX = 600;
const TASK_TEXT = 8_000;
const REPLY_TEXT = 16_000;
const RESULT_TEXT = 1_000;
const THINK_TEXT = 4_000;
const ARG_TEXT = 2_000;
const LIVE_TEXT = 4_000;
const LIVE_MAX = 512 * 1024;
const BLOCKS_MAX = 64;
const POLL_MS = 2_000;
const READ_MAX = 256 * 1024;

export const THINKING = "Thinking…";
export const WRITING = "Writing…";

interface BgSource {
	id: string;
	logPath: string;
	/** When bg says that job started: a stop names it with the id. */
	startedAt?: number;
	offset: number;
	carry: string;
	/** Holds back a character cut at the end of a read until the next one. Made at the first read: a
	 * child tracked before a /reload has none. */
	text?: StringDecoder;
	/** Past an overlong line's cut: its rest is dropped, since a secret's other half may be in it. */
	skip?: boolean;
	/** A pi child's sidecar of each turn's calls in full (the progress filter's argument):
	 * read up to the turn its log line names, so a command is shown whole, not cut to 110. */
	calls?: { path: string; offset: number; carry: string; text?: StringDecoder; pending: Map<number, number>; turns: Map<number, { name: string; arguments: Record<string, unknown> }[]> };
	/** In the result block (pi: after the banner; cursor: the answer under its banner). */
	result: boolean;
	resultLines: string[];
	/** cursor: inside "── full answer ──", before the result block. */
	full: boolean;
	/** cursor: the full answer came first, so the result block's shortened one is skipped. */
	keep: boolean;
}

interface LogSlot {
	entry: ChildEntry;
	bytes: number;
}

interface Rec extends ChildInfo {
	windowOf?: ChildStart["windowOf"];
	stop?: () => void;
	bg?: BgSource;
	/** A stop was asked (from the phone): its end is "stopped" whatever its exit. */
	stopping?: boolean;
	/** Its conversation, oldest first, each entry's JSON size beside it. */
	log: LogSlot[];
	logBytes: number;
	/** The next entry's number. */
	seq: number;
	/** The reply streaming now, raw (masked when served). */
	live: string;
	/** Tool calls in the conversation with no result yet (id → name, label): closed when it ends. */
	open: Map<string, { name: string; label: string }>;
	/** A Cursor run's steps already in the conversation, and those with their result. */
	cursorSeen: number;
	cursorDone: Set<number>;
}

type Listener = (immediate: boolean) => void;
interface Bus {
	on?(channel: string, handler: (data: unknown) => void): unknown;
	emit(channel: string, data: unknown): void;
}

interface Store {
	children: Map<string, Rec>;
	listeners: Set<Listener>;
	/** The latest bus bound: a background child's kill goes there (an older one may be stale). */
	events?: Bus;
	bound: WeakSet<object>;
	poll?: ReturnType<typeof setInterval>;
	sweep?: ReturnType<typeof setTimeout>;
}

const KEY = Symbol.for("pi-boehsline.children");

function store(): Store {
	const g = globalThis as unknown as { [KEY]?: Store };
	g[KEY] ??= { children: new Map(), listeners: new Set(), bound: new WeakSet() };
	return g[KEY];
}

// ---- text

// Control and format characters (an ANSI escape, a bidi override, a zero-width joiner) would let a
// peer's text rewrite the line it lands in, or hide some of it: both go.
const oneLine = (s: string) => s.replace(/[\p{Cc}\p{Cf}]+/gu, " ").replace(/\s+/g, " ").trim();

/** At most n characters, "…" included when cut; never splits a surrogate pair (a lone half breaks Swift's and Ruby's JSON). */
function cap(s: string, n: number): string {
	if (s.length <= n) return s;
	let head = s.slice(0, n - 1);
	if (/[\uD800-\uDBFF]$/.test(head)) head = head.slice(0, -1);
	return `${head}…`;
}

/** One line, likely inline secrets masked, at most n characters. */
export function clean(s: unknown, n: number): string {
	return cap(maskSecrets(oneLine(String(s ?? ""))), n);
}

/** Text kept as written (its newlines), masked and capped. */
/** Masking a huge tool result costs far more than the little kept of it. A head this far past the
 * cap still holds any whole secret that starts inside it (a PEM key is a few KB), and the whole is
 * masked when masking shrank the head so much that its cut could show. */
const MASK_MARGIN = 32 * 1024;

function cleanText(s: unknown, n = TEXT_MAX): string {
	const raw = String(s ?? "");
	const head = raw.length > n + MASK_MARGIN ? maskedText(raw.slice(0, n + MASK_MARGIN)) : null;
	return cap(head !== null && head.length > n ? head : maskedText(raw), n);
}

function maskedText(s: string): string {
	return maskSecrets(s.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim());
}

/** An argument named like a credential: its value never goes in the conversation. */
const SECRET_KEY = /pass|secret|token|auth|cred|api.?key|private/i;

/** A tool call's arguments for the conversation: strings masked and capped, at most 3 deep. */
function logArgs(v: unknown, depth = 0): unknown {
	if (typeof v === "string") return cleanText(v, ARG_TEXT);
	if (typeof v === "number") return Number.isFinite(v) ? v : null;
	if (typeof v === "boolean" || v === null) return v;
	if (depth >= 3 || typeof v !== "object") return undefined;
	if (Array.isArray(v)) return v.slice(0, 20).map((x) => logArgs(x, depth + 1) ?? null);
	const out: Record<string, unknown> = {};
	for (const [k, x] of Object.entries(v as Record<string, unknown>).slice(0, 30)) {
		const value = SECRET_KEY.test(k) && x !== null && x !== undefined && x !== "" ? "•••" : logArgs(x, depth + 1);
		if (value !== undefined) out[clean(k, 60)] = value;
	}
	return out;
}

/** Every string over 200 characters cut to `ratio` of its length (an entry over ENTRY_BYTES). */
function shrink(v: unknown, ratio: number): unknown {
	if (typeof v === "string") return v.length > 200 ? cap(v, Math.max(200, Math.floor(v.length * ratio))) : v;
	if (Array.isArray(v)) return v.map((x) => shrink(x, ratio));
	if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shrink(x, ratio)]));
	return v;
}

const base = (p: string) => {
	const parts = p.replace(/\/+$/, "").split("/");
	return parts.at(-1) || p;
};

/** A pi tool call as a work line: "Read foo.rb", "Ran bin/test", "Searched for TODO". */
export function toolLabel(name: string, args: Record<string, unknown> = {}): string {
	const str = (k: string) => (typeof args[k] === "string" ? (args[k] as string) : "");
	const path = str("path") || str("file_path");
	const firstLine = (s: string) => s.split("\n")[0] ?? "";
	let label: string;
	switch (name) {
		case "read":
			label = `Read ${base(path) || "a file"}`;
			break;
		case "bash":
			label = `Ran ${firstLine(str("command")) || "a command"}`;
			break;
		case "edit":
			label = `Edited ${base(path) || "a file"}`;
			break;
		case "write":
			label = `Wrote ${base(path) || "a file"}`;
			break;
		case "grep":
			label = `Searched for ${str("pattern") || "text"}`;
			break;
		case "find":
			label = `Searched files ${str("pattern")}`.trim();
			break;
		case "ls":
			label = `Listed ${base(path) || "."}`;
			break;
		case "web_fetch":
			label = `Fetched ${str("url")}`.trim();
			break;
		case "web_search":
			label = `Searched the web for ${str("query")}`.trim();
			break;
		default:
			label = `Called ${name}`;
	}
	return clean(label, ACTIVITY_MAX);
}

/** A Cursor step summary ("read src/a.rb", "shell bin/test") as a work line. */
export function cursorLabel(summary: string): string {
	const s = oneLine(summary);
	const space = s.indexOf(" ");
	const kind = space < 0 ? s : s.slice(0, space);
	const rest = space < 0 ? "" : s.slice(space + 1);
	const verbs: Record<string, (r: string) => string> = {
		read: (r) => `Read ${base(r)}`,
		shell: (r) => `Ran ${r}`,
		edit: (r) => `Edited ${base(r)}`,
		write: (r) => `Wrote ${base(r)}`,
		delete: (r) => `Deleted ${base(r)}`,
		glob: (r) => `Searched files ${r}`,
		grep: (r) => `Searched for ${r}`,
		ls: (r) => `Listed ${base(r) || "."}`,
	};
	const label = verbs[kind] && rest ? verbs[kind](rest) : s;
	return clean(label, ACTIVITY_MAX);
}

/** A Cursor step summary as the pi tool call it is like ("shell bin/test" → bash, its command). */
export function cursorCall(summary: string): { name: string; args: Record<string, unknown> } {
	const s = oneLine(summary);
	const space = s.indexOf(" ");
	const kind = space < 0 ? s : s.slice(0, space);
	const rest = space < 0 ? "" : s.slice(space + 1);
	const tools: Record<string, [string, string]> = {
		read: ["read", "path"],
		shell: ["bash", "command"],
		edit: ["edit", "path"],
		write: ["write", "path"],
		delete: ["delete", "path"],
		glob: ["find", "pattern"],
		grep: ["grep", "pattern"],
		ls: ["ls", "path"],
	};
	const tool = tools[kind];
	if (tool && rest) return { name: tool[0], args: { [tool[1]]: rest } };
	return { name: clean(kind, 40) || "step", args: rest ? { summary: rest } : {} };
}

// ---- the store

function notify(immediate: boolean): void {
	for (const fn of [...store().listeners]) {
		try {
			fn(immediate);
		} catch {}
	}
}

/** Drops what ended more than KEEP_MS ago; says so when any went. */
function prune(now = Date.now()): boolean {
	const s = store();
	let dropped = false;
	for (const [id, c] of s.children) {
		if (c.endedAt !== undefined && now - c.endedAt >= KEEP_MS) {
			s.children.delete(id);
			dropped = true;
		}
	}
	return dropped;
}

/** The next expiry, as a timer (unref'd): the list changes then without anything else moving. */
function scheduleSweep(): void {
	const s = store();
	clearTimeout(s.sweep);
	s.sweep = undefined;
	const ends = [...s.children.values()].map((c) => c.endedAt).filter((t): t is number => t !== undefined);
	if (ends.length === 0) return;
	const wait = Math.max(0, Math.min(...ends) + KEEP_MS - Date.now()) + 50;
	s.sweep = setTimeout(() => {
		s.sweep = undefined;
		if (prune()) notify(true);
		scheduleSweep();
	}, wait);
	s.sweep.unref?.();
}

function info(c: Rec): ChildInfo {
	const {
		stop: _stop, bg: _bg, windowOf: _windowOf, stopping: _stopping, log: _log, logBytes: _logBytes, seq: _seq, live: _live, open: _open,
		cursorSeen: _cursorSeen, cursorDone: _cursorDone, ...rest
	} = c;
	return { ...rest, tail: [...c.tail], ...(c.usage ? { usage: { ...c.usage } } : {}) };
}

// ---- a child's conversation

const jsonBytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v));

/** An assistant entry of tool calls only (or thinking): work, which goes first past the caps. */
function isWork(entry: ChildEntry): boolean {
	if (entry.type !== "message") return false;
	const m = entry.message;
	return m.role === "assistant" && !m.content.some((b) => b.type === "text");
}

/**
 * The cap: past LOG_ENTRIES or LOG_BYTES, the oldest work entry goes (with its calls' results),
 * else the oldest entry after the task. The task and the newest entry always stay. Botsun keeps
 * its copy by the same rule (OwnerSessions#child_log_trim).
 */
function trimLog(rec: Rec): void {
	const log = rec.log;
	while ((log.length > LOG_ENTRIES || rec.logBytes > LOG_BYTES) && log.length > 2) {
		const work = log.findIndex((e, i) => i > 0 && i < log.length - 1 && isWork(e.entry));
		const at = work > 0 ? work : 1;
		const [gone] = log.splice(at, 1);
		if (!gone) break;
		rec.logBytes -= gone.bytes;
		if (work <= 0 || gone.entry.type !== "message" || gone.entry.message.role !== "assistant") continue;
		const ids = new Set(gone.entry.message.content.flatMap((b) => (b.type === "toolCall" ? [b.id] : [])));
		for (let i = log.length - 2; i > 0; i--) {
			const e = log[i]?.entry;
			const m = e?.type === "message" ? e.message : undefined;
			if (m?.role === "toolResult" && ids.has(m.toolCallId)) rec.logBytes -= log.splice(i, 1)[0]?.bytes ?? 0;
		}
	}
}

/** Adds one entry, fitted to ENTRY_BYTES (its long strings cut), then the cap. */
function addEntry(rec: Rec, message: ChildMessage, replace?: LogSlot): void {
	// Keep the logical message id, but publish repairs past readers' current cursors.
	const seq = rec.seq;
	let entry: ChildEntry = { seq, type: "message", id: replace?.entry.id ?? String(seq), timestamp: replace?.entry.timestamp ?? new Date().toISOString(), message };
	let bytes = jsonBytes(entry);
	for (let i = 0; bytes > ENTRY_BYTES && i < 8; i++) {
		entry = { ...entry, message: shrink(entry.message, (ENTRY_BYTES / bytes) * 0.9) as ChildMessage };
		bytes = jsonBytes(entry);
	}
	if (bytes > ENTRY_BYTES) {
		const text = [{ type: "text" as const, text: "[too long to show]" }];
		entry = { ...entry, message: message.role === "toolResult" ? { ...message, content: text } : { role: message.role, content: text } as ChildMessage };
		bytes = jsonBytes(entry);
	}
	if (replace) {
		rec.logBytes -= replace.bytes;
		rec.log.splice(rec.log.indexOf(replace), 1);
	}
	rec.seq++;
	rec.log.push({ entry, bytes });
	rec.logBytes += bytes;
	trimLog(rec);
}

/** A tool call block, its arguments masked; the call stays open until its result. */
function callBlock(rec: Rec, id: string, name: string, args: Record<string, unknown>, label: string): ChildBlock {
	rec.open.set(id, { name, label });
	return { type: "toolCall", id: clean(id, 80), name: clean(name, 60) || "tool", arguments: (logArgs(args) as Record<string, unknown>) ?? {} };
}

function addResult(rec: Rec, id: string, text: unknown, isError: boolean): void {
	const call = rec.open.get(id);
	rec.open.delete(id);
	addEntry(rec, {
		role: "toolResult",
		toolCallId: clean(id, 80),
		toolName: clean(call?.name ?? "tool", 60),
		content: [{ type: "text", text: cleanText(text, RESULT_TEXT) }],
		isError,
	});
}

/** Every call still open gets an empty result: it ended, or the log moved past it. */
function closeOpen(rec: Rec): void {
	for (const id of [...rec.open.keys()]) addResult(rec, id, "", false);
}

function addText(rec: Rec, text: unknown): void {
	const t = cleanText(text, REPLY_TEXT);
	if (t) addEntry(rec, { role: "assistant", content: [{ type: "text", text: t }] });
}

/** The newest assistant entry's text blocks. */
function lastTexts(rec: Rec): string[] {
	for (let i = rec.log.length - 1; i >= 0; i--) {
		const e = rec.log[i]?.entry;
		if (!e || e.type !== "message" || e.message.role !== "assistant") continue;
		const texts = e.message.content.flatMap((b) => (b.type === "text" ? [b.text] : []));
		if (texts.length > 0) return texts;
	}
	return [];
}

const EDIT_ARG = 8_000;

/** An edit's patch: masked and capped, newlines kept (cleanText would trim the patch). */
function editText(s: string): string {
	return cap(maskDiffSecrets(s.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")), EDIT_ARG);
}

/** A Cursor run's diff, after the reply. Skipped when nothing changed. Sensitive bodies are reduced again; a diffPath outside the state dir is dropped. */
function addCursorDiff(rec: Rec, info: CursorDiffInfo): void {
	const trusted = trustCursorDiff(info);
	if (!trusted.diff.trim() && trusted.diffStats.files === 0) return;
	let entry: ChildEntry = {
		seq: rec.seq,
		type: "custom",
		customType: "cursor_diff",
		id: String(rec.seq),
		timestamp: new Date().toISOString(),
		data: { ...trusted, diff: maskDiffSecrets(trusted.diff) },
	};
	let bytes = jsonBytes(entry);
	for (let i = 0; bytes > ENTRY_BYTES && i < 8; i++) {
		entry = { ...entry, data: shrink(entry.data, (ENTRY_BYTES / bytes) * 0.9) as CursorDiffInfo };
		bytes = jsonBytes(entry);
	}
	if (bytes > ENTRY_BYTES) {
		// A page holds one entry at least; point at the file rather than break that.
		const where = trusted.diffPath ? `the full diff is at ${trusted.diffPath}` : "the run's log has the full diff";
		entry = { ...entry, data: { ...trusted, diff: `… diff too long to show here; ${where}\n`, diffStats: { ...trusted.diffStats, truncated: true } } };
		bytes = jsonBytes(entry);
	}
	rec.seq++;
	rec.log.push({ entry, bytes });
	rec.logBytes += bytes;
	trimLog(rec);
}

/** The newest tool call with this id, and its log slot. */
function callOf(rec: Rec, id: string): { slot: LogSlot; block: { arguments: Record<string, unknown> } } | undefined {
	const cleanId = clean(id, 80);
	for (let i = rec.log.length - 1; i >= 0; i--) {
		const slot = rec.log[i];
		const e = slot?.entry;
		if (!slot || !e || e.type !== "message" || e.message.role !== "assistant") continue;
		for (const b of e.message.content) if (b.type === "toolCall" && b.id === cleanId) return { slot, block: b };
	}
	return undefined;
}

/** An edit's patch onto call `id`'s arguments; nothing when no call has that id. The entry stays within ENTRY_BYTES. */
function attachEdit(rec: Rec, id: string, edit: { diff?: string; old?: string; new?: string }): void {
	const found = callOf(rec, id);
	if (!found) return;
	const args = found.block.arguments;
	if (edit.diff) args.diff = editText(edit.diff);
	if (edit.old) args.old_string = editText(edit.old);
	if (edit.new) args.new_string = editText(edit.new);
	for (const k of ["old_string", "new_string", "diff"]) {
		if (jsonBytes(found.slot.entry) <= ENTRY_BYTES) break;
		delete args[k];
	}
	const bytes = jsonBytes(found.slot.entry);
	rec.logBytes += bytes - found.slot.bytes;
	found.slot.bytes = bytes;
}

/** A background run's sidecar edits, each onto its step's call (bg-step-<i>, from the log's "#n"). Reduced again so a tampered sidecar cannot attach a secret body. Read only when the job command's argv[1] realpaths to this package's runner. */
function applyEdits(rec: Rec, edits: CursorEditArg[]): void {
	for (const edit of edits) {
		const trusted = trustEdit(edit);
		if (trusted) attachEdit(rec, `bg-step-${trusted.i}`, trusted);
	}
	trimLog(rec);
}

/**
 * One page of a child's conversation past entry `since` (-1: from the start), at most `maxBytes`
 * of entries (one at least). Only a child on `sessionId`'s list: null for any other.
 */
export function childTranscript(sessionId: string | null, id: string, since = -1, maxBytes = PAGE_BYTES): ChildTranscript | null {
	if (prune()) scheduleSweep();
	const rec = store().children.get(id);
	if (!rec || sessionId === null || rec.sessionId !== sessionId) return null;
	const entries: ChildEntry[] = [];
	let bytes = 0;
	let more = false;
	for (const { entry, bytes: n } of rec.log) {
		if (entry.seq <= since) continue;
		if (entries.length > 0 && bytes + n > maxBytes) {
			more = true;
			break;
		}
		entries.push(entry);
		bytes += n;
	}
	let live = "";
	if (rec.state === "running" && rec.live) {
		const masked = maskedText(rec.live);
		live = masked.length > LIVE_TEXT ? `…${masked.slice(-(LIVE_TEXT - 1)).replace(/^[\uDC00-\uDFFF]/, "")}` : masked;
	}
	return { entries, last: rec.seq - 1, more, live, state: rec.state };
}

/** The streaming reply, whole: it is masked before it is cut. One too long to mask often isn't served. */
function setLive(rec: Rec, text: string): void {
	rec.live = text.length > LIVE_MAX ? "" : text;
}

/** Every child this process tracks (or only one session's), oldest first. */
export function listChildren(sessionId?: string | null): ChildInfo[] {
	if (prune()) scheduleSweep();
	return [...store().children.values()].filter((c) => sessionId === undefined || c.sessionId === sessionId).map(info);
}

/** Called after every change: immediate when a child started, ended or went. Returns the unsubscribe. */
export function onChildrenChange(fn: Listener): () => void {
	const s = store();
	s.listeners.add(fn);
	return () => s.listeners.delete(fn);
}

// ---- a child's model

/** pi's thinking levels, which a model string may name after a colon ("claude-sonnet-4-5:high"). */
const THINKING_SUFFIX = /:(off|minimal|low|medium|high|xhigh|max)$/i;
const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

/**
 * The context window the model string `model` names ("provider/id", a bare id, either with a
 * ":thinking" suffix), from the models pi can use; undefined when none of them is that model.
 * Only an exact match counts: a fuzzy one could show one model's conversation against another's
 * window, and a bare id two providers both offer names neither of them. The child runs whatever
 * pi picks, so this is what the phone draws from, best effort.
 */
export function modelWindow(
	model: string | undefined,
	models: ReadonlyArray<{ provider?: string; id?: string; contextWindow?: unknown }>,
): number | undefined {
	const wanted = oneLine(String(model ?? "")).toLowerCase().replace(THINKING_SUFFIX, "");
	if (!wanted) return undefined;
	const whole = (m: { provider?: string; id?: string }) => `${m.provider ?? ""}/${m.id ?? ""}`.toLowerCase();
	const byId = models.filter((m) => String(m.id ?? "").toLowerCase() === wanted);
	const hit = models.find((m) => whole(m) === wanted) ?? (byId.length === 1 ? byId[0] : undefined);
	const window = hit?.contextWindow;
	return typeof window === "number" && Number.isFinite(window) && window > 0 ? Math.round(window) : undefined;
}

export interface ChildStart {
	kind: ChildKind;
	/**
	 * Its id, when the caller minted it ahead of time with newChildId (a sandboxed
	 * child: Botsun needs the id before the child starts). Must look like an id;
	 * anything else is replaced.
	 */
	id?: string;
	agent: string;
	task: string;
	/** A short title the caller gave (the subagent or cursor tool's `title`); derived from the task when absent. */
	title?: string;
	model?: string;
	/** The context window of its model (modelWindow), when known. */
	window?: number;
	windowOf?: (model: string) => number | undefined;
	sessionId: string | null;
	worktree?: string;
	/** Aborts a foreground child (its own AbortController). */
	stop?: () => void;
	/** A background child: its bg job, followed through the log and bg:jobs. */
	bg?: { id: string; logPath: string; startedAt?: number; callsPath?: string };
}

/** What a child's tracker can do: its source feeds it, then it ends. */
export interface ChildHandle {
	readonly id: string;
	/** One line of a pi child's `--mode json` output. */
	piLine(line: string): void;
	/** A pi child's parsed event (what piLine does after JSON.parse). */
	piEvent(ev: unknown): void;
	/** A Cursor run's reducer state, after each of its events. */
	cursorState(state: CursorStateLike, worktree?: string): void;
	/** A note of its own (e.g. "Looking up the run's cost…"). */
	set(patch: Partial<Pick<ChildInfo, "activity" | "lastText" | "worktree" | "usage" | "model">>): void;
	/** It ended: done, failed, or stopped (a stop asked through stopChild always says stopped). */
	finish(state: Exclude<ChildState, "running">, patch?: ChildFinishPatch): void;
	/** A stop was asked of it (its own abort, from the phone). */
	readonly stopping: boolean;
}

/** The fields of cursor-agent's RunState the list reads. */
export interface CursorStateLike {
	tools: { summary: string; ok?: boolean; edit?: { diff?: string; old?: string; new?: string } }[];
	live?: string;
	answer?: string;
	thinking?: boolean;
	workspace?: string;
}

export interface ChildFinishPatch extends Partial<Pick<ChildInfo, "lastText" | "worktree" | "usage">> {
	/** A Cursor run's diff, added as the last transcript entry (after the reply). */
	diff?: CursorDiffInfo;
}

function makeId(kind: ChildKind): string {
	return `${kind === "cursor" ? "c" : "p"}-${randomBytes(5).toString("hex")}`;
}

/** A child's agent as the list shows it (trackChild): one line, at most 40 characters. */
export function childAgent(agent: unknown): string {
	return clean(agent, 40) || "subagent";
}

/** A child's task as the list shows it (trackChild): one line, masked, at most 200 characters. */
export function childTask(task: unknown): string {
	return clean(task, TASK_MAX);
}

/** A child's title as the list shows it (trackChild): the given one or one derived from the task (lib/job-title.ts), masked. */
export function childTitle(title: unknown, task: unknown): string {
	// jobTitle masks the whole prompt before it cuts; clean masks the title once more.
	return clean(jobTitle(title, task), 60);
}

/** An id a child will have, minted ahead of trackChild (Botsun validates the shape). */
const CHILD_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** Mint a child id ("p-<10 hex>" for pi, "c-<10 hex>" for cursor) before the child starts. */
export function newChildId(kind: ChildKind): string {
	return makeId(kind);
}

/** Start tracking a child. The oldest finished one goes past MAX_CHILDREN (the oldest at all, if none has). */
export function trackChild(start: ChildStart): ChildHandle {
	const s = store();
	prune();
	while (s.children.size >= MAX_CHILDREN) {
		const all = [...s.children.values()];
		const victim = all.find((c) => c.state !== "running") ?? all[0];
		if (!victim) break;
		s.children.delete(victim.id);
	}
	const rec: Rec = {
		id: start.id && CHILD_ID.test(start.id) ? start.id : makeId(start.kind),
		kind: start.kind,
		agent: childAgent(start.agent),
		task: childTask(start.task),
		title: childTitle(start.title, start.task),
		...(start.model ? { model: clean(start.model, 80) } : {}),
		...(start.window ? { window: start.window } : {}),
		windowOf: start.windowOf,
		state: "running",
		startedAt: Date.now(),
		turns: 0,
		activity: start.bg ? "Starting…" : THINKING,
		lastText: "",
		tail: [],
		...(start.worktree ? { worktree: clean(start.worktree, 300) } : {}),
		sessionId: start.sessionId,
		...(start.stop ? { stop: start.stop } : {}),
		log: [],
		logBytes: 0,
		seq: 0,
		live: "",
		open: new Map(),
		cursorSeen: 0,
		cursorDone: new Set(),
	};
	addEntry(rec, { role: "user", content: [{ type: "text", text: cleanText(start.task, TASK_TEXT) }] });
	if (start.bg) {
		rec.bg = { id: start.bg.id, logPath: start.bg.logPath, startedAt: start.bg.startedAt, offset: 0, carry: "", result: false, resultLines: [], full: false, keep: false };
		if (start.bg.callsPath) rec.bg.calls = { path: start.bg.callsPath, offset: 0, carry: "", pending: new Map(), turns: new Map() };
	}
	s.children.set(rec.id, rec);
	notify(true);
	if (rec.bg) startPolling();
	return handle(rec);
}

/** What the list shows of a child, cheaply: a pi child's events come at every streamed token. */
function sig(rec: Rec): string {
	return [rec.activity, rec.turns, rec.tail.length, rec.tail.at(-1) ?? "", rec.lastText, rec.worktree ?? "", rec.model ?? "", rec.thinking ?? "", JSON.stringify(rec.usage ?? null)].join("\u0000");
}

function handle(rec: Rec): ChildHandle {
	const live = () => store().children.get(rec.id) === rec && rec.state === "running";
	const changed = (before: string) => {
		if (sig(rec) !== before) notify(false);
	};
	const pi = new PiParser(rec);
	return {
		id: rec.id,
		get stopping() {
			return rec.stopping === true;
		},
		piLine(line) {
			if (!live() || !line.trim()) return;
			let ev: unknown;
			try {
				ev = JSON.parse(line);
			} catch {
				return;
			}
			this.piEvent(ev);
		},
		piEvent(ev) {
			if (!live()) return;
			const before = sig(rec);
			pi.feed(ev);
			changed(before);
		},
		cursorState(state, worktree) {
			if (!live()) return;
			const before = sig(rec);
			applyCursorState(rec, state, worktree);
			changed(before);
		},
		set(patch) {
			if (!live()) return;
			const before = sig(rec);
			applyPatch(rec, patch);
			changed(before);
		},
		finish(state, patch = {}) {
			if (store().children.get(rec.id) !== rec || rec.state !== "running") return;
			end(rec, state, patch);
		},
	};
}

function applyPatch(rec: Rec, patch: Partial<Pick<ChildInfo, "activity" | "lastText" | "worktree" | "usage" | "model">>): void {
	if (patch.activity !== undefined) rec.activity = clean(patch.activity, ACTIVITY_MAX);
	if (patch.lastText !== undefined) rec.lastText = cleanText(patch.lastText);
	if (patch.worktree !== undefined) rec.worktree = clean(patch.worktree, 300);
	if (patch.model !== undefined) rec.model = clean(patch.model, 80);
	if (patch.usage) rec.usage = { ...patch.usage };
}

/**
 * It ended. In its conversation, calls left open close first, then its final reply goes last
 * (when it is new there): a run that finished, or a background one's result block. A failure's
 * reason ("killed by SIGTERM") is not a reply.
 */
function end(rec: Rec, state: Exclude<ChildState, "running">, patch: ChildFinishPatch): void {
	const full = patch.lastText ?? (rec.bg?.result ? rec.bg.resultLines.join("\n") : undefined);
	applyPatch(rec, patch);
	rec.state = rec.stopping ? "stopped" : state;
	rec.endedAt = Date.now();
	rec.activity = "";
	rec.live = "";
	delete rec.stop;
	closeOpen(rec);
	if (rec.bg?.calls) {
		// Its log is read to the end by now (bgEnded): the sidecar has nothing more to give.
		try {
			rmSync(rec.bg.calls.path, { force: true });
		} catch {}
		delete rec.bg.calls;
	}
	const reply = cleanText(full, REPLY_TEXT);
	if (reply && (state === "done" || rec.bg?.result) && !lastTexts(rec).includes(reply)) addText(rec, reply);
	if (patch.diff) addCursorDiff(rec, patch.diff);
	notify(true);
	scheduleSweep();
}

function pushTail(rec: Rec, line: string): void {
	const l = clean(line, LINE_MAX);
	if (!l) return;
	rec.tail.push(l);
	if (rec.tail.length > TAIL_LINES) rec.tail.splice(0, rec.tail.length - TAIL_LINES);
}

/** Marks the latest work line `label` failed ("✗ " in front), else adds it so. */
function failTail(rec: Rec, label: string): void {
	const l = clean(label, LINE_MAX);
	for (let i = rec.tail.length - 1; i >= Math.max(0, rec.tail.length - 8); i--) {
		if (rec.tail[i] === l) {
			rec.tail[i] = clean(`✗ ${l}`, LINE_MAX);
			return;
		}
	}
	pushTail(rec, `✗ ${l}`);
}

// ---- a pi child's JSON events (pi --mode json)

type Part = { type?: string; text?: string; thinking?: string; redacted?: boolean; id?: string; name?: string; arguments?: Record<string, unknown> };
function actualModel(rec: Rec, value: string) {
	const model = clean(value, 80);
	if (!model || rec.model === model) return;
	rec.model = model;
	rec.window = rec.windowOf?.(model);
	if (rec.bg) store().events?.emit("subagent:model", { id: rec.bg.id, child_id: rec.id, model });
}

function actualThinking(rec: Rec, value: unknown) {
	if (typeof value === "string" && THINKING_LEVELS.has(value)) rec.thinking = value;
}

type PiMessage = { provider?: string; model?: string; thinkingLevel?: unknown; role?: string; content?: Part[] | string; usage?: Record<string, unknown> };
type PiEvent = {
	type?: string;
	toolCallId?: string;
	toolName?: string;
	args?: Record<string, unknown>;
	isError?: boolean;
	result?: { content?: Part[] | string };
	message?: PiMessage;
	assistantMessageEvent?: { type?: string };
};

const partsText = (content: Part[] | string | undefined) =>
	typeof content === "string" ? content : Array.isArray(content) ? content.flatMap((p) => (p?.type === "text" && typeof p.text === "string" ? [p.text] : [])).join("\n") : "";

/** An assistant message's blocks for the conversation, in order: text, thinking, tool calls. */
function assistantBlocks(rec: Rec, m: PiMessage): ChildBlock[] {
	if (typeof m.content === "string") return m.content.trim() ? [{ type: "text", text: cleanText(m.content, REPLY_TEXT) }] : [];
	const blocks: ChildBlock[] = [];
	for (const p of (Array.isArray(m.content) ? m.content : []).slice(0, BLOCKS_MAX)) {
		if (p?.type === "text" && typeof p.text === "string" && p.text.trim()) blocks.push({ type: "text", text: cleanText(p.text, REPLY_TEXT) });
		else if (p?.type === "thinking" && typeof p.thinking === "string" && !p.redacted && p.thinking.trim()) {
			blocks.push({ type: "thinking", thinking: cleanText(p.thinking, THINK_TEXT) });
		} else if (p?.type === "toolCall" && typeof p.id === "string" && p.id) {
			const name = String(p.name ?? "tool");
			const args = p.arguments && typeof p.arguments === "object" ? p.arguments : {};
			blocks.push(callBlock(rec, p.id, name, args, toolLabel(name, args)));
		}
	}
	return blocks;
}

/** Reads a pi child's AgentEvents into its record: turns, the tool it runs, its text and usage. */
class PiParser {
	private labels = new Map<string, string>();
	private rec: Rec;
	constructor(rec: Rec) {
		this.rec = rec;
	}

	feed(raw: unknown): void {
		if (!raw || typeof raw !== "object") return;
		const ev = raw as PiEvent;
		const rec = this.rec;
		const msg = ev.message;
		if ((ev.type === "message_start" || ev.type === "message_end") && msg?.role === "assistant" && msg.provider && msg.model) {
			actualModel(rec, `${msg.provider}/${msg.model}`);
		}
		if (ev.type === "message_end" && msg?.role === "assistant") actualThinking(rec, msg.thinkingLevel);
		switch (ev.type) {
			case "turn_start":
				rec.activity = THINKING;
				break;
			case "tool_execution_start": {
				const label = toolLabel(String(ev.toolName ?? "tool"), ev.args && typeof ev.args === "object" ? ev.args : {});
				if (ev.toolCallId) this.labels.set(ev.toolCallId, label);
				rec.activity = label;
				pushTail(rec, label);
				break;
			}
			case "tool_execution_end": {
				const label = (ev.toolCallId && this.labels.get(ev.toolCallId)) || toolLabel(String(ev.toolName ?? "tool"));
				if (ev.toolCallId) this.labels.delete(ev.toolCallId);
				if (ev.isError) failTail(rec, label);
				if (this.labels.size === 0) rec.activity = THINKING;
				if (ev.toolCallId) addResult(rec, ev.toolCallId, partsText(ev.result?.content), ev.isError === true);
				break;
			}
			case "message_update": {
				if (ev.message?.role === "assistant") setLive(rec, partsText(ev.message.content));
				if (ev.message?.role !== "assistant" || this.labels.size > 0) break;
				const kind = ev.assistantMessageEvent?.type ?? "";
				if (kind.startsWith("thinking")) rec.activity = THINKING;
				else if (kind.startsWith("text")) rec.activity = WRITING;
				break;
			}
			case "message_end": {
				const m = ev.message;
				if (m?.role !== "assistant") break;
				rec.turns++;
				const u = m.usage ?? {};
				const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
				const cost = (u.cost as { total?: unknown } | undefined)?.total;
				const usage = rec.usage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
				usage.input += n(u.input);
				usage.output += n(u.output);
				usage.cacheRead += n(u.cacheRead);
				usage.cacheWrite += n(u.cacheWrite);
				usage.cost += n(cost);
				// The window is the last turn's alone: what was sent (cached or not) and what came back.
				// A message with no usage says nothing, not 0: the phone draws no bar rather than an empty one.
				const context = n(u.input) + n(u.cacheRead) + n(u.cacheWrite) + n(u.output);
				if (context > 0) usage.context = context;
				rec.usage = usage;
				rec.live = "";
				const blocks = assistantBlocks(rec, m);
				if (blocks.length > 0) addEntry(rec, { role: "assistant", content: blocks });
				const parts = Array.isArray(m.content) ? m.content : [];
				let text = typeof m.content === "string" ? m.content : "";
				for (const p of parts) if (p?.type === "text" && p.text) text = p.text;
				if (text.trim()) {
					rec.lastText = cleanText(text);
					pushTail(rec, `> ${text}`);
				}
				break;
			}
		}
	}
}

// ---- a Cursor run's state (cursor-agent's RunReducer)

function applyCursorState(rec: Rec, state: CursorStateLike, worktree?: string): void {
	const tools = Array.isArray(state.tools) ? state.tools : [];
	rec.turns = tools.length;
	rec.tail = tools.slice(-TAIL_LINES).map((t) => clean(`${t.ok === false ? "✗ " : ""}${cursorLabel(t.summary)}`, LINE_MAX));
	const running = tools.at(-1)?.ok === undefined ? tools.at(-1) : undefined;
	rec.activity = running ? cursorLabel(running.summary) : state.thinking ? THINKING : state.live ? WRITING : THINKING;
	const text = state.live || state.answer;
	if (text) rec.lastText = cleanText(text);
	if (worktree) rec.worktree = clean(worktree, 300);
	// Its steps as tool calls, each once, and a result once the step says how it went.
	tools.forEach((t, i) => {
		const id = `cursor-${i}`;
		if (i >= rec.cursorSeen) {
			const { name, args } = cursorCall(String(t.summary ?? ""));
			addEntry(rec, { role: "assistant", content: [callBlock(rec, id, name, args, cursorLabel(String(t.summary ?? "")))] });
			rec.cursorSeen = i + 1;
		}
		// Completed events carry the patch; the call was opened on started, so fill it in now.
		if (t.edit) attachEdit(rec, id, t.edit);
		if (t.ok !== undefined && !rec.cursorDone.has(i)) {
			rec.cursorDone.add(i);
			addResult(rec, id, "", t.ok === false);
		}
	});
	setLive(rec, typeof state.live === "string" ? state.live : "");
}

// ---- background children: their bg job's log

/** "12.3k" → 12300. */
const kNum = (s: string | undefined) => {
	if (!s) return 0;
	const n = Number.parseFloat(s);
	return Number.isFinite(n) ? Math.round(s.endsWith("k") ? n * 1000 : n) : 0;
};

const PI_TOOLS = new Set(["read", "bash", "edit", "write", "grep", "find", "ls", "web_fetch", "web_search", "subagent", "cursor"]);
const PI_RESULT =
	/^── result · (\d+) turns · ([\d.]+k?) in \(([\d.]+k?) cached\) \/ ([\d.]+k?) out(?: · ([\d.]+k?) ctx)?(?: · \$([\d.]+))? ──$/;

/** One line of the subagent progress filter's output (a background pi child's log). */
function piLogLine(rec: Rec, line: string): void {
	const bg = rec.bg;
	if (!bg) return;
	if (bg.result) {
		bg.resultLines.push(line);
		rec.lastText = cleanText(bg.resultLines.join("\n"));
		return;
	}
	// The filter's own line, before the result banner (above): `provider/model`, nothing else.
	if (line.startsWith("· using ")) {
		if (/^[^\s/]+\/\S+$/.test(line.slice(8))) actualModel(rec, line.slice(8));
		return;
	}
	if (line.startsWith("· thinking ")) {
		actualThinking(rec, line.slice(11));
		return;
	}
	const banner = PI_RESULT.exec(line);
	if (banner) {
		bg.result = true;
		closeOpen(rec);
		rec.turns = Number(banner[1]);
		rec.usage = { input: kNum(banner[2]), cacheRead: kNum(banner[3]), output: kNum(banner[4]), cacheWrite: 0, cost: Number(banner[6] ?? 0) || 0 };
		// The filter's last turn, when this pi-boehsline's writes one (older logs say only the totals).
		if (banner[5]) rec.usage.context = kNum(banner[5]);
		rec.activity = WRITING;
		return;
	}
	const turn = /^· turn (\d+) · (.*)$/.exec(line);
	if (!turn) return;
	rec.turns = Number(turn[1]);
	const body = (turn[2] ?? "").replace(/^model \d+s \xb7 /, "");
	const calls = body.split(" | ");
	const first = body.split(" ")[0] ?? "";
	// A new turn: the last one's calls are done (the filter writes no results).
	closeOpen(rec);
	if (PI_TOOLS.has(first)) {
		let last = THINKING;
		const blocks: ChildBlock[] = [];
		// The sidecar's calls in full when it has this turn (the log line is cut, and splits on a " | "
		// inside a command too); the log line's otherwise.
		const whole = fullCalls(rec, rec.turns);
		if (!whole) rec.bg?.calls?.pending.set(rec.turns, rec.seq);
		const parsed = whole?.length
			? whole
			: calls.map((call) => {
					const sp = call.indexOf(" ");
					const name = sp < 0 ? call : call.slice(0, sp);
					const arg = sp < 0 ? "" : call.slice(sp + 1);
					const key = name === "bash" ? "command" : name === "grep" || name === "find" ? "pattern" : name === "web_fetch" ? "url" : name === "web_search" ? "query" : "path";
					return { name, arguments: { [key]: arg } as Record<string, unknown> };
				});
		parsed.forEach(({ name, arguments: args }, k) => {
			last = toolLabel(name, args);
			pushTail(rec, last);
			if (blocks.length < BLOCKS_MAX) blocks.push(callBlock(rec, `bg-${rec.seq}-${k}`, name, args, last));
		});
		if (blocks.length > 0) addEntry(rec, { role: "assistant", content: blocks });
		rec.activity = last;
	} else if (body && body !== "(no text)") {
		rec.lastText = cleanText(body);
		pushTail(rec, `> ${body}`);
		addText(rec, body);
		rec.activity = THINKING;
	}
}

const CURSOR_RESULT = /^── cursor result · (.+?) · /;

/** One line of the cursor runner's log (a background Cursor run's). */
function cursorLogLine(rec: Rec, line: string): void {
	const bg = rec.bg;
	if (!bg) return;
	const banner = CURSOR_RESULT.exec(line) ?? (/^── cursor result · failed to start ──$/.test(line) ? [line, "failed"] : null);
	if (banner) {
		bg.result = true;
		closeOpen(rec);
		bg.keep = bg.full && bg.resultLines.length > 0;
		bg.full = false;
		if (!bg.keep) bg.resultLines = [];
		rec.activity = "";
		return;
	}
	if (/^── full answer \(\d+ chars\) ──$/.test(line)) {
		bg.full = true;
		bg.resultLines = [];
		return;
	}
	if (bg.result) {
		// The answer runs from the banner to "Model:"; the facts after it only name the worktree.
		const wt = /^Worktree: (.+?) \(branch /.exec(line);
		if (wt?.[1]) rec.worktree = clean(wt[1], 300);
		if (/^Model: /.test(line)) bg.keep = true;
		if (bg.keep || /^\[answer truncated at /.test(line)) return;
		bg.resultLines.push(line);
		rec.lastText = cleanText(bg.resultLines.join("\n"));
		return;
	}
	if (bg.full) {
		bg.resultLines.push(line);
		rec.lastText = cleanText(bg.resultLines.join("\n"));
		return;
	}
	const session = /^session \S+(?: · [^·]+)?(?: · in (.+))?$/.exec(line);
	if (session) {
		if (session[1]) rec.worktree = clean(session[1], 300);
		rec.activity = THINKING;
		return;
	}
	// "→ #3 edit fizz.rb": the number is the runner's step (older logs have none).
	const step = /^([→✓✗]) (?:#(\d{1,6}) )?(.+)$/.exec(line);
	if (!step?.[3]) return;
	const summary = step[3];
	const label = cursorLabel(summary);
	const stepId = step[2] ? `bg-step-${Number(step[2]) - 1}` : undefined;
	const call = () => {
		const id = stepId ?? `bg-${rec.seq}`;
		const { name, args } = cursorCall(summary);
		addEntry(rec, { role: "assistant", content: [callBlock(rec, id, name, args, label)] });
		return id;
	};
	if (step[1] === "→") {
		rec.turns++;
		pushTail(rec, label);
		rec.activity = label;
		if (!stepId || !callOf(rec, stepId)) call();
	} else {
		const recent = rec.tail.slice(-8).includes(clean(label, LINE_MAX));
		if (!recent) {
			rec.turns++;
			pushTail(rec, label);
		}
		if (step[1] === "✗") failTail(rec, label);
		rec.activity = THINKING;
		if (stepId) {
			// Its call, by number: open, already answered (a repeated line), or not seen (trimmed, or no → line).
			if (rec.open.has(stepId)) addResult(rec, stepId, "", step[1] === "✗");
			else if (!callOf(rec, stepId)) addResult(rec, call(), "", step[1] === "✗");
			return;
		}
		const open = [...rec.open].find(([, c]) => c.label === label)?.[0];
		addResult(rec, open ?? call(), "", step[1] === "✗");
	}
}

const CALLS_MAX = 2 * 1024 * 1024;

/** Read ahead without discarding late rows for earlier turns. */
function fullCalls(rec: Rec, turn?: number): { name: string; arguments: Record<string, unknown> }[] | undefined {
	const side = rec.bg?.calls;
	if (!side) return undefined;
	if ((turn === undefined || !side.turns.has(turn)) && side.offset < CALLS_MAX) {
		let fd: number | undefined;
		try {
			fd = openSync(side.path, "r");
			const buf = Buffer.alloc(READ_MAX);
			for (;;) {
				const n = readSync(fd, buf, 0, READ_MAX, side.offset);
				if (n <= 0) break;
				side.offset += n;
				const lines = (side.carry + (side.text ??= new StringDecoder("utf8")).write(buf.subarray(0, n))).split("\n");
				side.carry = lines.pop() ?? "";
				if (side.carry.length > READ_MAX) side.carry = "";
				for (const l of lines) {
					try {
						const v = JSON.parse(l) as { turn?: unknown; calls?: unknown };
						if (typeof v.turn === "number" && Array.isArray(v.calls)) {
							const calls = v.calls.filter(
								(c): c is { name: string; arguments: Record<string, unknown> } =>
									!!c && typeof c === "object" && typeof (c as { name?: unknown }).name === "string" && !!(c as { arguments?: unknown }).arguments && typeof (c as { arguments?: unknown }).arguments === "object",
							);
							if (calls.length) side.turns.set(v.turn, calls);
						}
					} catch {
						// A bad line: that turn keeps its log line's form.
					}
				}
				if (n < READ_MAX || side.offset >= CALLS_MAX) break;
			}
		} catch {
			// No sidecar (yet): the log line's form.
		} finally {
			if (fd !== undefined) closeSync(fd);
		}
	}
	if (turn === undefined) return;
	const calls = side.turns.get(turn);
	side.turns.delete(turn);
	return calls;
}

/** Repair fallback entries even on a poll with no new log lines. */
function retryCalls(rec: Rec): void {
	const side = rec.bg?.calls;
	if (!side?.pending.size) return;
	fullCalls(rec);
	for (const [turn, seq] of side.pending) {
		const slot = rec.log.find(s => s.entry.seq === seq);
		const calls = side.turns.get(turn);
		if (slot && !calls) continue;
		side.pending.delete(turn);
		side.turns.delete(turn);
		if (!slot || !calls) continue;
		const prefix = `bg-${seq}-`;
		const active = rec.open.has(prefix + "0");
		for (const id of rec.open.keys()) if (id.startsWith(prefix)) rec.open.delete(id);
		const content = calls.slice(0, BLOCKS_MAX).map(({ name, arguments: args }, k) => {
			const id = prefix + k;
			const block = callBlock(rec, id, name, args, toolLabel(name, args));
			if (!active) rec.open.delete(id);
			return block;
		});
		addEntry(rec, { role: "assistant", content }, slot);
		notify(false);
	}
}

/** What's new in a background child's log, parsed. */
function readLog(rec: Rec): void {
	const bg = rec.bg;
	if (!bg) return;
	retryCalls(rec);
	let fd: number | undefined;
	try {
		fd = openSync(bg.logPath, "r");
		const buf = Buffer.alloc(READ_MAX);
		const n = readSync(fd, buf, 0, READ_MAX, bg.offset);
		if (n <= 0) return;
		bg.offset += n;
		const lines = (bg.carry + (bg.text ??= new StringDecoder("utf8")).write(buf.subarray(0, n))).split("\n");
		bg.carry = lines.pop() ?? "";
		if (bg.skip && lines.length) {
			lines.shift();
			bg.skip = false;
		}
		if (bg.skip || bg.carry.length > READ_MAX) {
			bg.carry = "";
			bg.skip = true;
		}
		for (const l of lines) (rec.kind === "cursor" ? cursorLogLine : piLogLine)(rec, l.replace(/\r$/, ""));
	} catch {
		// Not there yet, or gone: the next read tries again.
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

type BgJob = { id?: string; endedAt?: number; exitCode?: number | null; signal?: string | null; killedByUser?: boolean; command?: string };

/** A background child's bg job ended (as bg:jobs or bg:list says). */
function bgEnded(rec: Rec, job: BgJob): void {
	if (rec.state !== "running" || !rec.bg) return;
	readLog(rec);
	if (rec.bg.carry) {
		(rec.kind === "cursor" ? cursorLogLine : piLogLine)(rec, rec.bg.carry);
		rec.bg.carry = "";
	}
	const state = job.killedByUser || job.signal ? "stopped" : job.exitCode === 0 ? "done" : "failed";
	const side = rec.kind === "cursor" && rec.bg && commandRunsCursorRunner(job.command) ? readJobDetails(rec.bg.logPath) : undefined;
	if (side?.edits) applyEdits(rec, side.edits);
	const diff = side ? transcriptOf(side) : undefined;
	end(rec, state, diff ? { diff } : {});
}

function transcriptOf(side: NonNullable<ReturnType<typeof readJobDetails>>): CursorDiffInfo | undefined {
	const diff = side.transcriptDiff ?? side.diff;
	const diffStats = side.transcriptStats ?? side.diffStats;
	if (!diff.trim() && diffStats.files === 0) return undefined;
	return { diff, diffStats, ...(side.diffPath ? { diffPath: side.diffPath } : {}) };
}

function onBgJobs(jobs: unknown): void {
	if (!Array.isArray(jobs)) return;
	for (const rec of store().children.values()) {
		if (!rec.bg || rec.state !== "running") continue;
		const job = (jobs as BgJob[]).find((j) => j?.id === rec.bg?.id);
		if (job && job.endedAt !== undefined) bgEnded(rec, job);
	}
}

function startPolling(): void {
	const s = store();
	if (s.poll) return;
	s.poll = setInterval(pollOnce, POLL_MS);
	s.poll.unref?.();
}

/** Every running background child's log, then bg's own list (its exits). */
export function pollOnce(): void {
	const s = store();
	const running = [...s.children.values()].filter((c) => c.bg && c.state === "running");
	if (running.length === 0) {
		clearInterval(s.poll);
		s.poll = undefined;
		return;
	}
	for (const rec of running) {
		const before = sig(rec);
		readLog(rec);
		if (sig(rec) !== before) notify(false);
	}
	try {
		s.events?.emit("bg:list", { reply: onBgJobs });
	} catch {}
}

/**
 * Follow this bus: bg's exits (bg:jobs), background kills, and "subagents:update" on every
 * change. Idempotent per bus; the latest one bound is where kills go.
 */
export function bindChildren(events: Bus | undefined): void {
	if (!events) return;
	const s = store();
	s.events = events;
	if (s.bound.has(events)) return;
	s.bound.add(events);
	try {
		events.on?.("bg:jobs", onBgJobs);
	} catch {}
	const off = onChildrenChange(() => {
		try {
			events.emit("subagents:update", { children: listChildren() });
		} catch {
			off(); // a bus from before a /reload: pi refuses it now
		}
	});
}

export type StopResult = "stopped" | "not_found" | "ended" | "unstoppable";

/**
 * Stop the one bg job with this id, session and start time. "unstoppable" when bg left it running
 * (not that job, or its pid couldn't be checked); "unknown" when bg took it and never said how it went.
 */
export function stopExactJob(events: Bus, id: string, session: string, startedAt: number): StopResult | "unknown" {
	let answer: { killed: boolean; ended?: boolean } | undefined;
	const req = { id, session, startedAt, wake: true, accepted: false, reply: (r: { killed: boolean; ended?: boolean }) => { answer = r; } };
	try {
		events.emit("bg:kill", req);
	} catch {}
	if (!req.accepted) return "unstoppable";
	if (!answer) return "unknown";
	if (answer.killed) return "stopped";
	return answer.ended === false ? "unstoppable" : "ended";
}

/**
 * Stop one of this session's children: its own abort (foreground) or its bg job's kill
 * (background). Anything not in `sessionId`'s list is not found. With `startedAt` (Botsun core's
 * phone stop) it must be that very child, and bg checks its job's session and start time too.
 */
export function stopChild(sessionId: string | null, id: string, startedAt?: number): StopResult | "unknown" {
	const exact = startedAt !== undefined;
	const rec = store().children.get(id);
	if (!rec || sessionId === null || rec.sessionId !== sessionId || (exact && rec.startedAt !== startedAt)) return "not_found";
	if (rec.state !== "running") return "ended";
	if (rec.bg) {
		const events = store().events;
		if (!events) return "unstoppable";
		if (exact) {
			if (rec.bg.startedAt === undefined) return "unstoppable";
			const result = stopExactJob(events, rec.bg.id, sessionId, rec.bg.startedAt);
			if (result === "stopped") rec.stopping = true;
			return result;
		}
		let killed = false;
		const req = { id: rec.bg.id, wake: true, accepted: false, reply: (r: { killed: boolean }) => { killed = r.killed; } };
		try {
			events.emit("bg:kill", req);
		} catch {
			return "unstoppable";
		}
		if (!req.accepted) return "unstoppable";
		// Its job had already exited (the next poll reads how): it ended on its own, not stopped.
		if (!killed) return "ended";
		rec.stopping = true;
		return "stopped";
	}
	if (!rec.stop) return "unstoppable";
	rec.stopping = true;
	try {
		rec.stop();
	} catch {
		if (exact) {
			rec.stopping = false;
			return "unstoppable";
		}
	}
	return "stopped";
}

/** The pi session a tool call runs in (its context's session id), or null. */
export function sessionOf(ctx: unknown): string | null {
	try {
		const id = (ctx as { sessionManager?: { getSessionId?: () => string | undefined } })?.sessionManager?.getSessionId?.();
		return typeof id === "string" && id ? id : null;
	} catch {
		return null;
	}
}

/** Tests only: forget every child and timer. */
export function resetChildren(): void {
	const s = store();
	clearInterval(s.poll);
	clearTimeout(s.sweep);
	s.poll = undefined;
	s.sweep = undefined;
	s.children.clear();
	s.events = undefined;
}
