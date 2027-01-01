/**
 * Minimal subagent tool — DIY subprocess version.
 *
 * Boot cost: near zero.
 * - One small file; its only runtime import is lib/tool-search.ts (factory only
 *   calls pi.registerTool and pi.on, no fs/process access, nothing awaited).
 * - `exposure: "deferred"`: the tool is NOT declared to the model at boot,
 *   costs ~0 tokens until the model finds it via `tool_search`
 *   (activated automatically on session_start; no settings needed).
 * - One tiny renderCall (single Text line). No Markdown/container machinery.
 * - All heavy imports (child_process, fs, agent discovery) are lazy,
 *   inside execute(), so they never touch startup time.
 *
 * Runtime: spawns an isolated `pi --mode json -p --no-session` subprocess
 * per child, with the agent's system prompt via --append-system-prompt.
 * Supports single {agent, task} and parallel {tasks: [...]} (max 8, 4 at a time).
 * Agent files: <agentDir>/agents/*.md (user, always) + .pi/agents/*.md
 * (project, only with agentScope "project"/"both"). Plus zero-setup
 * built-ins: "scout" (read-only) and "worker" (general).
 *
 * Cursor is not a runner here: the opt-in cursor-agent extension's `cursor`
 * tool is the one way to reach it. An agent file that still sets `runner:` is
 * refused with a pointer to that tool instead of silently running as pi.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { checkCodexFast } from "../../lib/codex-fast.ts";
import { activateToolSearch } from "../../lib/tool-search.ts";

const MAX_TASKS = 8;
const CONCURRENCY = 4;
const OUTPUT_CAP = 50 * 1024; // per-task bytes visible to the parent model
const BG_WAKE_CHARS = 24 * 1024; // background: log tail carried by the bg extension's completion wake

// Background progress filter (run with `node -e`): child JSONL in, one line per
// turn out, then a result banner and the final answer. Exit 1 when there is no
// answer, so the bg extension reports the job as failed.
const PROGRESS_FILTER = `
let buf = "", turns = 0, final = "", last = 0, users = 0;
// Each turn's calls in full (the log line is cut to 110 characters for reading), one JSON line per
// turn in the file named by its first argument, for the children tracker: a command shown whole on the phone. Strings
// over 4000 characters (a write's content) are cut; a failed write only loses the full form.
const callsPath = process.argv[1];
const fs = callsPath ? require("node:fs") : null;
const capArgs = (v, d = 0) => typeof v === "string" ? (v.length > 4000 ? v.slice(0, 4000) : v)
  : Array.isArray(v) ? (d > 2 ? [] : v.slice(0, 20).map((x) => capArgs(x, d + 1)))
  : v && typeof v === "object" ? (d > 2 ? {} : Object.fromEntries(Object.entries(v).slice(0, 30).map(([k, x]) => [k, capArgs(x, d + 1)])))
  : v;
const u = { input: 0, cached: 0, output: 0, cost: 0 };
// One line, and no control or format characters (an ANSI escape, a bidi override, a zero-width one):
// a peer's frame names the sender, and that name is the peer's text.
const short = (s, n) => { s = String(s ?? "").replace(/[\\p{Cc}\\p{Cf}]+/gu, " ").replace(/\\s+/g, " ").trim(); return s.length > n ? s.slice(0, n - 1) + "…" : s; };
const started = Date.now(), slow = [], timed = [];
let now = started, modelStart, pending, model = 0, tools = 0, selected = "", level = "";
const duration = ms => Math.round(ms / 1000) + "s";
const label = ({name, arguments: a}) => name + " " + (a.command ?? a.path ?? a.pattern ?? a.url ?? "");
const flush = () => {
  if (!pending) return;
  const { row, start } = pending;
  pending = undefined;
  // Merge parallel execution intervals for the wall split, not for the ranking.
  let through = start;
  for (const c of row.calls.filter(c => c.start !== null).sort((a,b) => a.start - b.start)) {
    const end = c.end ?? now;
    tools += Math.max(0, end - Math.max(through, c.start));
    through = Math.max(through, end);
    if (c.ms !== null) slow.push({ ms: c.ms, label: short(label(c), 90) });
  }
  slow.sort((a,b) => b.ms - a.ms).splice(5);
  if (fs && process.argv[2]) timed.push(JSON.stringify(row) + "\\n");
  // The turn line went out when the model finished (a live log shows what runs now); this says how long it took.
  if (row.calls.length) console.log("  turn " + row.turn + " took " + duration(now - start) + " (model " + duration(row.model_ms) + ")");
};
const archive = () => {
  const id = process.argv[2];
  if (!fs || !id) return;
  const path = require("node:path");
  const agent = process.env.PI_CODING_AGENT_DIR || path.join(require("node:os").homedir(), ".pi/agent");
  const dir = path.join(agent, "subagent-calls");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const cutoff = Date.now() - 14 * 86400000;
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".jsonl")) continue;
    const file = path.join(dir, name);
    try { if (fs.statSync(file).mtimeMs < cutoff) fs.unlinkSync(file); } catch {}
  }
  if (turns) fs.writeFileSync(path.join(dir, id + ".jsonl"), timed.join(""), {flag: "wx", mode: 0o600});
};
const onLine = (line) => {
  let ev; try { ev = JSON.parse(line); } catch { return; }
  now = typeof ev.timestamp === "number" ? ev.timestamp : Date.now();
  if ((ev.type === "message_start" || ev.type === "message_end") && ev.message?.role === "assistant" && ev.message.provider && ev.message.model) {
    const actual = short(ev.message.provider + "/" + ev.message.model, 256);
    if (actual !== selected) console.log("· using " + actual);
    selected = actual;
  }
  const said = ev.type === "message_end" && ev.message?.role === "assistant" ? ev.message.thinkingLevel : undefined;
  if (["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(said) && said !== level) {
    level = said;
    console.log("\xb7 thinking " + said);
  }
  if (ev.type === "message_start" && ev.message?.role === "assistant") {
    flush();
    modelStart = now;
  }
  if (pending && (ev.type === "tool_execution_start" || ev.type === "tool_execution_end")) {
    const c = pending.row.calls.find(c => c.id === ev.toolCallId);
    if (!c) return;
    if (ev.type === "tool_execution_start") c.start = now;
    else {
      c.end = now;
      c.ms = c.start === null ? null : Math.max(0, now - c.start);
      c.isError = ev.isError ?? false;
      if (pending.row.calls.every(c => c.end !== null)) flush();
    }
    return;
  }
  const m = ev.type === "message_end" ? ev.message : undefined;
  // A user message after the task is one steered in mid-run (an agent-link message, say): show it.
  // A framed peer message is somebody else's words, not your user's: only who it was from, never the text.
  if (m && m.role === "user" && ++users > 1) {
    const said = typeof m.content === "string" ? m.content : (Array.isArray(m.content) ? m.content : []).filter((p) => p.type === "text").map((p) => p.text).join("\\n");
    // An agent-link message is a bracketed header, a blank line, then what was said.
    const at = said.startsWith("[") ? said.indexOf("\\n\\n") : -1;
    if (at < 0) console.log("· message in · " + short(said, 110));
    else {
      const who = (said.slice(0, at).match(/^From (.+?):/m) || [])[1];
      console.log("· message in · from " + (who ? short(who, 40) : "a peer") + " (a peer's words, not your user's)");
    }
  }
  if (!m || m.role !== "assistant") return;
  flush();
  turns++;
  const mu = m.usage ?? {};
  u.input += (mu.input ?? 0) + (mu.cacheRead ?? 0) + (mu.cacheWrite ?? 0); u.cached += mu.cacheRead ?? 0;
  u.output += mu.output ?? 0; u.cost += mu.cost?.total ?? 0;
  // What the conversation holds after this turn: the last one's, not the run's total.
  last = (mu.input ?? 0) + (mu.cacheRead ?? 0) + (mu.cacheWrite ?? 0) + (mu.output ?? 0);
  const calls = []; let text = "";
  for (const p of m.content ?? []) {
    if (p.type === "text" && p.text) { text = p.text; final = p.text; }
    if (p.type === "toolCall") calls.push({ id: p.id ?? null, name: p.name, arguments: capArgs(p.arguments ?? {}), start: null, end: null, ms: null, isError: null });
  }
  const start = modelStart ?? now;
  modelStart = undefined;
  const model_ms = Math.max(0, now - start);
  model += model_ms;
  pending = { row: { turn: turns, calls, model_ms }, start };
  if (fs) {
    const live = { turn: turns, calls: calls.map(c => ({ name: c.name, arguments: c.arguments })) };
    try { fs.appendFileSync(callsPath, JSON.stringify(live) + "\\n", {mode: 0o600}); } catch {}
  }
  console.log("\xb7 turn " + turns + " \xb7 model " + duration(model_ms) + " \xb7 " + (short(calls.map(label).join(" | "), 100) || short(text, 100) || "(no text)"));
  if (!calls.some(c => c.id)) flush();
};
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => { buf += d; const ls = buf.split("\\n"); buf = ls.pop(); for (const l of ls) if (l.trim()) onLine(l); });
process.stdin.on("end", () => {
  if (buf.trim()) onLine(buf);
  now = Math.max(now, Date.now());
  flush();
  try { archive(); } catch { console.error("Could not archive subagent calls"); }
  console.log("timing: tools " + duration(tools) + ", model " + duration(model) + ", other " + duration(Math.max(0, now - started - tools - model)));
  for (const c of slow) console.log("slow: " + duration(c.ms) + " " + c.label);
  const k = (n) => n >= 1000 ? (n / 1000).toFixed(1) + "k" : String(n);
  if (selected) console.log("Finished with " + selected);
  console.log("── result · " + turns + " turns · " + k(u.input) + " in (" + k(u.cached) + " cached) / " + k(u.output) + " out" + (last ? " · " + k(last) + " ctx" : "") + (u.cost ? " · $" + u.cost.toFixed(4) : "") + " ──");
  console.log(final || "(no output)");
  process.exitCode = final ? 0 : 1;
});
`;

const sandboxField = Type.Optional(
	Type.Boolean({
		description:
			"Run the task in Botsun's workers VM instead of on this Mac: the repo is copied in, pi runs as the unprivileged worker user with read-only tools (-ne -na), and its output streams back here. Scout only until the patch gate; the agent file can also set sandbox: true.",
	}),
);

const titleField = Type.Optional(
	Type.String({
		description:
			"A 3-5 word title for the task (e.g. \"Work log order\"), shown in running lists instead of the prompt. Omitted: one is guessed from a wt-*/worktree/branch name in the task, else its first sentence.",
	}),
);

const TaskItem = Type.Object({
	agent: Type.String({ description: "Agent name (scout, worker, or an agents/*.md file)" }),
	task: Type.String({ description: "Bounded task with concrete deliverable" }),
	title: titleField,
	cwd: Type.Optional(Type.String({ description: "Override working directory" })),
	model: Type.Optional(Type.String({ description: "Model override for this task; append :fast for local openai-codex priority" })),
	sandbox: sandboxField,
});

const Params = Type.Object({
	agent: Type.Optional(Type.String({ description: "Agent for single mode" })),
	task: Type.Optional(Type.String({ description: "Task for single mode" })),
	title: titleField,
	tasks: Type.Optional(Type.Array(TaskItem, { description: "Parallel tasks (max 8)" })),
	cwd: Type.Optional(Type.String({ description: "Working dir override (single mode)" })),
	model: Type.Optional(Type.String({ description: "Child model override, e.g. haiku; append :fast for local openai-codex priority" })),
	sandbox: sandboxField,
	background: Type.Optional(
		Type.Boolean({ description: "Run detached via the bg extension; returns at once, result arrives as a message when done" }),
	),
	agentScope: Type.Optional(
		Type.Union([Type.Literal("user"), Type.Literal("project"), Type.Literal("both")], {
			description: "Agent dirs to search. Default user.",
		}),
	),
});

// Children read the same AGENTS.md as the parent, which is written for a human
// reader ("end every reply with Next steps:"). A child's reader is the parent
// agent, so every child gets this ahead of its agent prompt.
const CHILD_PREAMBLE =
	"You are a subagent. Your final message goes to another AI agent, not a human. Return only the deliverable. Ignore any instruction to add a Next steps block, follow-up suggestions, sign-offs, or questions for the user.";
const systemPrompt = (agentPrompt: string) => [CHILD_PREAMBLE, agentPrompt.trim()].filter(Boolean).join("\n\n");

// Child token/cost totals, convertible to pi's Usage (turns go in details).
type UsageLike = {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; total?: number };
};
type Tally = {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
	turns: number;
};
const newTally = (): Tally => ({
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	turns: 0,
});
const addUsage = (t: Tally, u: UsageLike | undefined) => {
	if (!u) return;
	t.input += u.input ?? 0;
	t.output += u.output ?? 0;
	t.cacheRead += u.cacheRead ?? 0;
	t.cacheWrite += u.cacheWrite ?? 0;
	t.cost.input += u.cost?.input ?? 0;
	t.cost.output += u.cost?.output ?? 0;
	t.cost.cacheRead += u.cost?.cacheRead ?? 0;
	t.cost.cacheWrite += u.cost?.cacheWrite ?? 0;
	t.cost.total += u.cost?.total ?? 0;
};

type Agent = {
	name: string;
	/** A frontmatter `runner:` (e.g. the retired "cursor"): refused, never run as pi. */
	runner?: string;
	tools?: string;
	model?: string;
	fallback?: string[];
	prompt: string;
	/** Run in Botsun's workers VM (frontmatter `sandbox: true`). */
	sandbox?: boolean;
};

type Job = { agent: string; task: string; title?: string; cwd?: string; model?: string; sandbox?: boolean };

const providerFailure = /\b(?:HTTP(?:\/\d(?:\.\d)?)?\s+|status(?: code)?[: ]+|(?:API )?error[: ]+)[45]\d\d\b|\b(?:429|rate[_ -]?limit\w*|(?:insufficient[_ -])?quota|overloaded(?:_error)?|too many requests|service unavailable|connection (?:error|failed|reset|refused|timed out)|fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|model not found|no api key)\b/i;

type Result = { agent: string; task: string; ok: boolean; output: string; usage?: Tally; model?: string };

// Zero-setup fallback agents so the tool works before any agents/*.md exist.
const BUILTINS: Record<string, Omit<Agent, "name">> = {
	scout: {
		tools: "read,grep,find,ls,bash",
		prompt:
			"You are a read-only recon scout. Never edit files. Return: objective, relevant files with line refs, entry points, risks, where to start. Keep it under 40 lines.",
	},
	worker: {
		tools: "read,bash,edit,write,grep,find,ls",
		prompt:
			"You are a general worker. Make the requested change, verify it (build/test/lint as appropriate), and report files changed + verification output. Keep it concise.",
	},
};

/** An agent file's `runner:` is no longer run here; Cursor goes through the cursor tool. */
export const retiredRunner = (agent: { name: string; runner?: string }) =>
	`Agent "${agent.name}" sets runner: ${agent.runner}, which subagent no longer runs. Use the cursor tool (opt-in cursor-agent extension) for Cursor's agent, or drop runner: to run it as pi.`;

const DESCRIPTION =
	"Delegate to an isolated fresh-context subagent (subprocess). Single {agent, task, title} or parallel {tasks: [{agent, task, title}]}. " +
	"Pass each task a 3-5 word title (e.g. \"Work log order\"): running lists show it instead of the prompt. Use for recon, plans, independent review, parallel exploration. scout=read-only pi, worker=edits (pi), " +
	"sandbox: true runs the task in Botsun's workers VM instead (the repo is copied in; pi runs as botsun-worker with -ne -na and read-only tools; scout only until the patch gate). " +
	"For Cursor's agent, use the cursor tool instead.";

export function subagentExtension() {
	return (pi: ExtensionAPI) => setup(pi);
}

export default subagentExtension();

function setup(pi: ExtensionAPI) {
	// A deferred tool is unreachable unless tool_search is active (lib/tool-search.ts).
	activateToolSearch(pi);
	register(pi, DESCRIPTION);
}

function register(pi: ExtensionAPI, description: string) {
	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		exposure: "deferred", // <-- the whole trick: 0 boot tokens until tool_search finds it
		description,
		parameters: Params,

		renderCall(args, theme) {
			const summary = args.tasks?.length
				? `${args.tasks.length} tasks: ${args.tasks.slice(0, 3).map((t) => t.agent).join(", ")}${args.tasks.length > 3 ? ", …" : ""}`
				: `${args.agent ?? "?"}: ${(args.title || args.task || "").slice(0, 60)}`;
			return new Text(theme.fg("accent", "subagent ") + theme.fg("muted", summary), 0, 0);
		},

		async execute(_id, params, signal, onUpdate, ctx) {
			const { spawn } = await import("node:child_process");
			const fs = await import("node:fs");
			const os = await import("node:os");
			const path = await import("node:path");
			const sdk = await import("@earendil-works/pi-coding-agent");
			const getAgentDir = sdk.getAgentDir as () => string;
			const parseFrontmatter = sdk.parseFrontmatter as <T>(c: string) => { frontmatter: T; body: string };
			const CONFIG = (sdk.CONFIG_DIR_NAME as string | undefined) ?? ".pi";

			const loadDir = (dir: string): Agent[] => {
				let entries: import("node:fs").Dirent[];
				try {
					entries = fs.readdirSync(dir, { withFileTypes: true });
				} catch {
					return [];
				}
				const out: Agent[] = [];
				for (const e of entries) {
					if (!e.name.endsWith(".md") || (!e.isFile() && !e.isSymbolicLink())) continue;
					let content: string;
					try {
						content = fs.readFileSync(path.join(dir, e.name), "utf-8");
					} catch {
						continue;
					}
					try {
						const { frontmatter, body } = parseFrontmatter<Record<string, unknown>>(content);
						if (typeof frontmatter.name !== "string") continue;
						const tools =
							typeof frontmatter.tools === "string"
								? frontmatter.tools
								: Array.isArray(frontmatter.tools)
									? (frontmatter.tools as unknown[]).filter((t): t is string => typeof t === "string").join(",")
									: undefined;
						const { runner, sandbox } = frontmatter;
						out.push({
							name: frontmatter.name,
							tools,
							model: typeof frontmatter.model === "string" ? frontmatter.model : undefined,
							fallback: typeof frontmatter.fallback === "string" ? frontmatter.fallback.split(",").map((s) => s.trim()).filter(Boolean) : undefined,
							prompt: body,
							...(typeof runner === "string" && runner ? { runner } : {}),
							...(typeof sandbox === "boolean" ? { sandbox } : {}),
						});
					} catch {
						/* skip bad file */
					}
				}
				return out;
			};

			const scope = params.agentScope ?? "user";
			const byName = new Map<string, Agent>();
			if (scope !== "project") for (const a of loadDir(path.join(getAgentDir(), "agents"))) byName.set(a.name, a);
			// Why the project's agents were left out, for the errors that list the agents.
			let skipped = "";
			if (scope !== "user") {
				let dir: string | null = null;
				let cur = ctx.cwd;
				for (;;) {
					const cand = path.join(cur, CONFIG, "agents");
					try {
						if (fs.statSync(cand).isDirectory()) {
							dir = cand;
							break;
						}
					} catch {
						/* keep walking */
					}
					const parent = path.dirname(cur);
					if (parent === cur) break;
					cur = parent;
				}
				// An agent file sets a child's prompt and tools. pi asks no trust question about
				// .pi/agents, so the folder holding it needs a saved yes, not just pi's default one.
				const { projectTrusted } = await import("../../lib/project-trust.ts");
				const saved = () => {
					try {
						return new sdk.ProjectTrustStore(getAgentDir()).get(cur) === true;
					} catch {
						return false;
					}
				};
				if (dir && projectTrusted(ctx) && saved()) for (const a of loadDir(dir)) byName.set(a.name, a);
				else if (dir) skipped = ` Agents in ${dir} were skipped: the folder isn't saved as trusted (run /trust in a pi started from ${cur}, then restart this one).`;
			}
			for (const [name, b] of Object.entries(BUILTINS)) if (!byName.has(name)) byName.set(name, { name, ...b });

			// Single mode's model stays params.model (below an agent file's model for pi children);
			// a per-task model wins over the agent's.
			const single: Job[] =
				params.agent && params.task
					? [{ agent: params.agent, task: params.task, title: params.title, cwd: params.cwd, sandbox: params.sandbox }]
					: [];
			const requested = (params.tasks ?? single) as Job[];
			if (requested.length === 0 || requested.length > MAX_TASKS || (params.tasks && params.agent)) {
				return {
					content: [{ type: "text" as const, text: `Pass single {agent, task} or {tasks: [...]} (1-${MAX_TASKS}). Agents: ${[...byName.keys()].join(", ") || "none"}.${skipped}` }],
					details: { results: [] },
				};
			}

			const defaultModel = params.model ?? (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined);

			// Each child goes on the session's list (lib/children.ts): botsun-owner shows it on
			// Eric's phone, which can stop it.
			const kids = await import("../../lib/children.ts");
			const { linkedWorktree } = await import("../../lib/worktree.ts");
			const childWorktree = (job: Job) => {
				try {
					const root = linkedWorktree(fs.realpathSync(job.cwd ?? ctx.cwd))?.root;
					return root ? { worktree: root } : {};
				} catch {
					return {};
				}
			};
			kids.bindChildren(pi.events);
			const sessionId = kids.sessionOf(ctx);
			// A background child's bg:start meta: its completion details then name the tracked child
			// with the agent and task strings the list shows (Botsun draws the same face from them).
			const childMeta = (kind: "subagent", childId: string, agent: string, task: string, title: string, model: string | undefined) => ({
				kind,
				child_id: childId,
				agent: kids.childAgent(agent),
				task: kids.childTask(task),
				title,
				...(model ? { model: kids.clean(model, 80) } : {}),
			});
			// The window the phone draws a pi child's context bar against: its model's, when pi's own
			// models name it (a child may fail over or be given a model this session can't resolve).
			const windowOf = (model: string | undefined): number | undefined => {
				try {
					return kids.modelWindow(model, ctx.modelRegistry.getAvailable());
				} catch {
					return undefined;
				}
			};

			// A local pi child's agent-link registers under its task title, marked as this session's
			// subagent (packages/agent-link). agent-link answers whoami with its own name.
			const childEnv = (title: string): Record<string, string> => {
				const req: { name?: string } = {};
				try {
					pi.events.emit("agent-link:whoami", req);
				} catch {
					/* no agent-link */
				}
				const parent = kids.clean(req.name || pi.getSessionName?.() || "", 60);
				return {
					PI_SUBAGENT_TITLE: title,
					...(parent && { PI_SUBAGENT_PARENT: parent }),
					...(parent && sessionId && { PI_SUBAGENT_PARENT_ID: `${process.pid}:${sessionId}` }),
				};
			};

			const piInvocation = (args: string[]) => {
				const currentScript = process.argv[1];
				return currentScript && !currentScript.startsWith("/$bunfs/root/") && fs.existsSync(currentScript)
					? { cmd: process.execPath, args: [currentScript, ...args] }
					: { cmd: "pi", args };
			};

			// A sandboxed pi child: Botsun's `worker exec` replaces piInvocation (see
			// extensions/subagent/sandbox.ts). Its stdout is the guest pi's JSONL, so everything
			// below — parsing, the bg filter, the children row, stop — is unchanged.
			const sandboxed = (job: Job, agent: Agent) => job.sandbox ?? agent.sandbox ?? false;
			const resolveJob = (request: Job): Job & { fast: boolean; note?: string; error?: string } => {
				const job = { ...request, cwd: path.resolve(ctx.cwd, request.cwd ?? "") };
				const agent = byName.get(job.agent);
				const raw = job.model ?? agent?.model ?? defaultModel;
				const model = raw?.replace(/:fast$/i, "");
				if (model && /:fast(?=:|$)/i.test(model)) {
					return { ...job, model, fast: false, note: undefined, error: ":fast must appear once at the end of the model" };
				}
				const wantsFast = raw !== model && agent !== undefined && !agent.runner && !sandboxed(job, agent);
				if (!wantsFast) return { ...job, model, fast: false, note: undefined };
				const tier = model?.startsWith("openai-codex/")
					? checkCodexFast()
					: { fast: false, note: "Warning: :fast ignored; requires openai-codex/…" };
				return { ...job, model, ...tier };
			};
			const jobs = requested.map(resolveJob);
			const sandboxChild = async (job: Job, agent: Agent, childId?: string) => {
				const { sandboxInvocation } = await import("./sandbox.ts");
				const version = (sdk as unknown as { VERSION?: string }).VERSION;
				return sandboxInvocation({
					cwd: job.cwd ?? ctx.cwd,
					task: job.task,
					prompt: systemPrompt(agent.prompt),
					agent: job.agent,
					...(childId ? { child: childId } : {}),
					model: job.model,
					version,
				});
			};

			// Background: hand each child to the bg extension as a shell job (its widget, /bg live
			// log, kill, and completion wake). The progress filter turns the child's
			// JSONL into one line per turn plus the final answer, so the log is
			// readable live and the wake tail ends with the actual result.
			if (params.background) {
				const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
				const noBg = {
					content: [{ type: "text" as const, text: "background needs the bg extension (extensions/bg), which is not loaded. Rerun without background." }],
					details: { results: [] },
				};
				const lines: string[] = [];
				for (const job of jobs) {
					const agent = byName.get(job.agent);
					if (!agent) {
						lines.push(`[${job.agent}] unknown agent. Available: ${[...byName.keys()].join(", ")}.${skipped}`);
						continue;
					}
					if (agent.runner) {
						lines.push(`[${job.agent}] ${retiredRunner(agent)}`);
						continue;
					}
					if (job.error) {
						lines.push(`[${job.agent}] ${job.error}`);
						continue;
					}
					const { model, fast, note } = job;
					if (note) lines.push(`[${job.agent}] ${note}`);
					let inv: { cmd: string; args: string[] };
					const title = kids.childTitle(job.title, job.task);
					let envPrefix = "";
					// The id comes before the job (its completion details name the child) and, sandboxed,
					// before the invocation (Botsun's run is that child's Computer). Tracked only once
					// the job started, so a failed start leaves no child behind.
					const childId = kids.newChildId("pi");
					if (sandboxed(job, agent)) {
						const prep = await sandboxChild(job, agent, childId);
						if ("error" in prep) {
							lines.push(`[${job.agent}] ${prep.error}`);
							continue;
						}
						inv = prep;
					} else {
						const args = ["--mode", "json", "-p", "--no-session"];
						if (model) args.push("--model", model);
						if (agent.tools) args.push("--tools", agent.tools);
						args.push("--append-system-prompt", systemPrompt(agent.prompt)); // accepts text or path
						args.push(`Task: ${job.task}`);
						inv = piInvocation(args);
						envPrefix = Object.entries(childEnv(title)).map(([k, v]) => `${k}=${q(v)} `).join("");
					}
					// The filter's sidecar of each turn's calls in full (kids' callsPath): its argument.
					const callsPath = path.join(os.tmpdir(), `pi-subagent-calls-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.jsonl`);
					const tier = fast ? "PI_CODEX_FAST=1 " : process.env.PI_CODEX_FAST ? "env -u PI_CODEX_FAST " : "";
					const command = `PI_SUBAGENT_CHILD=1 ${envPrefix}${tier}${[inv.cmd, ...inv.args].map(q).join(" ")} | ${q(process.execPath)} -e ${q(PROGRESS_FILTER)} ${q(callsPath)} ${q(childId)}`;
					const reply = await new Promise<{ id: string; logPath: string; startedAt?: number } | { error: string } | null>((resolve) => {
						const req = {
							command,
							cwd: job.cwd ?? ctx.cwd,
							ctx,
							name: `sa:${job.agent}`,
							summary: `subagent ${job.agent}: ${job.task}`,
							title,
							meta: childMeta("subagent", childId, job.agent, job.task, title, model),
							tailLines: 1000,
							tailMaxChars: BG_WAKE_CHARS,
							accepted: false,
							reply: resolve,
						};
						pi.events.emit("bg:start", req);
						if (!req.accepted) resolve(null); // no listener: the bg extension isn't loaded
					});
					if (reply === null) return noBg;
					if (!("error" in reply)) kids.trackChild({
						kind: "pi", agent: job.agent, task: job.task, title, model, window: windowOf(model), windowOf, sessionId,
						...(sandboxed(job, agent) ? {} : childWorktree(job)),
						id: childId, bg: { ...reply, callsPath },
					});
					lines.push("error" in reply ? `[${job.agent}] failed: ${reply.error}` : `[${job.agent}] bg ${reply.id} · log ${reply.logPath}`);
				}
				return {
					content: [
						{
							type: "text" as const,
							text: `Started in background:\n${lines.join("\n")}\nEach result arrives as a message when its child finishes. /bg watches or stops them.`,
						},
					],
					details: { results: [], background: true },
				};
			}

			// Live progress for the TUI + `tool_execution_update` JSONL events. Child
			// message_end events arrive per turn (not per token), so emitting here
			// is naturally low-volume — no throttling needed.
			type JobStatus = { agent: string; progress: string; preview: string };
			const status: JobStatus[] = jobs.map((j) => ({
				agent: j.agent,
				progress: "turn 0",
				preview: "starting…",
			}));
			let completed = 0;
			const previewOf = (s: string) => (s.length > 300 ? `${s.slice(0, 300)}…` : s);
			const emit = () => {
				if (!onUpdate) return;
				const lines = status.map((s) => `▶ ${s.agent} · ${s.progress}\n${previewOf(s.preview)}`);
				onUpdate({
					content: [{ type: "text" as const, text: `subagent ${completed}/${jobs.length} done\n\n${lines.join("\n\n")}` }],
					details: { running: true, done: completed, total: jobs.length },
				});
			};
			const capped = (out: string) => {
				const over = Buffer.byteLength(out) - OUTPUT_CAP;
				return over > 0 ? `${out.slice(0, OUTPUT_CAP)}\n\n[${over} bytes over cap omitted]` : out;
			};

			const attempt = async (job: (typeof jobs)[number], index: number, usage: Tally): Promise<Result & { retry?: boolean }> => {
				const agent = byName.get(job.agent);
				if (!agent) return { agent: job.agent, task: job.task, ok: false, output: `Unknown agent "${job.agent}". Available: ${[...byName.keys()].join(", ")}.${skipped}` };
				if (agent.runner) return { agent: job.agent, task: job.task, ok: false, output: retiredRunner(agent) };
				if (job.error) return { agent: job.agent, task: job.task, ok: false, output: job.error };
				const { model, fast } = job;
				let invocation: { cmd: string; args: string[] };
				let tmpDir: string | undefined;
				let childId: string | undefined;
				let extraEnv: Record<string, string> = {};
				if (sandboxed(job, agent)) {
					// The id comes before the invocation: Botsun's run is that child's Computer.
					childId = kids.newChildId("pi");
					const prep = await sandboxChild(job, agent, childId);
					if ("error" in prep) return { agent: job.agent, task: job.task, ok: false, output: prep.error };
					invocation = prep;
				} else {
					const args = ["--mode", "json", "-p", "--no-session"];
					if (model) args.push("--model", model);
					if (agent.tools) args.push("--tools", agent.tools);
					tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-subagent-"));
					const tmpFile = path.join(tmpDir, "system.md");
					await fs.promises.writeFile(tmpFile, systemPrompt(agent.prompt), { mode: 0o600 });
					args.push("--append-system-prompt", tmpFile);
					args.push(`Task: ${job.task}`);
					invocation = piInvocation(args);
					extraEnv = childEnv(kids.childTitle(job.title, job.task));
				}
				const own = new AbortController();
				const child = kids.trackChild({
					kind: "pi", agent: job.agent, task: job.task, title: job.title, model, window: windowOf(model), windowOf, sessionId,
					...(sandboxed(job, agent) ? {} : childWorktree(job)),
					...(childId ? { id: childId } : {}), stop: () => own.abort(),
				});
				try {
					let final = "";
					let error = "";
					let aborted = false;
					let sawToolCall = false;
					let actual: string | undefined;
					let switched = false;
					const stderr: string[] = [];
					let killedBy: string | undefined;
					let spawnError: string | undefined;
					const exitCode: number = await new Promise((resolve) => {
						const proc = spawn(invocation.cmd, invocation.args, { cwd: job.cwd ?? ctx.cwd, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, PI_SUBAGENT_CHILD: "1", PI_CODEX_FAST: fast ? "1" : undefined, ...extraEnv } });
						let buf = "";
						const onLine = (line: string) => {
							if (!line.trim()) return;
							let ev: { type?: string; message?: { role?: string; provider?: string; model?: string; stopReason?: string; errorMessage?: string; content?: { type: string; text?: string }[]; usage?: UsageLike } };
							try {
								ev = JSON.parse(line);
							} catch {
								return;
							}
							child.piEvent(ev);
							const m = ev.message;
							if (m?.role !== "assistant") return;
							if ((ev.type === "message_start" || ev.type === "message_end") && m.provider && m.model) {
								const next = kids.clean(`${m.provider}/${m.model}`, 80);
								switched ||= !!actual && actual !== next;
								actual = next;
							}
							if (ev.type === "message_end") {
								usage.turns++;
								addUsage(usage, m.usage);
								aborted = m.stopReason === "aborted";
								error = m.errorMessage || (m.stopReason === "error" ? "assistant error" : "");
								if (m.stopReason === "toolUse" || m.content?.some((p) => p.type === "toolCall")) sawToolCall = true;
								// Tool-turn narration isn't a final answer. Keep any actual answer even on a later error.
								if (m.stopReason !== "toolUse" && !m.content?.some((p) => p.type === "toolCall")) {
									for (const p of m.content ?? []) if (p.type === "text" && p.text?.trim()) final = p.text;
								}
								status[index] = { agent: job.agent, progress: `turn ${usage.turns}`, preview: final || "(working…)" };
								emit();
							}
						};
						proc.stdout.on("data", (d) => {
							buf += d.toString();
							const lines = buf.split("\n");
							buf = lines.pop() ?? "";
							for (const l of lines) onLine(l);
						});
						proc.stderr.on("data", (d) => stderr.push(d.toString()));
						proc.on("close", (c, sig) => {
							if (buf.trim()) onLine(buf);
							// A child killed by a signal has no exit code: that's a failure, not 0.
							killedBy = sig ?? undefined;
							resolve(c ?? 1);
						});
						proc.on("error", (err) => {
							spawnError = err.message;
							resolve(1);
						});
						// Esc stops every child; the phone's Stop only this one.
						for (const s of signal ? [signal, own.signal] : [own.signal]) {
							if (s.aborted) proc.kill("SIGTERM");
							else s.addEventListener("abort", () => proc.kill("SIGTERM"), { once: true });
						}
					});
					// Couldn't start, or killed mid-run (abort, OOM, timeout): not ok, even
					// with a partial reply, which is kept so the work isn't lost.
					const prefix = switched ? `Finished with ${actual}\n` : "";
					if (spawnError || killedBy) {
						const why = spawnError ? `could not start pi: ${spawnError}` : child.stopping ? "stopped from Botsun" : `killed by ${killedBy}`;
						child.finish(signal?.aborted ? "stopped" : "failed", { lastText: final || why });
						const partial = final ? `${final}\n\n` : "";
						return { agent: job.agent, task: job.task, ok: false, model: actual, output: `${prefix}${partial}[${why}]${stderr.length ? `\n${stderr.join("").slice(-2000)}` : ""}`, usage };
					}
					if (!final && (exitCode !== 0 || error || aborted)) {
						const diagnostic = [error, stderr.join("")].filter(Boolean).join("\n") || (aborted ? "aborted" : `exit ${exitCode}`);
						const retry = !aborted && !own.signal.aborted && !sawToolCall && providerFailure.test(diagnostic);
						child.finish("failed", { lastText: diagnostic.slice(-600) });
						return { agent: job.agent, task: job.task, ok: false, model: actual, output: prefix + diagnostic.slice(-2000), usage, retry };
					}
					child.finish("done", { lastText: final });
					return { agent: job.agent, task: job.task, ok: true, output: capped(prefix + (final || "(no output)")), usage, model: actual };
				} finally {
					child.finish("failed"); // an exception above: never left running
					if (tmpDir) fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
				}
			};

			const runOne = async (first: (typeof jobs)[number], index: number): Promise<Result> => {
				const usage = newTally();
				let result = await attempt(first, index, usage);
				const agent = byName.get(first.agent);
				if (!result.retry || !agent?.fallback || sandboxed(first, agent)) return result;
				const seen = new Set([first.model]);
				const notes: string[] = [];
				let previous = first.model ?? "default";
				for (const raw of agent.fallback) {
					if (!result.retry || signal?.aborted) break;
					const next = resolveJob({ ...requested[index]!, model: raw });
					if (seen.has(next.model)) continue;
					seen.add(next.model);
					notes.push(`fell back from ${previous} to ${raw}: ${result.output.trim().replace(/\s+/g, " ").slice(0, 240)}`);
					if (next.note) notes.push(next.note);
					previous = raw;
					result = await attempt(next, index, usage);
				}
				return { ...result, output: capped([...notes, result.output].join("\n")) };
			};

			// concurrency-limited parallel
			const results: Result[] = new Array(jobs.length);
			let next = 0;
			emit(); // show "starting…" immediately so live watchers see the launch
			await Promise.all(
				Array.from({ length: Math.min(CONCURRENCY, jobs.length) }, async () => {
					for (;;) {
						const i = next++;
						const job = jobs[i];
						if (!job) return;
						const result = await runOne(job, i);
						if (job.note) result.output = `${job.note}\n${result.output}`;
						results[i] = result;
						completed++;
						emit();
					}
				}),
			);

			const okCount = results.filter((r) => r.ok).length;
			const text =
				results.length === 1
					? (results[0]?.output ?? "(no output)")
					: `${okCount}/${results.length} succeeded\n\n` +
						results.map((r) => `### [${r.agent}] ${r.ok ? "ok" : "FAILED"}\n\n${r.output}`).join("\n\n---\n\n");
			const total = newTally();
			for (const r of results) {
				if (!r.usage) continue;
				addUsage(total, r.usage);
				total.turns += r.usage.turns;
			}
			const { turns, ...tokens } = total;
			return {
				content: [{ type: "text" as const, text }],
				details: { results: results.map((r) => ({ agent: r.agent, ok: r.ok, ...(r.model && { model: r.model }) })), turns },
				...(turns > 0
					? { usage: { ...tokens, totalTokens: tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite } }
					: {}),
			};
		},
	});
}
