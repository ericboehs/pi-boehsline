/**
 * Text helpers shared by extensions that each kept a copy.
 *
 * textOf: the text of a message's or tool result's content: a string as is, else the
 * `type: "text"` parts joined by `sep` (thinking, images and tool calls are skipped).
 * Callers that want it trimmed trim it.
 *
 * oneLine: any value as one line (whitespace runs, newlines included, become one space),
 * cut to `max` characters with "…" counted in.
 *
 * closestName: the name a mistyped one most likely meant, or undefined when none is near.
 */

export function textOf(content: unknown, sep = "\n"): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part): part is { type: "text"; text: string } => part?.type === "text" && typeof part.text === "string")
		.map((part) => part.text)
		.join(sep);
}

/** The two classes, as source strings: events.ts keeps a copy (it imports only node:), and its
 * test asserts the copy is this one. */
export const INVISIBLE = "[\\u061C\\u200B-\\u200F\\u202A-\\u202E\\u2060-\\u2064\\u2066-\\u2069\\uFEFF]";
export const CONTROLS = "[\\u0000-\\u0009\\u000B-\\u001F\\u007F-\\u009F\\u2028\\u2029]";
export const INVISIBLE_CHARS = new RegExp(`${INVISIBLE}+`, "g");
export const CONTROL_CHARS = new RegExp(`${CONTROLS}+`, "g");
export const HAS_UNSAFE_CHARS = new RegExp(`(?:${INVISIBLE}|${CONTROLS})`);

export function stripUnsafe(text: string): string {
	return text.replace(INVISIBLE_CHARS, "").replace(CONTROL_CHARS, " ");
}

export function sanitize(text: string): string {
	return stripUnsafe(text.replace(/\r\n/g, "\n"));
}

export function squash(text: string): string {
	return text.replace(/[ \t\r\n\f\v]+/g, " ").trim();
}

/** The first `max` code points: a cut never leaves half a surrogate pair (half an emoji). */
export function sliceChars(text: string, max: number): string {
	return [...text].slice(0, Math.max(0, max)).join("");
}

export function oneLine(value: unknown, max: number): string {
	const text = String(value ?? "")
		.replace(/\s+/g, " ")
		.trim();
	return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text;
}

/** Single-character edits (insert, delete, replace) between two strings. */
function editDistance(a: string, b: string): number {
	let row = Array.from({ length: b.length + 1 }, (_, i) => i);
	for (let i = 1; i <= a.length; i++) {
		const next = [i];
		for (let j = 1; j <= b.length; j++)
			next.push(Math.min((row[j] ?? 0) + 1, (next[j - 1] ?? 0) + 1, (row[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1)));
		row = next;
	}
	return row[b.length] ?? 0;
}

/**
 * Near: one starts with the other (`botsun-owner/reload`) and the shorter has at least three letters,
 * or about a third of the letters differ (one, for a name under six). Case is ignored.
 */
export function closestName(typed: string, names: Iterable<string>): string | undefined {
	const want = typed.toLowerCase();
	let best: { name: string; distance: number } | undefined;
	for (const name of names) {
		const have = name.toLowerCase();
		const distance = editDistance(want, have);
		const prefix = Math.min(want.length, have.length) >= 3 && (want.startsWith(have) || have.startsWith(want));
		const near = prefix || distance <= Math.max(1, Math.floor(want.length / 3));
		if (near && (!best || distance < best.distance)) best = { name, distance };
	}
	return best?.name;
}
