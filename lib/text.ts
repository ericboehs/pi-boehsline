/**
 * Text helpers shared by extensions that each kept a copy.
 *
 * textOf: the text of a message's or tool result's content: a string as is, else the
 * `type: "text"` parts joined by `sep` (thinking, images and tool calls are skipped).
 * Callers that want it trimmed trim it.
 *
 * oneLine: any value as one line (whitespace runs, newlines included, become one space),
 * cut to `max` characters with "…" counted in.
 */

export function textOf(content: unknown, sep = "\n"): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part): part is { type: "text"; text: string } => part?.type === "text" && typeof part.text === "string")
		.map((part) => part.text)
		.join(sep);
}

const INVISIBLE = "[\\u061C\\u200B-\\u200F\\u202A-\\u202E\\u2060-\\u2064\\u2066-\\u2069\\uFEFF]";
const CONTROLS = "[\\u0000-\\u0009\\u000B-\\u001F\\u007F-\\u009F\\u2028\\u2029]";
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

export function oneLine(value: unknown, max: number): string {
	const text = String(value ?? "")
		.replace(/\s+/g, " ")
		.trim();
	return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text;
}
