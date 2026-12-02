/**
 * pi's agent directory: $PI_CODING_AGENT_DIR (a leading `~` expanded), else ~/.pi/agent.
 *
 * Resolved per call, not at module load, so a HOME or env change (tests set
 * PI_CODING_AGENT_DIR per case) is picked up. An empty variable counts as unset.
 * Shared by the extensions that keep files there (footer, turn-timer, quiet, bg, aa-info,
 * auto-bundle, web) instead of each keeping its own copy.
 */

import { homedir } from "node:os";
import { join } from "node:path";

export function agentDir(): string {
	const env = process.env.PI_CODING_AGENT_DIR;
	if (env) return env === "~" || env.startsWith("~/") ? join(homedir(), env.slice(1)) : env;
	return join(homedir(), ".pi", "agent");
}
