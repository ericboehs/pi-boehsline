/**
 * The message stash's stacks, per session id, shared by the stash extension (Ctrl+S, /stash)
 * and botsun-owner (the phone's stash). An entry stays until someone takes or drops it.
 *
 * The one source of truth is <agent dir>/stash/<session>.json (0600): two pi processes may have the
 * same session open, so nothing is cached. Every change locks the file, reads it again, applies
 * itself by entry id and saves; one that can't be saved throws a StashError and changes nothing, so
 * the caller still has the text. Never in model context. Listeners hear this process's changes, so
 * the TUI's stashed bar follows edits made from the phone and the phone follows Ctrl+S.
 *
 * Imports only node builtins and agent-dir: a sandbox VM gets this file from a fixed list.
 */

import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";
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

interface State {
	entries: StashEntry[];
	taken: Receipt[];
}

/** A change that was refused, with a message for the person. Nothing was changed. */
export class StashError extends Error {}

export const TAKE_TOO_LONG = "Too long to bring to the phone. It's still in the stash on the computer.";
export const TAKE_UNREADABLE = "That stash has characters the phone can't read. It's still in the stash on the computer.";
export const TERMINAL = "terminal";
/** The longest text one entry holds, in UTF-8 bytes. A longer one is refused, never cut. */
export const STASH_MAX_BYTES = 256 * 1024;
const RECEIPT_MS = 7 * 86_400_000;
const RECEIPTS_MAX = 50;
/** A change waits this long for another process's, which takes milliseconds. */
const LOCK_WAIT_MS = 2000;
/** A lock older than this is left over, whoever's it was. */
const LOCK_OLD_MS = 10_000;
const TMP_OLD_MS = 3_600_000;

/** Where versions before the file kept their stacks: only read, to save them once. */
const OLD_KEY = "__piMessageStash";
const LISTENERS_KEY = "__piMessageStashListeners";

type Root = typeof globalThis & {
	[OLD_KEY]?: Map<string, StashEntry[]>;
	[LISTENERS_KEY]?: Set<(sessionId: string) => void>;
};

function listeners(): Set<(sessionId: string) => void> {
	const root = globalThis as Root;
	root[LISTENERS_KEY] ??= new Set();
	return root[LISTENERS_KEY];
}

function inMemory(sessionId: string): StashEntry[] {
	return (globalThis as Root)[OLD_KEY]?.get(sessionId) ?? [];
}

const stashDir = () => join(agentDir(), "stash");

function fileFor(sessionId: string): string {
	const name = /^[A-Za-z0-9][A-Za-z0-9_-]{0,120}$/.test(sessionId)
		? sessionId
		: `h.${createHash("sha256").update(sessionId).digest("hex")}`;
	return join(stashDir(), `${name}.json`);
}

const code = (err: unknown) => (err as NodeJS.ErrnoException | null)?.code;

function isEntry(e: unknown): e is StashEntry {
	const x = e as StashEntry | null;
	return typeof x?.id === "string" && typeof x.text === "string" && typeof x.ts === "number";
}

/** The file as it is; an absent one is empty, any other read error throws, a damaged one is null. */
function read(file: string): State | null {
	let raw: string;
	try {
		raw = readFileSync(file, "utf8");
	} catch (err) {
		if (code(err) === "ENOENT") return { entries: [], taken: [] };
		throw err;
	}
	try {
		const data = JSON.parse(raw) as { entries: unknown[]; taken: unknown[] };
		return {
			entries: data.entries.filter(isEntry),
			taken: data.taken.filter((e): e is Receipt => isEntry(e) && typeof (e as Receipt).by === "string" && typeof (e as Receipt).at === "number"),
		};
	} catch {
		return null;
	}
}

/** Sets a damaged file aside, dated now, beside any earlier one. The sweep decides how long it stays. */
function setAside(file: string): State {
	const bad = existsSync(`${file}.bad`) ? `${file}.${Date.now()}.bad` : `${file}.bad`;
	renameSync(file, bad);
	const now = new Date();
	utimesSync(bad, now, now);
	return { entries: [], taken: [] };
}

function write(file: string, state: State, held: () => void): void {
	if (!state.entries.length && !state.taken.length) {
		held();
		rmSync(file, { force: true });
		return;
	}
	const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	try {
		writeFileSync(tmp, JSON.stringify({ entries: state.entries, taken: state.taken }), { mode: 0o600, flag: "wx", flush: true });
		held();
		renameSync(tmp, file);
	} catch (err) {
		rmSync(tmp, { force: true });
		throw err;
	}
}

function readOr(file: string, fallback: string): string {
	try {
		return readFileSync(file, "utf8");
	} catch {
		return fallback;
	}
}

/** Creates `file` with `body`; false when it is there already. */
function create(file: string, body: string): boolean {
	try {
		writeFileSync(file, body, { mode: 0o600, flag: "wx" });
		return true;
	} catch (err) {
		if (code(err) === "EEXIST") return false;
		throw err;
	}
}

function olderThan(file: string, ms: number, now = Date.now()): boolean {
	try {
		return now - statSync(file).mtimeMs > ms;
	} catch {
		return false;
	}
}

/** Whether a lock's holder is gone: its process on this machine has ended, or the lock is old. */
function leftOver(lock: string): boolean {
	const [host, pid] = readOr(lock, "").split(" ");
	if (host === hostname() && Number(pid) > 0) {
		try {
			process.kill(Number(pid), 0);
		} catch (err) {
			if (code(err) === "ESRCH") return true;
		}
	}
	return olderThan(lock, LOCK_OLD_MS);
}

/** Removes a left-over lock. One process at a time, so nobody removes the lock that follows it. */
function breakLock(lock: string): void {
	const guard = `${lock}.break`;
	if (!create(guard, "")) {
		if (olderThan(guard, LOCK_OLD_MS)) rmSync(guard, { force: true });
		return;
	}
	try {
		if (leftOver(lock)) rmSync(lock, { force: true });
	} finally {
		rmSync(guard, { force: true });
	}
}

/** Runs `change` alone among all processes. `held` throws if the lock was lost, before a write. */
function locked<T>(file: string, change: (held: () => void) => T): T {
	const lock = `${file}.lock`;
	const mine = `${hostname()} ${process.pid} ${randomBytes(8).toString("hex")}`;
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	const until = Date.now() + LOCK_WAIT_MS;
	while (!create(lock, mine)) {
		if (leftOver(lock)) breakLock(lock);
		if (Date.now() > until) throw new StashError("the stash is busy in another pi: try again");
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2 + Math.random() * 8);
	}
	try {
		return change(() => {
			if (readOr(lock, "") !== mine) throw new StashError("the stash is busy in another pi: try again");
		});
	} finally {
		if (readOr(lock, "") === mine) rmSync(lock, { force: true });
	}
}

function refusing<T>(run: () => T): T {
	try {
		return run();
	} catch (err) {
		if (err instanceof StashError) throw err;
		throw new StashError(`the stash couldn't be saved (${code(err) ?? "error"})`);
	}
}

const fresh = (taken: Receipt[], now: number) => taken.filter((r) => now - r.at < RECEIPT_MS);

function withMemory(sessionId: string, entries: StashEntry[]): StashEntry[] {
	const old = inMemory(sessionId).filter((e) => !entries.some((x) => x.id === e.id));
	return old.length ? [...old.map((e) => ({ ...e })), ...entries] : entries;
}

/** One change to a session's stash, on what the file says now. Listeners hear it when it did something. */
function change<T>(sessionId: string, apply: (state: State) => T, now = Date.now()): T {
	const file = fileFor(sessionId);
	let heard = false;
	const result = refusing(() =>
		locked(file, (held) => {
			const saved = read(file) ?? setAside(file);
			const state = { entries: withMemory(sessionId, saved.entries).map((e) => ({ ...e })), taken: fresh(saved.taken, now) };
			const value = apply(state);
			state.taken = state.taken.slice(-RECEIPTS_MAX);
			heard = JSON.stringify(state.entries) !== JSON.stringify(saved.entries);
			if (heard || JSON.stringify(state.taken) !== JSON.stringify(saved.taken)) write(file, state, held);
			(globalThis as Root)[OLD_KEY]?.delete(sessionId);
			return value;
		}),
	);
	if (heard) announceStash(sessionId);
	return result;
}

function fits(text: string): string {
	if (Buffer.byteLength(text) > STASH_MAX_BYTES) throw new StashError("too long to stash: the limit is 256 KB");
	return text;
}

/** A session's stack as the file has it now (oldest first; the top is the last). To change it, call a function below. */
export function stashStack(sessionId: string): readonly Readonly<StashEntry>[] {
	let entries: StashEntry[] = [];
	try {
		entries = read(fileFor(sessionId))?.entries ?? [];
	} catch {}
	return withMemory(sessionId, entries);
}

export function newStashId(): string {
	return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Tells every listener to look again. Saves nothing. */
export function announceStash(sessionId: string): void {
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

/** The session's damaged files, set aside. One still in place is set aside first, if it can be. */
export function damagedStash(sessionId: string): string[] {
	const file = fileFor(sessionId);
	const found: string[] = [];
	try {
		if (read(file) === null) {
			try {
				locked(file, () => {
					if (read(file) === null) setAside(file);
				});
			} catch {
				found.push(file);
			}
		}
		for (const name of readdirSync(stashDir())) {
			if (name.startsWith(`${basename(file)}.`) && name.endsWith(".bad")) found.push(join(stashDir(), name));
		}
	} catch {}
	return found;
}

/** Saves a stack an older version left in memory, once. */
export function adoptStash(sessionId: string): void {
	if (inMemory(sessionId).length) change(sessionId, () => {});
}

function add(state: State, text: string, from?: string): StashEntry {
	const entry: StashEntry = { id: newStashId(), text: fits(text), ts: Date.now(), ...(from ? { from } : {}) };
	state.entries.push(entry);
	return entry;
}

/** Pushes a draft on top. A device repeating a push whose answer it never got finds the first one. */
export function pushStash(sessionId: string, text: string, from?: string): StashEntry {
	fits(text);
	return change(sessionId, (state) => {
		const same = from && from !== TERMINAL ? state.entries.find((e) => e.from === from && e.text === text) : undefined;
		return same ?? add(state, text, from);
	});
}

function remove(state: State, id: string): StashEntry | null {
	const i = state.entries.findIndex((e) => e.id === id);
	return i < 0 ? null : state.entries.splice(i, 1)[0]!;
}

/**
 * Removes an entry by id and returns it (null when gone). With `by`, a device, the text is kept as a
 * receipt for a week: the same device asking again gets it again, anyone else finds it gone.
 * `room` is the most bytes the text may take as JSON. More is refused before anything is removed.
 */
export function takeStash(sessionId: string, id: string, by?: string, now = Date.now(), room = Infinity): StashEntry | null {
	let refused = "";
	const taken = change(sessionId, (state) => {
		const receipt = by ? state.taken.find((r) => r.id === id && r.by === by) : undefined;
		const found = state.entries.find((e) => e.id === id) ?? receipt;
		if (!found) return null;
		if (room !== Infinity) {
			if (!found.text.isWellFormed()) refused = TAKE_UNREADABLE;
			else if (Buffer.byteLength(JSON.stringify(found.text)) > room) refused = TAKE_TOO_LONG;
		}
		if (refused) {
			if (found === receipt) {
				const { by: _by, at: _at, ...entry } = receipt;
				state.taken = state.taken.filter((r) => r !== receipt);
				state.entries.push(entry);
			}
			return null;
		}
		const entry = remove(state, id);
		if (entry && by) state.taken.push({ ...entry, by, at: now });
		return entry ?? receipt ?? null;
	}, now);
	if (refused) throw new StashError(refused);
	return taken;
}

/** Takes an entry and parks `text` in its place, or neither: null when the entry is gone. */
export function swapStash(sessionId: string, id: string, text: string, from: string): StashEntry | null {
	return change(sessionId, (state) => {
		const entry = remove(state, id);
		if (entry && text.trim()) add(state, text, from);
		return entry;
	});
}

/** Takes the newest entry stashed at `from` (auto-restore); null when it has none. */
export function takeOwn(sessionId: string, from: string): StashEntry | null {
	if (!stashStack(sessionId).some((e) => e.from === from)) return null;
	return change(sessionId, (state) => {
		const entry = state.entries.findLast((e) => e.from === from);
		return entry ? remove(state, entry.id) : null;
	});
}

/** Moves an entry one place: 1 is towards the top, -1 away from it. */
export function shiftStash(sessionId: string, id: string, by: 1 | -1): void {
	change(sessionId, ({ entries }) => {
		const i = entries.findIndex((e) => e.id === id);
		const other = entries[i + by];
		if (i < 0 || !other) return;
		entries[i + by] = entries[i]!;
		entries[i] = other;
	});
}

/** Changes an entry's text. One that was taken meanwhile: the edit becomes a stash of its own. */
export function editStash(sessionId: string, id: string, text: string, from: string): void {
	change(sessionId, (state) => {
		const entry = state.entries.find((e) => e.id === id);
		if (entry) entry.text = fits(text);
		else add(state, text, from);
	});
}

/**
 * Moves a session's stash to the session that replaces it (/fresh): the new copy is saved first. When
 * it can't be saved, the stash stays with the old session.
 */
export function moveStash(fromId: string, toId: string): void {
	if (fromId === toId || !stashStack(fromId).length) return;
	const [first, second] = [fileFor(fromId), fileFor(toId)].sort() as [string, string];
	try {
		adoptStash(fromId);
		locked(first, (heldFirst) =>
			locked(second, (heldSecond) => {
				const held = () => {
					heldFirst();
					heldSecond();
				};
				const [from, to] = [read(fileFor(fromId)), read(fileFor(toId))];
				if (!from || !to) return;
				write(fileFor(toId), { ...to, entries: [...to.entries, ...from.entries] }, held);
				write(fileFor(fromId), { ...from, entries: [] }, held);
			}),
		);
	} catch {}
	announceStash(toId);
	announceStash(fromId);
}

/** Whether a damaged file may hold text nobody took: all but an empty one and one whose list of stashes is whole and empty. */
function mayHoldStash(file: string): boolean {
	const raw = readFileSync(file, "utf8");
	return raw !== "" && !raw.startsWith('{"entries":[],');
}

/**
 * Deletes what is past its time from every session's file: taken text after a week, a damaged file a
 * week after it was set aside unless it may hold a stash, and what a crash left half written. A stash
 * itself never expires.
 */
export function sweepStash(now = Date.now()): void {
	let names: string[] = [];
	try {
		names = readdirSync(stashDir());
	} catch {}
	for (const name of names) {
		const file = join(stashDir(), name);
		try {
			if (name.endsWith(".json")) {
				const expired = (state: State | null) => state !== null && fresh(state.taken, now).length < state.taken.length;
				if (!expired(read(file))) continue;
				locked(file, (held) => {
					const state = read(file);
					if (state && expired(state)) write(file, { ...state, taken: fresh(state.taken, now) }, held);
				});
			} else if (olderThan(file, name.endsWith(".bad") ? RECEIPT_MS : TMP_OLD_MS, now) && /\.(bad|tmp|lock|break)$/.test(name)) {
				if (name.endsWith(".bad") && mayHoldStash(file)) continue;
				rmSync(file, { force: true });
			}
		} catch {}
	}
}
