import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export const NO_MODEL = "pi has no model to use yet. Run /login in pi on your computer.";

type Runtime = { checkAuth?(provider: string): Promise<unknown> };

export function modelGuard(ctx: ExtensionContext) {
	let verdict: { provider: string; id: string; missing: boolean } | undefined;
	const current = () => {
		const { model, modelRegistry } = ctx;
		if (!model || (model.id === 'unknown' && model.provider === 'unknown')) {
			verdict = undefined;
			return null;
		}
		if (typeof modelRegistry?.hasConfiguredAuth !== 'function' || modelRegistry.hasConfiguredAuth(model)) {
			verdict = undefined;
			return;
		}
		if (verdict?.provider !== model.provider || verdict.id !== model.id) verdict = undefined;
		return model;
	};
	const refresh = async () => {
		verdict = undefined;
		try {
			const model = current();
			if (!model) return;
			const entry = { provider: model.provider, id: model.id, missing: false };
			verdict = entry;
			const { runtime } = ctx.modelRegistry as unknown as { runtime?: Runtime };
			if (!runtime?.checkAuth) return;
			await Promise.resolve();
			if (verdict === entry && await runtime.checkAuth(entry.provider) === undefined) entry.missing = true;
		} catch { return; }
	};
	void refresh();
	return { refresh, missing(command?: () => boolean) {
		try {
			if (!ctx.isIdle() || !('model' in ctx)) return false;
			const model = current();
			if (model && !verdict) void refresh();
			if ((model !== null && !verdict?.missing) || command?.()) return false;
			void refresh();
			return true;
		} catch { return false; }
	} };
}
