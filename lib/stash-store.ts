/**
 * The message stash's stacks, per session id, shared by the stash extension (Ctrl+S, /stash)
 * and botsun-owner (the phone's stash). This is the one source of truth: every device shows it, and
 * an entry stays until someone takes or drops it. In memory on globalThis, so /reload keeps it, and
 * in <agent dir>/stash/<session>.json (0600), so a crash or a restart does too; never in model
 * context. Listeners hear every change, so the TUI's stashed bar follows edits made from the phone
 * and the phone follows Ctrl+S.
 *
 * Imports only node builtins and agent-dir: a sandbox VM gets this file from a fixed list.
 */

import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentDir } from "./agent-dir.ts";

export interface StashEntry {
	id: string;
	text: string;
	ts: number;
	/** Where it was stashed: "terminal" or "device:<id>". Auto-restore only goes back there. */
	from?: string;
}

/** A device's take, kept so the same device can ask again when the answer never reached it. */
interface Receipt extends StashEntry {
	by: string;
	at: number;
}

export const TERMINAL = "terminal";
const RECEIPT_MS = 7 * 86_400_000;
const RECEIPTS_MAX = 50;

type StashStore = Map<string, StashEntry[]>;

/** The same key the stash extension always used: stacks from before this module survive. */
const STORE_KEY = "__piMessageStash";
const TAKEN_KEY = "__piMessageStashTaken";
const LISTENERS_KEY = "__piMessageStashListeners";

type Root = typeof globalThis & {
	[STORE_KEY]?: StashStore;
	[TAKEN_KEY]?: Map<string, Receipt[]>;
	[LISTENERS_KEY]?: Set<(sessionId: string) => void>;
};

function store(): StashStore {
	const root = globalThis as Root;
	root[STORE_KEY] ??= new Map();
	return root[STORE_KEY];
}

function receipts(): Map<string, Receipt[]> {
	const root = globalThis as Root;
	root[TAKEN_KEY] ??= new Map();
	return root[TAKEN_KEY];
}

function listeners(): Set<(sessionId: string) => void> {
	const root = globalThis as Root;
	root[LISTENERS_KEY] ??= new Set();
	return root[LISTENERS_KEY];
}

function fileFor(sessionId: string): string {
	const name = /^[A-Za-z0-9][A-Za-z0-9_-]{0,120}$/.test(sessionId)
		? sessionId
		: `h.${createHash("sha256").update(sessionId).digest("hex")}`;
	return join(agentDir(), "stash", `${name}.json`);
}

function isEntry(e: unknown): e is StashEntry {
	const x = e as StashEntry | null;
	return typeof x?.id === "string" && typeof x.text === "string" && typeof x.ts === "number";
}

function load(sessionId: string): { entries: StashEntry[]; taken: Receipt[] } {
	const file = fileFor(sessionId);
	let raw: string;
	try {
		raw = readFileSync(file, "utf8");
	} catch {
		return { entries: [], taken: [] };
	}
	try {
		const data = JSON.parse(raw) as { entries: unknown[]; taken: unknown[] };
		return {
			entries: data.entries.filter(isEntry),
			taken: data.taken.filter((e): e is Receipt => isEntry(e) && typeof (e as Receipt).by === "string" && typeof (e as Receipt).at === "number"),
		};
	} catch {
		try {
			renameSync(file, `${file}.bad`);
		} catch {}
		return { entries: [], taken: [] };
	}
}

/** Best effort: a full disk leaves the stash in memory, as it always was. */
function save(sessionId: string): void {
	const entries = store().get(sessionId) ?? [];
	const taken = receipts().get(sessionId) ?? [];
	const file = fileFor(sessionId);
	if (!entries.length && !taken.length) {
		try {
			rmSync(file, { force: true });
		} catch {}
		return;
	}
	const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	try {
		mkdirSync(join(agentDir(), "stash"), { recursive: true, mode: 0o700 });
		writeFileSync(tmp, JSON.stringify({ entries, taken }), { mode: 0o600, flag: "wx", flush: true });
		renameSync(tmp, file);
	} catch {
		try {
			rmSync(tmp, { force: true });
		} catch {}
	}
}

/**
 * The live stack for a session (oldest first; the top is the last), read from disk the first time.
 * Mutate, then call stashChanged; don't hold it across an await, since an emptied stack is let go.
 * Empty stacks don't linger: stashChanged drops this session's when it empties, and a lookup that
 * has to create one drops other sessions' empty ones (only read, never changed), so a long-lived
 * process that switches sessions doesn't keep an entry per session it ever saw.
 */
export function stashStack(sessionId: string): StashEntry[] {
	const stacks = store();
	let stack = stacks.get(sessionId);
	if (!stack) {
		for (const [id, other] of stacks) if (other.length === 0) stacks.delete(id);
		const saved = load(sessionId);
		stack = saved.entries;
		stacks.set(sessionId, stack);
		if (saved.taken.length && !receipts().has(sessionId)) receipts().set(sessionId, saved.taken);
	}
	return stack;
}

export function newStashId(): string {
	return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Saves this session's stack and tells every listener. An emptied stack's entry is let go. */
export function stashChanged(sessionId: string): void {
	save(sessionId);
	const stacks = store();
	if (stacks.get(sessionId)?.length === 0) stacks.delete(sessionId);
	for (const fn of listeners()) {
		try {
			fn(sessionId);
		} catch {}
	}
}

/** Called with the session id whenever a stack changes. Returns the unsubscribe. */
export function onStashChange(fn: (sessionId: string) => void): () => void {
	listeners().add(fn);
	return () => listeners().delete(fn);
}

/** Pushes a draft on top. A device repeating a push whose answer it never got finds the first one. */
export function pushStash(sessionId: string, text: string, from?: string): StashEntry {
	const stack = stashStack(sessionId);
	const same = from && from !== TERMINAL ? stack.find((e) => e.from === from && e.text === text) : undefined;
	if (same) return same;
	const entry: StashEntry = { id: newStashId(), text, ts: Date.now(), ...(from ? { from } : {}) };
	stack.push(entry);
	stashChanged(sessionId);
	return entry;
}

/**
 * Removes an entry by id and returns it (null when gone). With `by`, a device, the text is kept as a
 * receipt for a week: the same device asking again gets it again, anyone else finds it gone.
 */
export function takeStash(sessionId: string, id: string, by?: string, now = Date.now()): StashEntry | null {
	const stack = stashStack(sessionId);
	const kept = (receipts().get(sessionId) ?? []).filter((r) => now - r.at < RECEIPT_MS);
	const i = stack.findIndex((e) => e.id === id);
	if (i < 0) return by ? (kept.find((r) => r.id === id && r.by === by) ?? null) : null;
	const entry = stack.splice(i, 1)[0]!;
	if (by) kept.push({ ...entry, by, at: now });
	if (kept.length) receipts().set(sessionId, kept.slice(-RECEIPTS_MAX));
	else receipts().delete(sessionId);
	stashChanged(sessionId);
	return entry;
}

/** Takes the newest entry stashed at `from` (auto-restore); null when it has none. */
export function takeOwn(sessionId: string, from: string): StashEntry | null {
	const entry = stashStack(sessionId).findLast((e) => e.from === from);
	return entry ? takeStash(sessionId, entry.id) : null;
}

/** Moves a session's stash to the session that replaces it (/fresh): the new copy is saved first. */
export function moveStash(fromId: string, toId: string): void {
	const old = stashStack(fromId);
	if (fromId === toId || !old.length) return;
	const entries = old.map((e) => ({ ...e }));
	stashStack(toId).push(...entries);
	stashChanged(toId);
	old.length = 0;
	store().set(fromId, old);
	stashChanged(fromId);
}
