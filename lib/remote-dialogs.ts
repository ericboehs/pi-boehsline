import { cleanBody, offerPrompt, openPrompts, type PromptKind } from "./remote-prompts.ts";

export interface DialogUI {
	select(title: string, options: string[], opts?: { signal?: AbortSignal }): Promise<string | undefined>;
	confirm(title: string, message: string, opts?: { signal?: AbortSignal }): Promise<boolean>;
	input(title: string, placeholder?: string, opts?: { signal?: AbortSignal }): Promise<string | undefined>;
}

export interface DialogTool {
	name: string;
	input?: Record<string, unknown>;
}

export interface RemoteDialogOptions {
	live(): boolean;
	tools?(): DialogTool[];
}

type Offered = ReturnType<typeof offerPrompt>;

const PATCHED = Symbol.for("boehsline.remote-dialogs.v1");
const SUMMARY_MAX = 400;
const DENY = /^(deny|no|reject|cancel|abort|decline|refuse)\b/i;
const ARG_KEYS = ["command", "path", "file_path", "filePath", "url", "query", "pattern", "name"];

type Patch = { original: DialogUI };

type Patched = { [PATCHED]?: Patch };

function flat(text: string): string {
	return cleanBody(text).replace(/\s+/g, " ").trim();
}

function cut(text: string, max = SUMMARY_MAX): string {
	const one = flat(text);
	return one.length > max ? `${one.slice(0, max - 1).trimEnd()}…` : one;
}

export function toolSummary(tool: DialogTool): string {
	const input = tool.input ?? {};
	const name = tool.name || "tool";
	for (const key of ARG_KEYS) {
		const value = input[key];
		if (typeof value !== "string" || !value.trim()) continue;
		const rest = Object.fromEntries(Object.entries(input).filter(([other]) => other !== key));
		const json = compact(rest);
		return cut(json && json !== "{}" ? `${name} ${value} ${json}` : `${name} ${value}`);
	}
	const json = compact(input);
	return cut(json && json !== "{}" ? `${name} ${json}` : name);
}

function compact(value: unknown): string {
	try {
		return JSON.stringify(value) ?? "";
	} catch {
		// A BigInt or a circular input: say so, rather than showing only the tool's name.
		return "<unserializable arguments>";
	}
}

export function denyOption(labels: string[]): number | undefined {
	// A label's invisible marks are cleaned off before it is read: "\u200BDeny" shows "Deny"
	// on the card, so it must be styled as the deny too.
	const at = labels.map((label) => cleanBody(label, true)).findIndex((label) => DENY.test(label.trim()));
	return at < 0 ? undefined : at;
}

export function originalDialogs(ui: DialogUI): DialogUI {
	const target = ui as DialogUI & Patched;
	return target[PATCHED]?.original ?? { select: ui.select, confirm: ui.confirm, input: ui.input };
}

export function installRemoteDialogs(ui: DialogUI, opts: RemoteDialogOptions): () => void {
	const target = ui as DialogUI & Patched;
	const original: DialogUI = originalDialogs(ui);
	const select = (title: string, options: string[], dialog?: { signal?: AbortSignal }) =>
		original.select.call(target, title, options, dialog);
	const confirm = (title: string, message: string, dialog?: { signal?: AbortSignal }) =>
		original.confirm.call(target, title, message, dialog);
	const input = (title: string, placeholder?: string, dialog?: { signal?: AbortSignal }) =>
		original.input.call(target, title, placeholder, dialog);

	const offer = (kind: PromptKind, question: string, labels: string[], message?: string): Offered | undefined => {
		if (openPrompts().length > 0) return undefined;
		const calls = opts.tools?.() ?? [];
		const body = cleanBody([...calls.map(toolSummary), message ?? ""].filter(Boolean).join("\n"));
		const deny = calls.length > 0 ? denyOption(labels) : undefined;
		return offerPrompt([{ question, options: labels.map((label) => ({ label })) }], {
			kind: calls.length > 0 ? "approval" : kind,
			...(body ? { body } : {}),
			...(deny !== undefined ? { destructive: deny } : {}),
			sensitive: true,
			cancellable: true,
		});
	};

	const raced = async <T>(
		remote: Offered,
		caller: { signal?: AbortSignal } | undefined,
		local: (signal: AbortSignal) => Promise<T>,
		take: (picks: number[], text?: string) => T,
		cancelled: T,
	): Promise<T> => {
		const ctl = new AbortController();
		const forward = () => ctl.abort();
		if (caller?.signal) {
			if (caller.signal.aborted) forward();
			else caller.signal.addEventListener("abort", forward, { once: true });
		}
		try {
			const winner = await Promise.race([
				local(ctl.signal).then((result) => ({ result })),
				remote.answered.then((answers) => ({ answers })),
				remote.cancelled.then(() => "cancelled" as const),
			]);
			if (winner === "cancelled") {
				ctl.abort();
				return cancelled;
			}
			if ("answers" in winner) {
				ctl.abort();
				const first = winner.answers[0];
				return take(first?.picks ?? [], first?.text);
			}
			return winner.result;
		} finally {
			caller?.signal?.removeEventListener("abort", forward);
			remote.dispose();
		}
	};

	target.select = async (title, options, dialog) => {
		if (!opts.live() || dialog?.signal?.aborted) return select(title, options, dialog);
		const remote = offer("select", title, options);
		if (!remote) return select(title, options, dialog);
		return raced(
			remote,
			dialog,
			(signal) => select(title, options, { ...dialog, signal }),
			(picks) => options[picks[0] ?? -1],
			undefined,
		);
	};

	target.confirm = async (title, message, dialog) => {
		if (!opts.live() || dialog?.signal?.aborted) return confirm(title, message, dialog);
		const labels = ["Yes", "No"];
		const remote = offer("confirm", title, labels, message);
		if (!remote) return confirm(title, message, dialog);
		return raced(
			remote,
			dialog,
			(signal) => confirm(title, message, { ...dialog, signal }),
			(picks) => (picks[0] ?? 1) === 0,
			false,
		);
	};

	target.input = async (title, placeholder, dialog) => {
		if (!opts.live() || dialog?.signal?.aborted) return input(title, placeholder, dialog);
		const remote = offer("input", title, []);
		if (!remote) return input(title, placeholder, dialog);
		return raced(
			remote,
			dialog,
			(signal) => input(title, placeholder, { ...dialog, signal }),
			(_picks, text) => text?.trim() || undefined,
			undefined,
		);
	};

	const restore = () => {
		target.select = original.select;
		target.confirm = original.confirm;
		target.input = original.input;
	};
	target[PATCHED] = { original };
	return restore;
}
