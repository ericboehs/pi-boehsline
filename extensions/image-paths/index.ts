import * as fs from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { convertToPng, resizeImage } from "@earendil-works/pi-coding-agent";
import { oneLine, sanitize } from "../../lib/text.ts";

export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_IMAGES = 5;
const MAX_PENDING = 8;

const IMAGE_MIMES: Record<string, string> = {
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
	heic: "image/heic",
};

const HEIC_BRANDS = new Set(["heic", "heix", "hevc", "hevx", "heim", "heis", "hevm", "hevs"]);
const TRAILING_PUNCTUATION = new Set([".", ",", ";", ":", "!", "?"]);

export interface ImagePathToken {
	raw: string;
	path: string;
}

export interface AttachImagePathsOptions {
	home?: string;
	resizeOptions?: Parameters<typeof resizeImage>[2];
	maxImages?: number;
	maxBytes?: number;
}

export function imageMimeForPath(path: string): string | null {
	const match = /\.([A-Za-z0-9]+)$/.exec(path);
	return match ? (IMAGE_MIMES[match[1]!.toLowerCase()] ?? null) : null;
}

export function matchesMagicBytes(mime: string, bytes: Uint8Array): boolean {
	const ascii = (start: number, length: number) => Buffer.from(bytes.subarray(start, start + length)).toString("ascii");
	switch (mime) {
		case "image/png":
			return (
				bytes.length >= 8 &&
				bytes[0] === 0x89 &&
				bytes[1] === 0x50 &&
				bytes[2] === 0x4e &&
				bytes[3] === 0x47 &&
				bytes[4] === 0x0d &&
				bytes[5] === 0x0a &&
				bytes[6] === 0x1a &&
				bytes[7] === 0x0a
			);
		case "image/jpeg":
			return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
		case "image/gif": {
			const header = bytes.length >= 6 ? ascii(0, 6) : "";
			return header === "GIF87a" || header === "GIF89a";
		}
		case "image/webp":
			return bytes.length >= 12 && ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP";
		case "image/heic":
			return bytes.length >= 12 && ascii(4, 4) === "ftyp" && HEIC_BRANDS.has(ascii(8, 4).toLowerCase());
		default:
			return false;
	}
}

function startsLocalPath(text: string, index: number): boolean {
	if (text.startsWith("~/", index)) return true;
	return text[index] === "/" && text[index + 1] !== "/" && text[index + 1] !== undefined;
}

function isBoundary(previous: string | undefined): boolean {
	if (previous === undefined) return true;
	if (/\s/.test(previous)) return true;
	return !/[A-Za-z0-9._/\\~:@-]/.test(previous) && previous !== '"' && previous !== "'" && previous !== "`";
}

function resolveToken(raw: string, unescape: boolean, home: string): string | null {
	const value = unescape ? raw.replace(/\\(.)/g, "$1") : raw;
	if (!imageMimeForPath(value)) return null;
	if (value.startsWith("~/")) return join(home, value.slice(2));
	if (value.startsWith("/") && !value.startsWith("//")) return value;
	return null;
}

export function imagePathTokens(text: string, home: string = homedir()): ImagePathToken[] {
	const out: ImagePathToken[] = [];
	let i = 0;
	while (i < text.length) {
		if (i === 0 || text[i - 1] === "\n") {
			const lineEnd = text.indexOf("\n", i);
			const end = lineEnd === -1 ? text.length : lineEnd;
			const line = text.slice(i, end).replace(/^ {0,3}/, "");
			const fence = /^(`{3,}|~{3,})/.exec(line);
			if (fence) {
				const marker = fence[1]![0]!;
				const length = fence[1]!.length;
				const closing = new RegExp(`^${marker === "`" ? "`" : "~"}{${length},}`);
				i = lineEnd === -1 ? text.length : lineEnd + 1;
				while (i < text.length) {
					const nextEnd = text.indexOf("\n", i);
					const lineText = text.slice(i, nextEnd === -1 ? text.length : nextEnd).replace(/^ {0,3}/, "");
					i = nextEnd === -1 ? text.length : nextEnd + 1;
					if (closing.test(lineText)) break;
				}
				continue;
			}
		}
		if (text[i] === "`") {
			let length = 0;
			while (text[i + length] === "`") length++;
			let j = i + length;
			let close = -1;
			while (j < text.length) {
				if (text[j] === "`") {
					let run = 0;
					while (text[j + run] === "`") run++;
					if (run === length) {
						close = j + length;
						break;
					}
					j += run;
				} else {
					j++;
				}
			}
			i = close === -1 ? i + length : close;
			continue;
		}
		const quote = text[i];
		if ((quote === '"' || quote === "'") && startsLocalPath(text, i + 1)) {
			let j = i + 1;
			while (j < text.length && text[j] !== quote && text[j] !== "\n") j++;
			if (text[j] === quote) {
				const raw = text.slice(i, j + 1);
				const path = resolveToken(text.slice(i + 1, j), quote === '"', home);
				if (path) {
					out.push({ raw, path });
					i = j + 1;
					continue;
				}
			}
		}
		if (startsLocalPath(text, i) && isBoundary(text[i - 1])) {
			let j = i;
			while (j < text.length) {
				const ch = text[j]!;
				if (ch === "\\") {
					if (j + 1 >= text.length || text[j + 1] === "\n") {
						j++;
						break;
					}
					j += 2;
					continue;
				}
				if (/\s/.test(ch) || ch === '"' || ch === "'" || ch === "`" || ch === "<" || ch === ">" || ch === "|") break;
				j++;
			}
			let end = j;
			for (;;) {
				while (end > i && TRAILING_PUNCTUATION.has(text[end - 1]!)) end--;
				const last = text[end - 1];
				if (end > i && (last === ")" || last === "]")) {
					const open = last === ")" ? "(" : "[";
					let opens = 0;
					let closes = 0;
					for (const ch of text.slice(i, end)) {
						if (ch === open) opens++;
						else if (ch === last) closes++;
					}
					if (closes > opens) {
						end--;
						continue;
					}
				}
				break;
			}
			const raw = text.slice(i, end);
			const path = resolveToken(raw, true, home);
			if (path) {
				out.push({ raw, path });
				i = j;
				continue;
			}
		}
		i++;
	}
	return out;
}

export interface ImagePathMatch {
	path: string;
	raw: string;
	mime: string;
	bytes: Buffer;
}

async function* imageMatches(text: string, options: AttachImagePathsOptions): AsyncGenerator<ImagePathMatch> {
	const home = options.home ?? homedir();
	const maxBytes = options.maxBytes ?? MAX_IMAGE_BYTES;
	const maxImages = options.maxImages ?? MAX_IMAGES;
	if (maxImages <= 0) return;
	let yielded = 0;
	for (const token of imagePathTokens(text, home)) {
		if (yielded >= maxImages) break;
		const mime = imageMimeForPath(token.path);
		if (!mime) continue;
		let handle: FileHandle;
		try {
			handle = await fs.promises.open(
				token.path,
				fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOCTTY,
			);
		} catch {
			continue;
		}
		try {
			const info = await handle.stat();
			if (!info.isFile() || info.size <= 0 || info.size > maxBytes) continue;
			const buffer = Buffer.alloc(info.size + 1);
			let total = 0;
			while (total < buffer.length) {
				const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
				if (bytesRead === 0) break;
				total += bytesRead;
			}
			if (total > maxBytes) continue;
			const bytes = buffer.subarray(0, total);
			if (!matchesMagicBytes(mime, bytes)) continue;
			yielded++;
			yield { path: token.path, raw: token.raw, mime, bytes };
		} catch {
			continue;
		} finally {
			await handle.close().catch(() => {});
		}
	}
}

export async function imagePathFiles(text: string, options: AttachImagePathsOptions = {}): Promise<ImagePathMatch[]> {
	const maxImages = options.maxImages ?? MAX_IMAGES;
	const out: ImagePathMatch[] = [];
	for await (const match of imageMatches(text, options)) {
		if (out.length >= maxImages) break;
		out.push(match);
	}
	return out;
}

async function encodeImage(
	bytes: Uint8Array,
	mime: string,
	resizeOptions: Parameters<typeof resizeImage>[2],
): Promise<ImageContent | null> {
	let input = bytes;
	let mimeType = mime;
	if (mimeType === "image/heic") {
		const converted = await convertToPng(Buffer.from(bytes).toString("base64"), mimeType).catch(() => null);
		if (!converted) return null;
		input = Buffer.from(converted.data, "base64");
		mimeType = converted.mimeType;
	}
	const resized = await resizeImage(input, mimeType, resizeOptions).catch(() => null);
	if (!resized) return null;
	return { type: "image", data: resized.data, mimeType: resized.mimeType };
}

export interface AttachedImagePaths {
	images: ImageContent[];
	raws: string[];
	names: string[];
}

export async function attachImagePathsWithRaws(
	text: string,
	options: AttachImagePathsOptions = {},
): Promise<AttachedImagePaths> {
	const images: ImageContent[] = [];
	const raws: string[] = [];
	const names: string[] = [];
	for await (const match of imageMatches(text, options)) {
		const encoded = await encodeImage(match.bytes, match.mime, options.resizeOptions);
		if (encoded) {
			images.push(encoded);
			raws.push(match.raw);
			names.push(basename(match.path));
		}
	}
	return { images, raws, names };
}

export async function attachImagePaths(text: string, options: AttachImagePathsOptions = {}): Promise<ImageContent[]> {
	return (await attachImagePathsWithRaws(text, options)).images;
}

export default function imagePathsExtension(pi: ExtensionAPI) {
	const pending: { text: string; raws: string[] }[] = [];
	pi.on("input", async (event, ctx) => {
		if (event.source !== "interactive") return;
		const remaining = MAX_IMAGES - (event.images?.length ?? 0);
		if (remaining <= 0) return;
		let attached: AttachedImagePaths;
		try {
			attached = await attachImagePathsWithRaws(event.text, {
				resizeOptions: ctx.model?.inputLimits?.images?.resize,
				maxImages: remaining,
			});
		} catch {
			return;
		}
		if (!attached.images.length) return;
		if (pending.length >= MAX_PENDING) pending.shift();
		pending.push({ text: event.text, raws: attached.raws });
		ctx.ui.notify(
			`Attached ${attached.images.length} image${attached.images.length === 1 ? "" : "s"} from paths: ${attached.names.map((name) => oneLine(sanitize(name), 80)).join(", ")}`,
			"info",
		);
		return {
			action: "transform",
			text: event.text,
			images: [...(event.images ?? []), ...attached.images],
		};
	});
	pi.on("message_end", (event) => {
		if (event.message.role !== "user" || !pending.length) return;
		const content = event.message.content;
		const text = Array.isArray(content)
			? content
					.filter((block) => block.type === "text")
					.map((block) => block.text)
					.join("\n")
			: "";
		const entry = pending[0]!;
		if (entry.text !== text) return;
		pending.shift();
		const raws = entry.raws.filter((raw) => text.includes(raw));
		if (raws.length) pi.appendEntry("image-paths", { raws });
	});
	pi.on("agent_end", (_event, ctx) => {
		if (!ctx.hasPendingMessages()) pending.length = 0;
	});
}
