/**
 * Botsun's icon strips on this Mac, and the Kitty graphics that draw them in text cells: shared by
 * /icon's picker (lib/icon-picker.ts) and the footer avatar
 * (extensions/session-icon). The strips are Botsun's export (~/.local/share/botsun/icons/<look>/
 * <color>.png, `bin/botsun icons export`, BOTSUN_ICONS_DIR to move it), with a manifest.json that
 * lists every look and color, so a look can be picked and drawn with no Botsun running.
 *
 * Images go through Unicode placeholders (U=1), wrapped for tmux passthrough, so a picture sits in
 * cells pi-tui lays out like any other text.
 */
import { spawnSync } from "node:child_process";
import { constants, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { open, readFile, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { deflate, inflate } from "node:zlib";
import { agentDir } from "./agent-dir.ts";
import type { LookChoice, NamingCatalog } from "./icon-suggestion.ts";

const inflateAsync = promisify(inflate);
const deflateAsync = promisify(deflate);

export const iconsDir = (): string => process.env.BOTSUN_ICONS_DIR || join(homedir(), ".local/share/botsun/icons");

export interface Manifest {
	revision?: string;
	colors?: unknown;
	looks?: unknown;
	frame?: { width?: number; height?: number };
	idle_index?: number;
	blink_indexes?: number[];
	busy_index?: number;
	busy_frames?: number;
}

export function manifest(dir: string): Manifest | null {
	try {
		return JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Manifest;
	} catch {
		return null;
	}
}

// ── PNG: one frame out of a strip ─────────────────────────────────────────────

/**
 * One frame of a horizontal strip as RGBA, without decoding the rest of each row: a filter reads
 * only bytes left of and above the one it restores, so the frame's columns unfilter on their own.
 * 8-bit RGBA, non-interlaced only (what Botsun exports); anything else is null.
 */
export async function stripFrame(png: Buffer, frame: number, size: number): Promise<{ w: number; h: number; rgba: Buffer } | null> {
	return (await stripFrames(png, [frame], size))?.[0] ?? null;
}

/** Several frames of a strip, in the order asked, from one decode: null if any is out of range, or if
 * the strip isn't `whole` in size when that is given. Its data never inflates past what its size needs. */
export async function stripFrames(png: Buffer, frames: number[], size: number, whole?: { width: number; height: number }): Promise<{ w: number; h: number; rgba: Buffer }[] | null> {
	if (png.length < 33 || png.readUInt32BE(0) !== 0x89504e47) return null;
	let off = 8;
	let width = 0;
	let height = 0;
	const idat: Buffer[] = [];
	while (off + 8 <= png.length) {
		const len = png.readUInt32BE(off);
		const type = png.toString("latin1", off + 4, off + 8);
		const data = png.subarray(off + 8, off + 8 + len);
		if (type === "IHDR") {
			width = data.readUInt32BE(0);
			height = data.readUInt32BE(4);
			if (data[8] !== 8 || data[9] !== 6 || data[12] !== 0) return null; // 8-bit, RGBA, no interlace
		} else if (type === "IDAT") idat.push(data);
		else if (type === "IEND") break;
		off += 12 + len;
	}
	if (!width || !height || !idat.length) return null;
	if (whole && (width !== whole.width || height !== whole.height)) return null;
	if (!frames.length || frames.some((f) => !Number.isInteger(f) || f < 0 || (f + 1) * size > width) || size > height) return null;
	const stride = width * 4;
	const raw = await inflateAsync(Buffer.concat(idat), { maxOutputLength: height * (stride + 1) });
	const need = (Math.max(...frames) + 1) * size * 4; // bytes of each row to restore: up to the last frame's right edge
	const prev = Buffer.alloc(need);
	const cur = Buffer.alloc(need);
	const outs = frames.map(() => Buffer.alloc(size * size * 4));
	for (let y = 0; y < size; y++) {
		const base = y * (stride + 1);
		if (base + 1 + need > raw.length) return null;
		const filter = raw[base]!;
		for (let i = 0; i < need; i++) {
			const x = raw[base + 1 + i]!;
			const a = i >= 4 ? cur[i - 4]! : 0;
			const b = prev[i]!;
			const c = i >= 4 ? prev[i - 4]! : 0;
			let v: number;
			switch (filter) {
				case 0: v = x; break;
				case 1: v = x + a; break;
				case 2: v = x + b; break;
				case 3: v = x + ((a + b) >> 1); break;
				case 4: {
					const p = a + b - c;
					const pa = Math.abs(p - a);
					const pb = Math.abs(p - b);
					const pc = Math.abs(p - c);
					v = x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
					break;
				}
				default: return null;
			}
			cur[i] = v & 255;
		}
		frames.forEach((f, n) => cur.copy(outs[n]!, y * size * 4, f * size * 4, (f + 1) * size * 4));
		cur.copy(prev);
	}
	return outs.map((rgba) => ({ w: size, h: size, rgba }));
}

/** Halve an RGBA square until it is at most max px: a box average, alpha-weighted. */
export function shrink(img: { w: number; h: number; rgba: Buffer }, max: number): { w: number; h: number; rgba: Buffer } {
	let { w, h, rgba } = img;
	while (w > max && w % 2 === 0 && h % 2 === 0) {
		const nw = w / 2;
		const nh = h / 2;
		const next = Buffer.alloc(nw * nh * 4);
		for (let y = 0; y < nh; y++) {
			for (let x = 0; x < nw; x++) {
				let r = 0, g = 0, b = 0, a = 0;
				for (const [dx, dy] of [[0, 0], [1, 0], [0, 1], [1, 1]] as const) {
					const i = ((y * 2 + dy) * w + (x * 2 + dx)) * 4;
					const al = rgba[i + 3]!;
					r += rgba[i]! * al; g += rgba[i + 1]! * al; b += rgba[i + 2]! * al; a += al;
				}
				const o = (y * nw + x) * 4;
				if (a) { next[o] = Math.round(r / a); next[o + 1] = Math.round(g / a); next[o + 2] = Math.round(b / a); }
				next[o + 3] = Math.round(a / 4);
			}
		}
		w = nw; h = nh; rgba = next;
	}
	return { w, h, rgba };
}

// ── Kitty graphics ────────────────────────────────────────────────────────────

const wrap = (seq: string) => (process.env.TMUX ? `\x1bPtmux;${seq.replace(/\x1b/g, "\x1b\x1b")}\x1b\\` : seq);
const apc = (keys: string, payload = "") => wrap(`\x1b_G${keys}${payload ? `;${payload}` : ""}\x1b\\`);

/** Transmit raw RGBA (zlib, o=z) in <=4096-byte base64 chunks, then a virtual placement of cols x rows cells. */
export function kittyTransmit(id: number, w: number, h: number, zrgba: Buffer, cols: number, rows: number): string {
	return kittyData(`a=t,f=32,o=z,s=${w},v=${h},i=${id},q=2`, zrgba) + apc(`a=p,U=1,i=${id},c=${cols},r=${rows},q=2`);
}

/** zlib RGBA in <=4096-byte base64 chunks; keys go on the first chunk only. */
function kittyData(keys: string, z: Buffer): string {
	const b64 = z.toString("base64");
	let seq = "";
	for (let i = 0; i < b64.length; i += 4096) {
		const more = i + 4096 < b64.length ? 1 : 0;
		seq += apc(i === 0 ? `${keys},m=${more}` : `m=${more}`, b64.slice(i, i + 4096));
	}
	return seq;
}

/**
 * An idle frame that blinks, as the avatar does: the blink frames shut and open again (50, 90,
 * 50 ms), then the open eyes for restMs, looping. No blink frames: a still picture.
 */
export function kittyBlinking(id: number, w: number, h: number, idle: Buffer, blinks: Buffer[], cols: number, rows: number, restMs: number): string {
	const shut = [...blinks, ...blinks.slice(0, -1).reverse()].map((f, n): [Buffer, number] => [f, n === blinks.length - 1 ? 90 : 50]);
	return kittyLoop(id, w, h, [[idle, restMs], ...shut], cols, rows);
}

/** Frames, each shown for its own ms, looping forever. One frame: a still picture. */
export function kittyLoop(id: number, w: number, h: number, frames: [Buffer, number][], cols: number, rows: number): string {
	const [first, ...rest] = frames;
	if (!first) return "";
	let seq = kittyTransmit(id, w, h, first[0], cols, rows);
	if (!rest.length) return seq;
	for (const [f, ms] of rest) seq += kittyData(`a=f,f=32,o=z,s=${w},v=${h},i=${id},z=${Math.round(ms)},q=2`, f);
	seq += apc(`a=a,i=${id},r=1,z=${Math.round(first[1])},q=2`); // the first frame's own gap
	return seq + apc(`a=a,i=${id},s=3,v=1,q=2`); // loop forever
}

export const kittyDelete = (id: number): string => apc(`a=d,d=I,i=${id},q=2`);

// Kitty's row/column diacritics, in order (the first few of rowcolumn-diacritics.txt).
const DIACRITICS = ["\u0305", "\u030D", "\u030E", "\u0310", "\u0312", "\u033D", "\u033E", "\u033F"];

/** One row of an image's placeholder cells: the id rides in the 24-bit foreground. */
export function placeholderRow(id: number, row: number, cols: number): string {
	let cells = "";
	for (let col = 0; col < cols; col++) cells += `\u{10EEEE}${DIACRITICS[row]}${DIACRITICS[col]}`;
	return `\x1b[38;2;${(id >> 16) & 255};${(id >> 8) & 255};${id & 255}m${cells}\x1b[39m`;
}

/** Whether the picker can be drawn: a terminal that can, and Botsun's export to draw from. */
export const canDrawIcons = (): boolean => existsSync(join(iconsDir(), "manifest.json")) && terminalDrawsIcons();

/** Whether this terminal draws Kitty images through placeholders: Ghostty, Kitty, WezTerm or Rex, in tmux or not. */
export function terminalDrawsIcons(): boolean {
	if (process.env.BOTSUN_ICON_IMAGES === "0") return false;
	const kittyish = (s: string | undefined) => /ghostty|kitty|wezterm|\brex\b/i.test(s ?? "");
	if (process.env.TMUX) {
		try {
			const r = spawnSync("tmux", ["display-message", "-p", "#{client_termname} #{client_termtype}"], { encoding: "utf8", timeout: 1000 });
			if (kittyish(r.stdout)) return true;
		} catch {}
		return false;
	}
	return kittyish(process.env.TERM_PROGRAM) || kittyish(process.env.TERM) || !!process.env.KITTY_WINDOW_ID;
}

// ── Frames, cut once ──────────────────────────────────────────────────────────

/** A strip's frames, zlib'd: at rest, its blink, and (when asked for) its busy loop, a frame every busyMs. */
export type Frames = { w: number; h: number; z: Buffer; blinks: Buffer[]; busy: Buffer[]; busyMs: number };
const frameCache = new Map<string, Promise<Frames | null>>();

async function cutFrames(png: Buffer, m: Manifest | null, px: number, busyMs: number, withBusy: boolean, whole?: { width: number; height: number }): Promise<Frames | null> {
	const size = m?.frame?.width ?? 128;
	const idle = m?.idle_index ?? 0;
	const blinkAt = (m?.blink_indexes ?? []).filter((i) => Number.isInteger(i) && i >= 0).slice(0, 4);
	const busyAt = withBusy && m?.busy_index ? Array.from({ length: Math.min(BUSY_MAX, m.busy_frames ?? 0) }, (_, i) => m.busy_index! + i) : [];
	const all = await stripFrames(png, [idle, ...blinkAt, ...busyAt], size, whole);
	const imgs = all ?? (await stripFrames(png, [idle], size, whole));
	if (!imgs) return null;
	const smalls = imgs.map((img) => shrink(img, px));
	const z = await Promise.all(smalls.map((img) => deflateAsync(img.rgba)));
	return { w: smalls[0]!.w, h: smalls[0]!.h, z: z[0]!, blinks: z.slice(1, 1 + blinkAt.length), busy: z.slice(1 + blinkAt.length), busyMs };
}

const BUSY_MAX = 60;
const BUSY_MS = 120;

const gap = (ms: unknown): number => (typeof ms === "number" && Number.isFinite(ms) ? Math.min(2000, Math.max(40, Math.round(ms))) : BUSY_MS);

/** A look's frames in a color from Botsun's export, shrunk to at most px, or null. */
export function frameFor(dir: string, look: string, color: string, px: number, withBusy = false): Promise<Frames | null> {
	const m = manifest(dir);
	const key = `${dir}/${look}/${color}/${px}/${withBusy}@${m?.revision ?? ""}`;
	let p = frameCache.get(key);
	if (!p) {
		p = (async () => {
			if (!m || !/^[a-z0-9.]{1,40}$/.test(look) || !/^[a-z]{1,20}$/.test(color)) return null;
			const png = await readFile(join(dir, look, `${color}.png`));
			const entry = (m.looks as Record<string, { frame_ms?: unknown } | undefined> | undefined)?.[look];
			return cutFrames(png, m, px, gap(entry?.frame_ms), withBusy);
		})().catch(() => null);
		frameCache.set(key, p);
	}
	return p;
}

/** The picture Botsun's host drew of a session's look, in the export's strip layout. */
export interface HostStrip {
	path: string;
	frameMs: number;
}

const HOST_LAYOUT: Manifest = { frame: { width: 128, height: 128 }, idle_index: 0, blink_indexes: [1, 2], busy_index: 3, busy_frames: 24 };
const HOST_SIZE = { width: 27 * 128, height: 128 };
const HOST_STRIP_MAX = 4 * 1024 * 1024;
/** What the host calls a strip: its renderer's version, the drawing's sha256, the color and the pace. */
const HOST_STRIP_NAME = /^\d{1,4}-[0-9a-f]{64}-[a-z]{1,20}-\d{1,5}\.png$/;

/** The one folder Botsun's host draws into, and so the only one a strip is read from. */
export const hostStripsDir = (): string => join(homedir(), ".local/share/botsun/icon-strips");

/** An icons line's strip field, checked; undefined for anything else. */
export function takeStrip(raw: unknown): HostStrip | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const { path, frame_ms: ms } = raw as { path?: unknown; frame_ms?: unknown };
	if (typeof path !== "string" || path !== join(hostStripsDir(), basename(path)) || !HOST_STRIP_NAME.test(basename(path))) return undefined;
	return { path, frameMs: gap(ms) };
}

/** The host's strip as frames, or null when it isn't there or isn't a plain file of a strip's size
 * (the caller falls back). O_NONBLOCK: opening a pipe left under that name doesn't wait for a writer. */
export async function hostFrames(strip: HostStrip, px: number): Promise<Frames | null> {
	let file: FileHandle | undefined;
	try {
		file = await open(strip.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		const info = await file.stat();
		if (!info.isFile() || info.size > HOST_STRIP_MAX) return null;
		const png = Buffer.alloc(info.size);
		const { bytesRead } = await file.read(png, 0, png.length, 0);
		return await cutFrames(png.subarray(0, bytesRead), HOST_LAYOUT, px, strip.frameMs, true, HOST_SIZE);
	} catch {
		return null;
	} finally {
		await file?.close().catch(() => {});
	}
}

// ── Picking a look with no Botsun ─────────────────────────────────────────────

const LOOK_ID = /^[a-z0-9_-]{1,40}(\.[a-z0-9_-]{1,40})?$/;
const COLOR_ID = /^[a-z]{1,20}$/;
const NOTE_MAX = 80;
const NOTE_BAD = /[\p{Cc}\u2028\u2029\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/u;

/** Where the words Botsun last sent for its looks are kept, so a name picked offline reads them too. */
export const lookNotesFile = (): string => join(agentDir(), "boehsline", "botsun-look-notes.json");

/** What each look draws, as Botsun's looks pages said (botsun-owner keeps them here). Bad entries are skipped. */
export function readLookNotes(file = lookNotesFile()): Record<string, string> {
	try {
		const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
		const out: Record<string, string> = {};
		for (const [id, about] of Object.entries(raw as Record<string, unknown>)) {
			if (LOOK_ID.test(id) && typeof about === "string" && about.length <= NOTE_MAX && !NOTE_BAD.test(about)) out[id] = about;
		}
		return out;
	} catch {
		return {};
	}
}

/** Keep Botsun's words for its looks (written whole, through a temp file); false when it couldn't. */
export function saveLookNotes(notes: Record<string, string>, file = lookNotesFile()): boolean {
	try {
		mkdirSync(dirname(file), { recursive: true });
		const tmp = `${file}.${process.pid}.tmp`;
		writeFileSync(tmp, `${JSON.stringify(notes)}\n`, { mode: 0o600 });
		renameSync(tmp, file);
		return true;
	} catch {
		return false;
	}
}

/**
 * The looks and colors Botsun's export on this Mac offers (its manifest), with the words Botsun
 * last sent for them: what auto-session-name picks from when Botsun isn't connected. Null with
 * no export.
 */
export function localCatalog(dir = iconsDir(), notesFile = lookNotesFile()): NamingCatalog | null {
	const m = manifest(dir);
	if (!m || !m.looks || typeof m.looks !== "object" || !Array.isArray(m.colors)) return null;
	const colors = m.colors.filter((c): c is string => typeof c === "string" && COLOR_ID.test(c));
	const ids = Object.keys(m.looks as Record<string, unknown>).filter((id) => LOOK_ID.test(id));
	if (!colors.length || !ids.length) return null;
	const notes = readLookNotes(notesFile);
	const looks: LookChoice[] = ids.map((id) => (notes[id] ? { id, about: notes[id] } : { id }));
	return { looks, colors };
}
