/**
 * Codex resets saved on the account, to be used by hand in Codex itself. Count and soonest expiry
 * only, read only: nothing here or anywhere in pi uses one.
 */
export interface SavedResets {
	count: number;
	/** When the first of them expires (ms epoch); absent when unknown or never. */
	expiresAt?: number;
}

/** "1 saved reset, expires Jan 14"; undefined when there is none, or the field isn't ours. */
export function savedResetsNote(saved: SavedResets | undefined, nowMs = Date.now()): string | undefined {
	if (!saved || !Number.isSafeInteger(saved.count)) return undefined;
	const { expiresAt } = saved;
	const dated = typeof expiresAt === "number" && Number.isFinite(new Date(expiresAt).getTime());
	// One that ran out since the last fetch is gone; the next fetch brings the others' dates.
	const expired = dated && expiresAt <= nowMs;
	const count = saved.count - (expired ? 1 : 0);
	if (count < 1) return undefined;
	const text = `${count} saved reset${count === 1 ? "" : "s"}`;
	if (!dated || expired) return text;
	const date = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(new Date(expiresAt));
	return `${text}, ${count === 1 ? "expires" : "first expires"} ${date}`;
}
