import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { SavedResets } from "./saved-resets.ts";
import type { ScheduledReset } from "./scheduled-reset.ts";

export interface UsageCacheEntry {
	value?: string;
	resetMs?: number;
	resetDate?: string;
	fetchedAt?: number;
	quota?: { usedPercent?: number; remaining?: number; resetDate?: string; cycleEnd?: number };
	windows?: Array<{ label?: string; percent?: number; resets_at?: string }>;
	/** Codex: an announced extra reset, for display only. Never wait for it or act on it. */
	scheduledReset?: ScheduledReset;
	/** Codex: resets saved on the account, for display only. */
	savedResets?: SavedResets;
}

export type UsageCache = Record<string, UsageCacheEntry>;

export function usageDirectory(env: NodeJS.ProcessEnv = process.env): string {
	const dir = env.PI_AGENT_DIR || env.PI_CODING_AGENT_DIR || "~/.pi/agent";
	return dir.replace(/^~(?=\/|$)/, () => homedir());
}

export function readUsageCacheFile(): UsageCache {
	try {
		const dir = usageDirectory();
		const parsed: unknown = JSON.parse(readFileSync(join(dir, "usage-cache.json"), "utf8"));
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as UsageCache) : {};
	} catch {
		return {};
	}
}
