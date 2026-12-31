/**
 * Lean tools: shared helpers to defer rare tools behind tool_search, keep
 * safety rules in the description, and deliver how-to rules with the first
 * successful answer (again after a summary or a branch jump).
 *
 * Based on Wrangle's extensions/lib/lean.ts.
 */
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import { activateToolSearch } from "./tool-search.ts";

export const TOOL_SEARCH_LINE =
	"Use tool_search for other tools: meeting, watch list, memory edits, context usage, todo, subagents, timers, sessions, provider usage.";

type TextPart = { type: "text"; text: string };
type ContentPart = TextPart | { type: "image"; data: string; mimeType: string };
type ToolResult = { content?: ContentPart[]; isError?: boolean; [key: string]: unknown };

// Pi may load this file once for each extension, so shared rules stand once per session.
const shared = globalThis as unknown as { piLeanSharedRulesGiven?: boolean };

function globMatch(pattern: string, name: string): boolean {
	if (!pattern.includes("*")) return pattern === name;
	const re = new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
	return re.test(name);
}

/** Whether the CLI's --tools/-t allowlist names this tool (e.g. agents/*.md tool lists). */
export function requestedByCli(name: string, argv: string[] = process.argv.slice(2)): boolean {
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]!;
		let value: string | undefined;
		if (arg === "--tools" || arg === "-t") value = argv[++i];
		else if (arg.startsWith("--tools=")) value = arg.slice("--tools=".length);
		else if (arg.startsWith("-t=")) value = arg.slice("-t=".length);
		if (value === undefined) continue;
		for (const raw of value.split(",")) {
			const entry = raw.trim();
			if (!entry || entry.startsWith("-")) continue;
			const pattern = entry.startsWith("+") ? entry.slice(1) : entry;
			if (globMatch(pattern, name)) return true;
		}
	}
	return false;
}

/** Add a tool to the active set now (no-op without pi's active-tool API). */
export function ensureActive(pi: ExtensionAPI, ...names: string[]): void {
	if (typeof pi.getActiveTools !== "function" || typeof pi.setActiveTools !== "function") return;
	const active = pi.getActiveTools();
	const missing = names.filter((name) => !active.includes(name));
	if (missing.length > 0) pi.setActiveTools([...active, ...missing]);
}

function appendRules(result: ToolResult, text: string): ToolResult {
	const content = Array.isArray(result.content) ? [...result.content] : [];
	const at = content.findIndex((part) => part.type === "text");
	if (at >= 0) {
		const part = content[at] as TextPart;
		content[at] = { ...part, text: `${part.text}\n\n${text}` };
	} else {
		content.push({ type: "text", text });
	}
	return { ...result, content };
}

export function leanTools(pi: ExtensionAPI) {
	// Deferred tools need tool_search active; this is a no-op in child subagents.
	activateToolSearch(pi);
	const states = new Map<string, { given: boolean }>();
	const forget = () => {
		for (const state of states.values()) state.given = false;
		shared.piLeanSharedRulesGiven = false;
	};
	if (typeof pi.on === "function") {
		pi.on("session_start", forget);
		// A summary keeps none of an old answer, and another branch may never have had it.
		pi.on("session_compact", forget);
		pi.on("session_tree", forget);
		pi.on("before_agent_start", (event) => {
			const options = event?.systemPromptOptions;
			if (!options || !Array.isArray(options.promptGuidelines)) return;
			const active = typeof pi.getActiveTools === "function" ? pi.getActiveTools() : [];
			if (!active.includes("tool_search")) return;
			if (!options.promptGuidelines.includes(TOOL_SEARCH_LINE)) options.promptGuidelines.push(TOOL_SEARCH_LINE);
		});
	}
	return {
		/** `deferred` unless the tool was named in --tools/-t (agents/*.md tool lists). */
		exposure(name: string, deferred = true): "deferred" | "direct" {
			return deferred && !requestedByCli(name) ? "deferred" : "direct";
		},
		/** Wrap a tool so its how-to rules ride the first successful answer, once per session/tool. */
		register<TParams extends TSchema, TDetails = unknown>(
			tool: ToolDefinition<TParams, TDetails>,
			rules: string[] | (() => string[]) = [],
			options: { shared?: boolean } = {},
		): ToolDefinition<TParams, TDetails> {
			const state = { given: false };
			states.set(tool.name, state);
			const original = tool.execute;
			if (typeof original !== "function") return tool;
			return {
				...tool,
				async execute(this: unknown, ...args: any[]) {
					const result = (await (original as (...a: any[]) => any).apply(this, args)) as ToolResult | undefined;
					if (!result || result.isError === true || state.given) return result;
					if (options.shared && shared.piLeanSharedRulesGiven) {
						state.given = true;
						return result;
					}
					const list = typeof rules === "function" ? rules() : rules;
					if (list.length === 0) return result;
					state.given = true;
					if (options.shared) shared.piLeanSharedRulesGiven = true;
					return appendRules(result, list.join("\n"));
				},
			} as unknown as ToolDefinition<TParams, TDetails>;
		},
	};
}
