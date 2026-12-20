import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { checkCodexFast } from "../../lib/codex-fast.ts";

export default function codexFast(pi: ExtensionAPI) {
	let enabled = process.env.PI_CODEX_FAST === "1";
	delete process.env.PI_CODEX_FAST;
	let checkedAt = 0;
	const status = (ctx: ExtensionContext) => {
		if (enabled) {
			checkedAt = Date.now();
			const { fast, note } = checkCodexFast();
			enabled = fast;
			if (note) ctx.ui.notify(note, "info");
		}
		ctx.ui.setStatus("codex-fast", enabled ? "⚡fast" : undefined);
	};

	pi.on("session_start", (_event, ctx) => status(ctx));
	pi.registerCommand("fast", {
		description: "Toggle OpenAI Codex Fast mode (priority tier, about 2× allowance use)",
		handler: async (_args, ctx) => {
			enabled = !enabled;
			status(ctx);
		},
	});
	pi.on("before_provider_request", ({ payload }, ctx) => {
		if (!enabled || ctx.model?.provider !== "openai-codex") return;
		if (!payload || typeof payload !== "object" || Array.isArray(payload)) return;
		if (Date.now() - checkedAt >= 10 * 60_000) status(ctx);
		if (enabled) return { ...payload, service_tier: "priority" };
	});
}
