import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface UsageCacheEntry {
	value?: string;
	resetMs?: number;
	resetDate?: string;
	fetchedAt?: number;
	quota?: { usedPercent?: number; remaining?: number; resetDate?: string; cycleEnd?: number };
	windows?: Array<{ label?: string; percent?: number; resets_at?: string }>;
}

export type UsageCache = Record<string, UsageCacheEntry>;

export function readUsageCacheFile(): UsageCache {
	try {
		const dir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
		const parsed: unknown = JSON.parse(readFileSync(join(dir, "usage-cache.json"), "utf8"));
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as UsageCache) : {};
	} catch {
		return {};
	}
}
