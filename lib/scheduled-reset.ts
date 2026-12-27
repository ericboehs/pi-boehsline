/**
 * An announced extra Codex reset, as provider-usage leaves it in the shared cache: its own
 * optional `scheduledReset` field beside the true weekly reset (`resetMs`, `windows`), which it
 * never replaces. Only what shows a pace reads it. Whatever waits for a reset or acts on one
 * (failover, codex-fast) must keep to the true ones: an announcement is only somebody's word.
 */

export interface ScheduledReset {
	/** When the extra reset is announced for (ms epoch). */
	at: number;
	/** The announcement is too old to count after this (ms epoch). */
	until: number;
}

/** The parts of a codex-window cache entry (or display) an announcement is judged by. */
export interface ScheduledResetSource {
	windows?: ReadonlyArray<{ label?: string; resets_at?: string }>;
	scheduledReset?: ScheduledReset;
}

export interface ActiveReset {
	at: number;
	/** The true weekly reset, and the week's start. */
	weeklyAt: number;
	startAt: number;
}

/** Marks a time as an announced extra reset, not the window's own. */
export const SCHEDULED_MARK = "*";
const WEEK_MS = 7 * 86_400_000;
/** A week that started this shortly before the announced time is that reset, come early. */
const EARLY_RESET_MS = 12 * 3_600_000;

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/**
 * The announced reset, while it still counts: in the future, heard recently, and before the real
 * weekly one. Asked at every paint, so a reset that didn't come ends by itself.
 */
export function activeReset(source: ScheduledResetSource | undefined, nowMs = Date.now()): ActiveReset | undefined {
	const reset = source?.scheduledReset;
	if (!reset || !finite(reset.at) || !finite(reset.until) || reset.at <= nowMs || reset.until <= nowMs) return undefined;
	if (!Array.isArray(source?.windows)) return undefined;
	const weeklyAt = Date.parse(source.windows.find((window) => window?.label === "week")?.resets_at ?? "");
	const startAt = weeklyAt - WEEK_MS;
	if (!(reset.at < weeklyAt) || !(reset.at - startAt > EARLY_RESET_MS)) return undefined;
	return { at: reset.at, weeklyAt, startAt };
}

/** How long an announced reset that hasn't come stays in the cache, for Botsun to say it is late. */
export const LATE_RESET_MS = 6 * 3_600_000;

/** An announced reset whose time passed while the week it should have ended goes on. It paces nothing. */
export function lateReset(source: ScheduledResetSource | undefined, nowMs = Date.now()): boolean {
	const at = source?.scheduledReset?.at;
	return finite(at) && at <= nowMs && nowMs < at + LATE_RESET_MS && activeReset(source, at - 1) !== undefined;
}

/** How much of the time from the week's start to the announced reset is gone, 0 to 100. */
export function scheduledElapsedPercent(reset: ActiveReset, nowMs = Date.now()): number {
	return Math.max(0, Math.min(100, ((nowMs - reset.startAt) / (reset.at - reset.startAt)) * 100));
}

/** The details' line: both times, so nobody plans on the announced one alone. */
export function scheduledResetNote(source: ScheduledResetSource | undefined, nowMs = Date.now()): string | undefined {
	const reset = activeReset(source, nowMs);
	return reset && `extra reset announced for ${formatResetClock(reset.at, nowMs)}, then weekly ${formatResetClock(reset.weeklyAt, nowMs)}`;
}

/** Compact local reset time: 3:45p, Sat 3:45p, Apr 1 3:45p. */
export function formatResetClock(resetMs: number, nowMs = Date.now()): string {
	const reset = new Date(resetMs);
	const now = new Date(nowMs);
	const hours24 = reset.getHours();
	const minutes = String(reset.getMinutes()).padStart(2, "0");
	const time = `${hours24 % 12 || 12}:${minutes}${hours24 >= 12 ? "p" : "a"}`;

	if (
		reset.getFullYear() === now.getFullYear() &&
		reset.getMonth() === now.getMonth() &&
		reset.getDate() === now.getDate()
	) {
		return time;
	}

	const startOfReset = new Date(reset.getFullYear(), reset.getMonth(), reset.getDate()).getTime();
	const startOfNow = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
	const daysAway = Math.round((startOfReset - startOfNow) / 86_400_000);
	if (daysAway > 0 && daysAway < 7) {
		const weekday = new Intl.DateTimeFormat(undefined, { weekday: "short" }).format(reset);
		return `${weekday} ${time}`;
	}

	const date = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(reset);
	return `${date} ${time}`;
}

// The footer paints codex-window from its status text, which carries no reset. provider-usage
// leaves the painted entry's dates here (on globalThis: the two don't share modules).
const KEY = "__piCodexScheduledReset";

export function publishScheduledReset(source: ScheduledResetSource | undefined): void {
	(globalThis as Record<string, unknown>)[KEY] = source?.scheduledReset
		? { windows: source.windows, scheduledReset: source.scheduledReset }
		: undefined;
}

export function publishedScheduledReset(nowMs = Date.now()): ActiveReset | undefined {
	return activeReset((globalThis as Record<string, unknown>)[KEY] as ScheduledResetSource | undefined, nowMs);
}
