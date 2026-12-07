import {
	chmodSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export const BYPASS_MARKER_DIR_NAME = "approval-guardian";
export const BYPASS_MARKER_FILE_NAME = "bypassed-sessions.json";
const MAX_MARKER_ROWS = 200;
const MAX_MARKER_BYTES = 64 * 1024;

export interface BypassMarkerRow {
	sessionFile: string;
	at: string;
}

export type BypassMarkers = Record<string, BypassMarkerRow>;

export function bypassMarkerDir(): string {
	return join(getAgentDir(), BYPASS_MARKER_DIR_NAME);
}

export function bypassMarkerPath(): string {
	return join(bypassMarkerDir(), BYPASS_MARKER_FILE_NAME);
}

function isMarkerRow(value: unknown): value is BypassMarkerRow {
	if (!value || typeof value !== "object") return false;
	const row = value as { sessionFile?: unknown; at?: unknown };
	return typeof row.sessionFile === "string" && typeof row.at === "string";
}

export function readBypassMarkers(path = bypassMarkerPath()): BypassMarkers {
	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch {
		return {};
	}
	if (raw.length > MAX_MARKER_BYTES) return {};
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return {};
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
	const markers: BypassMarkers = {};
	for (const [sessionId, row] of Object.entries(parsed)) {
		if (isMarkerRow(row)) markers[sessionId] = row;
	}
	return markers;
}

function byAge(markers: BypassMarkers): Array<[string, BypassMarkerRow]> {
	return Object.entries(markers).sort(([, a], [, b]) =>
		a.at === b.at ? 0 : a.at < b.at ? -1 : 1,
	);
}

function cappedMarkers(markers: BypassMarkers): BypassMarkers {
	let kept = byAge(markers).slice(-MAX_MARKER_ROWS);
	while (kept.length > 0 && JSON.stringify(Object.fromEntries(kept)).length > MAX_MARKER_BYTES) {
		kept = kept.slice(1);
	}
	return Object.fromEntries(kept);
}

function writeBypassMarkers(markers: BypassMarkers, path = bypassMarkerPath()): void {
	const dir = bypassMarkerDir();
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	chmodSync(dir, 0o700);
	const temporaryPath = `${path}.tmp`;
	try {
		unlinkSync(temporaryPath);
	} catch {}
	writeFileSync(temporaryPath, `${JSON.stringify(markers)}\n`, {
		mode: 0o600,
		flag: "wx",
	});
	renameSync(temporaryPath, path);
}

export function rememberBypassMarker(
	sessionId: string | undefined,
	sessionFile: string | undefined,
	now: Date = new Date(),
): void {
	if (!sessionId || !sessionFile) return;
	const markers = readBypassMarkers();
	markers[sessionId] = { sessionFile, at: now.toISOString() };
	try {
		writeBypassMarkers(cappedMarkers(markers));
	} catch {}
}

export function forgetBypassMarker(sessionId: string | undefined): void {
	if (!sessionId) return;
	const markers = readBypassMarkers();
	if (!Object.hasOwn(markers, sessionId)) return;
	delete markers[sessionId];
	try {
		writeBypassMarkers(markers);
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
	const markers = readBypassMarkers();
	const row = Object.hasOwn(markers, sessionId) ? markers[sessionId] : undefined;
	if (!row) return false;
	if (!sameSessionFile(sessionFile, row.sessionFile)) return false;
	delete markers[sessionId];
	try {
		writeBypassMarkers(markers);
	} catch {}
	return true;
}
