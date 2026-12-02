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

export function oneLine(value: unknown, max: number): string {
	const text = String(value ?? "")
		.replace(/\s+/g, " ")
		.trim();
	return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text;
}
