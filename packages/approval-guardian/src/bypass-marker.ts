import { createHash, randomBytes } from "node:crypto";
import {
	chmodSync,
	closeSync,
	constants,
	fstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	readdirSync,
	realpathSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export const BYPASS_MARKER_DIR_NAME = "approval-guardian";
/**
 * One marker per session, named after sha256(sessionId). A session's shutdown and another
 * session's startup then never share a file, so a parallel pi-restart-all can neither lose a
 * marker to a rename race nor let a stale row overwrite a newer one.
 */
export const BYPASS_MARKER_SUBDIR_NAME = "bypassed";
/** The one-file marker that preceded the per-session files. It is never read, only removed. */
export const LEGACY_BYPASS_MARKER_FILE_NAME = "bypassed-sessions.json";
const MAX_MARKER_FILES = 200;
const MAX_MARKER_BYTES = 64 * 1024;
const MARKER_NAME_RE = /^[0-9a-f]{64}\.json$/;

export interface BypassMarkerRow {
	/** The session the marker belongs to: its sha256 is the file name, so a copied file is ignored. */
	sessionId: string;
	sessionFile: string;
	at: string;
}

export type BypassMarkers = Record<string, BypassMarkerRow>;

export function bypassMarkerDir(): string {
	return join(getAgentDir(), BYPASS_MARKER_DIR_NAME);
}

export function bypassedDir(): string {
	return join(bypassMarkerDir(), BYPASS_MARKER_SUBDIR_NAME);
}

/**
 * Best effort: drop the old one-file marker on the first run after an upgrade. It is never read,
 * so a session that was bypassed when the upgrade happened does not get its bypass back; leaving
 * the file would only keep a stale list of sessions that restore nothing.
 */
export function removeLegacyBypassMarkerFile(): void {
	try {
		unlinkSync(join(bypassMarkerDir(), LEGACY_BYPASS_MARKER_FILE_NAME));
	} catch {}
}

function markerName(sessionId: string): string {
	return `${createHash("sha256").update(sessionId, "utf8").digest("hex")}.json`;
}

export function bypassMarkerPath(sessionId: string): string {
	return join(bypassedDir(), markerName(sessionId));
}

function isMarkerRow(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** A marker file read: its row, or why it is not one. `drop` is set only for a file that can
 * never be a marker (a link, a non-file, an oversize or malformed row), never for a temporary
 * open or read failure on another session's valid marker. */
interface MarkerRead {
	row?: BypassMarkerRow;
	drop: boolean;
}

/** This install's row for this session, or why the file is not one. */
function readMarkerFile(path: string, expectedName: string): MarkerRead {
	// O_NOFOLLOW: a symlink swapped in between the listing and the open is opened as itself, never
	// followed, so no marker can be read through a link to another file.
	let fd: number;
	try {
		fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
	} catch (error) {
		// ELOOP is a link, which can never be a marker. Anything else (EMFILE, EACCES, ENFILE) may
		// be another session's valid marker for as long as the pressure lasts: keep it.
		return { drop: (error as NodeJS.ErrnoException)?.code === "ELOOP" };
	}
	let raw: string;
	try {
		const info = fstatSync(fd);
		if (!info.isFile() || info.size > MAX_MARKER_BYTES) return { drop: true };
		raw = readFileSync(fd, "utf8");
	} catch {
		return { drop: false };
	} finally {
		try {
			closeSync(fd);
		} catch {}
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return { drop: true };
	}
	if (!isMarkerRow(parsed)) return { drop: true };
	const row = parsed as { sessionId?: unknown; sessionFile?: unknown; at?: unknown };
	if (
		typeof row.sessionId !== "string" ||
		typeof row.sessionFile !== "string" ||
		typeof row.at !== "string"
	) {
		return { drop: true };
	}
	// A row moved under another session's name is not that session's marker.
	if (markerName(row.sessionId) !== expectedName) return { drop: true };
	return { drop: false, row: { sessionId: row.sessionId, sessionFile: row.sessionFile, at: row.at } };
}

/** This install's row for this session, or undefined for a missing, foreign or malformed file. */
function readMarker(path: string, expectedName: string): BypassMarkerRow | undefined {
	return readMarkerFile(path, expectedName).row;
}

export function readBypassMarkers(dir = bypassedDir()): BypassMarkers {
	removeLegacyBypassMarkerFile();
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return {};
	}
	const markers: BypassMarkers = {};
	for (const name of names) {
		if (!MARKER_NAME_RE.test(name)) continue;
		const row = readMarker(join(dir, name), name);
		if (row) markers[row.sessionId] = row;
	}
	return markers;
}

interface MarkerFile {
	path: string;
	row: BypassMarkerRow;
}

function markerFiles(dir = bypassedDir()): MarkerFile[] {
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return [];
	}
	const files: MarkerFile[] = [];
	for (const name of names) {
		if (!MARKER_NAME_RE.test(name)) continue;
		const path = join(dir, name);
		const read = readMarkerFile(path, name);
		if (read.row) {
			files.push({ path, row: read.row });
			continue;
		}
		// A file that can never be a marker restores nothing: drop it. A temporary open or read
		// failure (EMFILE, EACCES) on another session's valid marker is left for the next pass.
		// unlink removes a link itself, never what it points at.
		if (!read.drop) continue;
		try {
			unlinkSync(path);
		} catch {}
	}
	return files;
}

/** Keep the newest MAX_MARKER_FILES markers, oldest `at` first, so a burst of sessions is capped. */
function pruneBypassMarkers(keepPath: string): void {
	const files = markerFiles().sort((left, right) => {
		if (left.row.at !== right.row.at) return left.row.at < right.row.at ? -1 : 1;
		return left.row.sessionId === right.row.sessionId ? 0 : left.row.sessionId < right.row.sessionId ? -1 : 1;
	});
	let excess = Math.max(0, files.length - MAX_MARKER_FILES);
	if (excess === 0) return;
	const keep = files.findIndex((file) => file.path === keepPath);
	for (let at = 0; at < files.length && excess > 0; at++) {
		if (at === keep) continue;
		try {
			unlinkSync(files[at].path);
		} catch {}
		excess -= 1;
	}
}

/**
 * Writes the row to a unique temp name and renames it into place: the final file only ever
 * appears whole and 0600, and concurrent writers can never clobber each other's temp file.
 */
function writeMarker(row: BypassMarkerRow): void {
	const dir = bypassedDir();
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	chmodSync(bypassMarkerDir(), 0o700);
	chmodSync(dir, 0o700);
	const path = bypassMarkerPath(row.sessionId);
	const temporaryPath = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
	try {
		writeFileSync(temporaryPath, `${JSON.stringify(row)}\n`, {
			mode: 0o600,
			flag: "wx",
		});
		renameSync(temporaryPath, path);
	} finally {
		try {
			unlinkSync(temporaryPath);
		} catch {}
	}
}

export function rememberBypassMarker(
	sessionId: string | undefined,
	sessionFile: string | undefined,
	now: Date = new Date(),
): void {
	if (!sessionId || !sessionFile) return;
	removeLegacyBypassMarkerFile();
	try {
		writeMarker({ sessionId, sessionFile, at: now.toISOString() });
		pruneBypassMarkers(bypassMarkerPath(sessionId));
	} catch {}
}

export function forgetBypassMarker(sessionId: string | undefined): void {
	if (!sessionId) return;
	try {
		unlinkSync(bypassMarkerPath(sessionId));
	} catch {}
}

function realSessionFile(path: string): string | undefined {
	try {
		return realpathSync(path);
	} catch {
		return undefined;
	}
}

function sameSessionFile(left: string, right: string): boolean {
	const realLeft = realSessionFile(left);
	const realRight = realSessionFile(right);
	return realLeft !== undefined && realRight !== undefined
		? realLeft === realRight
		: left === right;
}

export function consumeMatchingBypassMarker(
	sessionId: string | undefined,
	sessionFile: string | undefined,
): boolean {
	if (!sessionId || !sessionFile) return false;
	const path = bypassMarkerPath(sessionId);
	const row = readMarker(path, basename(path));
	if (!row) return false;
	if (!sameSessionFile(sessionFile, row.sessionFile)) return false;
	try {
		unlinkSync(path);
	} catch {
		// Fail closed: a marker that cannot be removed is not consumed, so the bypass stays off.
		return false;
	}
	return true;
}
