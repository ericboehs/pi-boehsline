export interface CallSink {
	session(): string;
	entries(): readonly { type: string; customType?: string; data?: unknown }[];
	append(type: string, data: unknown): void;
}

export function acceptCall(msg: Record<string, unknown>, sink: CallSink) {
	const { v, type, session_id, id, at, secs, note } = msg;
	if (Object.keys(msg).length !== 7 || v !== 1 || type !== "call") return;
	if (typeof session_id !== "string" || !session_id || session_id.length > 256 || session_id !== sink.session()) return;
	if (typeof id !== "string" || !/^[0-9a-f]{32}$/.test(id)) return;
	if (typeof at !== "number" || !Number.isSafeInteger(at) || at < 1 || at > 8.64e15) return;
	if (typeof secs !== "number" || !Number.isInteger(secs) || secs < 0 || secs > 604800) return;
	if (note !== "none" && note !== "waiting") return;
	const entries = sink.entries();
	let repeat = false;
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry?.type !== "custom" || entry.customType !== "botsun-call") continue;
		const data = entry.data as Record<string, unknown> | undefined;
		if (data?.id !== id) continue;
		repeat = data.at === at && data.secs === secs && data.note === note && Object.keys(data).length === 4;
		break;
	}
	if (!repeat) sink.append("botsun-call", { id, at, secs, note });
	return { v: 1, type: "call_ack", id, kind: "call", ok: true };
}
