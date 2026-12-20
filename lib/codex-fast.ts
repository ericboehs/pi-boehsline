import { readUsageCacheFile } from "./usage-cache.ts";

const MAX_WEEK = 50;
const MAX_AGE_MS = 6 * 60 * 60 * 1000;

export function checkCodexFast(): { fast: boolean; note?: string } {
	const entry = readUsageCacheFile()["codex-window"];
	const fetched = entry?.fetchedAt;
	const week = Array.isArray(entry?.windows) ? entry.windows.find((w) => w?.label === "week")?.percent : undefined;
	if (typeof fetched !== "number" || Date.now() - fetched > MAX_AGE_MS ||
		typeof week !== "number" || week < 0 || week > 100) {
		return { fast: true, note: "Fast: usage unknown" };
	}
	const override = process.env.PI_CODEX_FAST_MAX_WEEK ?? "";
	const max = /^\d+$/.test(override) && Number(override) <= 100 ? Number(override) : MAX_WEEK;
	return week > max ? { fast: false, note: `Fast skipped: Codex week at ${week}%` } : { fast: true };
}
