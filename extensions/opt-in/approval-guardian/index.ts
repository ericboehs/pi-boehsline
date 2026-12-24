/**
 * approval-guardian, opt-in.
 *
 * The guardian (packages/approval-guardian, a git subtree kept verbatim) is a
 * fail-closed gate: risky tool calls wait for a reviewer model or for you. It
 * shouldn't switch on for someone who just installed Boehsline and hasn't set it
 * up, so this wrapper gates it like the other opt-ins:
 *
 *   /boehsline enable approval-guardian
 *
 * The manifest loads this file instead of the package's own entry.
 *
 * It also answers `approval-guardian:status` ({ reply }) with { bypassed }, for
 * the scheduler, which sends a woken chat's timer only while the guardian is on.
 * Read-only: asking changes nothing.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { optIn } from "../../../lib/opt-in.ts";

// A dynamic import keeps the root typecheck out of the subtree (it has its own
// tsconfig and looser index checks) and skips loading it at all when it's off.
const GUARDIAN = new URL("../../../packages/approval-guardian/extensions/index.ts", import.meta.url).href;
/** Set by the package whenever its bypass is on, before it says so. */
const BYPASS_SLOT = Symbol.for("pi-approval-guardian.temporary-bypass");

export default optIn(
	"approval-guardian",
	"Fail-closed approval gate: a reviewer model checks risky tool calls",
	async (pi: ExtensionAPI) => {
		// Followed from before the package loads, so no change is missed.
		let bypassed = false;
		pi.events?.on?.("approval-guardian:temporary-bypass-state", (data) => {
			const active = (data as { active?: unknown } | undefined)?.active;
			if (typeof active === "boolean") bypassed = active;
		});
		const { default: approvalGuardian } = (await import(GUARDIAN)) as { default: (pi: ExtensionAPI) => unknown };
		await approvalGuardian(pi);
		// Registered after the package's own handler, which is where a resumed chat's bypass comes back.
		let started = false;
		pi.on("session_start", () => {
			started = true;
		});
		pi.events?.on?.("approval-guardian:status", (data) => {
			const reply = (data as { reply?: unknown } | undefined)?.reply;
			if (!started || typeof reply !== "function") return;
			reply({ bypassed: bypassed || Reflect.get(globalThis, BYPASS_SLOT) !== undefined });
		});
	},
);
