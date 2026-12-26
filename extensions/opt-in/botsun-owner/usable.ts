import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export const NO_MODEL = "pi has no model to use yet. Run /login in pi on your computer.";
export const AUTH_WAIT_MS = 1_500;

type Runtime = { checkAuth?(provider: string): Promise<unknown> };

export function noModel(ctx: ExtensionContext, command?: () => boolean): Promise<boolean> | undefined {
	try {
		if (!ctx.isIdle() || !("model" in ctx)) return;
		const { model, modelRegistry } = ctx;
		if (!model || (model.id === "unknown" && model.provider === "unknown")) return command?.() ? undefined : Promise.resolve(true);
		if (typeof modelRegistry?.hasConfiguredAuth !== "function" || modelRegistry.hasConfiguredAuth(model) || command?.()) return;
		const { runtime } = modelRegistry as unknown as { runtime?: Runtime };
		const missing = runtime?.checkAuth
			? runtime.checkAuth(model.provider).then(value => value === undefined)
			: modelRegistry.getApiKeyAndHeaders(model).then(auth => !auth.ok && auth.error === `No API key found for "${model.provider}"`);
		let timer: ReturnType<typeof setTimeout>;
		const late = new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), AUTH_WAIT_MS); });
		return Promise.race([missing, late]).then(no => no && ctx.isIdle() && ctx.model?.id === model.id &&
			ctx.model.provider === model.provider && !modelRegistry.hasConfiguredAuth(model)).catch(() => false).finally(() => clearTimeout(timer));
	} catch { return; }
}
