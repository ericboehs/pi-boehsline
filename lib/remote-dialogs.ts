import { offerPrompt, openPrompts, type PromptKind } from "./remote-prompts.ts";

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
	currentTool?(): DialogTool | undefined;
}

type Offered = ReturnType<typeof offerPrompt>;

const PATCHED = Symbol.for("boehsline.remote-dialogs.v1");
const BODY_MAX = 2000;
const SUMMARY_MAX = 400;
const DENY = /^(deny|no|reject|cancel|skip|abort|decline|stop)\b/i;
const ARG_KEYS = ["command", "path", "file_path", "filePath", "url", "query", "pattern", "name"];

type Patch = { original: DialogUI };

type Patched = { [PATCHED]?: Patch };

export function toolSummary(tool: DialogTool): string {
	const input = tool.input ?? {};
	const parts: string[] = [];
	for (const key of ARG_KEYS) {
		const value = input[key];
		if (typeof value === "string" && value.trim()) {
			parts.push(value.replace(/\s+/g, " ").trim().slice(0, SUMMARY_MAX));
			break;
		}
	}
	if (parts.length === 0) {
		let json = "";
		try {
			json = JSON.stringify(input);
		} catch {}
		if (json && json !== "{}") parts.push(json.slice(0, SUMMARY_MAX));
	}
	return [tool.name, ...parts].filter(Boolean).join(" ").slice(0, BODY_MAX);
}

export function denyOption(labels: string[]): number | undefined {
	const at = labels.findIndex((label) => DENY.test(label.trim()));
	return at < 0 ? undefined : at;
}

export function installRemoteDialogs(ui: DialogUI, opts: RemoteDialogOptions): () => void {
	const target = ui as DialogUI & Patched;
	const original: DialogUI = target[PATCHED]?.original ?? { select: ui.select, confirm: ui.confirm, input: ui.input };
	const select = (title: string, options: string[], dialog?: { signal?: AbortSignal }) =>
		original.select.call(target, title, options, dialog);
	const confirm = (title: string, message: string, dialog?: { signal?: AbortSignal }) =>
		original.confirm.call(target, title, message, dialog);
	const input = (title: string, placeholder?: string, dialog?: { signal?: AbortSignal }) =>
		original.input.call(target, title, placeholder, dialog);

	const offer = (kind: PromptKind, question: string, labels: string[], tool?: DialogTool): Offered | undefined => {
		if (openPrompts().length > 0) return undefined;
		return offerPrompt([{ question, options: labels.map((label) => ({ label })) }], {
			kind,
			...(tool ? { body: toolSummary(tool) } : {}),
			...(kind === "approval" ? { destructive: denyOption(labels) ?? labels.length - 1 } : {}),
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
		const tool = opts.currentTool?.();
		if (!opts.live()) return select(title, options, dialog);
		const remote = offer(tool ? "approval" : "select", title, options, tool);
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
		const tool = opts.currentTool?.();
		if (!opts.live()) return confirm(title, message, dialog);
		const labels = ["Yes", "No"];
		const remote = offer(tool ? "approval" : "confirm", title, labels, tool);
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
		if (!opts.live()) return input(title, placeholder, dialog);
		const remote = offer("input", title, []);
		if (!remote) return input(title, placeholder, dialog);
		return raced(
			remote,
			dialog,
			(signal) => input(title, placeholder, { ...dialog, signal }),
			(_picks, text) => text?.trim().slice(0, BODY_MAX) || undefined,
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
