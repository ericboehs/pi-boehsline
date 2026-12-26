/**
 * Auto-name a session after the first turn if the user did not already.
 *
 * `--name` / `/name foo` win, and a resumed session is never re-titled
 * automatically. A fork gets a title from its own first exchange.
 * `/auto-name` regenerates on demand.
 * Names that look like pi-agent-link's derived peer
 * ids (`pi-dotfiles`, `pi-dotfiles-2`) are treated as unnamed so they still
 * get a real title. One cheap flash-model call, trying DEFAULT_NAME_MODELS in
 * order until one answers (a 402/quota error just falls through to the next);
 * override with PI_AUTO_NAME_MODEL=provider/id[,provider/id...], disable with
 * PI_AUTO_NAME=0. When none of the defaults has credentials (no OpenCode Go,
 * say), the session's own model names it, so the text only goes where the
 * session already sends it. An explicit PI_AUTO_NAME_MODEL list never falls
 * back, so it can pin naming to free models. With no usable model at all it
 * stays quiet.
 *
 * With Botsun connected (botsun-owner hands its icon catalog over, lib/icon-suggestion.ts) the
 * same call also picks a look and a color for the session's Home row, from those Botsun offers:
 * the reply is JSON, the name plus the look and the color, and a bad or missing look just means a
 * name alone. Botsun keeps a suggestion only while nothing is saved there.
 *
 * Without Botsun connected, the look comes from Botsun's export on this Mac (lib/botsun-icons.ts
 * localCatalog: its manifest, with the words Botsun last sent). Either way the pick goes out on the
 * pi event SUGGEST_EVENT, which extensions/session-icon draws in the footer when the session has
 * no look yet, and to botsun-owner, which holds it until Botsun can take it. /auto-name run by
 * hand re-picks the look too, and that one replaces the session's (SET_EVENT, sendIconPick).
 * PI_AUTO_ICON=0 names without a look.
 */

import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { localCatalog } from "../../lib/botsun-icons.ts";
import { namingCatalog, sendIconPick, suggestIcon, validSuggestion, type NamingCatalog } from "../../lib/icon-suggestion.ts";
import { isInboundPeerPrompt } from "../../packages/agent-link/mentions.ts";
import { textOf } from "../../lib/text.ts";

/**
 * Opencode Go models only: they're covered by the flat subscription, unlike
 * the pay-per-token providers (inco, baseten). deepseek-v4.1-flash is verified;
 * the rest are fallbacks. Ollama Cloud's glm-5.3-flash used to lead this list
 * but now 402s on the free tier.
 */
export const DEFAULT_NAME_MODELS = [
  "opencode-go/deepseek-v4.1-flash",
  "opencode-go/glm-5.3-flash",
  "opencode-go/qwen3.8-flash",
];
/** Give up auto-naming a session after this many failed attempts. */
const MAX_AUTO_FAILURES = 3;

/** `provider/id` specs from a comma/space separated env value. */
export function parseModelList(raw?: string | null): string[] {
  const specs = (raw || "")
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter((s) => s.indexOf("/") > 0);
  return specs.length ? specs : DEFAULT_NAME_MODELS;
}

/** One short line from a provider error like `402: {"message":"..."}`. */
export function summarizeError(raw?: string | null): string {
  const text = String(raw || "unknown error").trim();
  const m = text.match(/^(\d{3}):\s*(\{.*\})\s*$/s);
  let out = text;
  if (m) {
    try {
      const body = JSON.parse(m[2]!) as { message?: string; error?: { message?: string } };
      const msg = body?.message || body?.error?.message;
      if (msg) out = `${m[1]} ${msg}`;
    } catch {
      // keep the raw text
    }
  }
  out = out.replace(/\s*\(ref: [^)]*\)/, "").replace(/\s+/g, " ");
  return out.length > 90 ? `${out.slice(0, 89)}…` : out;
}
/** Session titles stay this short so they fit tabs, footers, and pickers. */
const MAX_NAME_CHARS = 30;
const MAX_NAME_WORDS = 6;
/** Lowercase inside a title ("Keeper of the Coop"), capitalized when first. */
const SMALL_WORDS = new Set(["a", "an", "and", "as", "at", "by", "for", "in", "of", "on", "or", "the", "to", "vs"]);

/** True when the name is one the user (or a previous auto-name) chose. */
export function isUserGivenName(name?: string | null): boolean {
  const n = (name || "").trim();
  if (!n) return false;
  if (/^pi-[A-Za-z0-9._-]+(-\d+)?$/.test(n)) return false;
  return true;
}

/**
 * Title-case one word. Words the model already cased (CI, GitHub, iOS, v4.1)
 * and words with digits stay as given; plain lowercase words get a capital, each part of a
 * hyphenated word too (Agent-Link).
 */
function titleWord(word: string, first: boolean): string {
  if (/[A-Z]/.test(word.slice(1)) || /\d/.test(word)) return word;
  if (!first && SMALL_WORDS.has(word.toLowerCase())) return word.toLowerCase();
  return word
    .split("-")
    .map((part) => (part ? part[0]!.toUpperCase() + part.slice(1) : part))
    .join("-");
}

/**
 * A Title Case name with spaces: "Chicken Door Alert Tamer". A kebab-case
 * reply (an older habit) is split on its hyphens; otherwise hyphens inside a
 * word stay. Whole words only up to MAX_NAME_CHARS.
 */
export function sanitizeName(raw: string): string {
  let text = raw
    .trim()
    .replace(/^[#>*_\s]+|[*_\s]+$/g, "")
    .replace(/^["'`\u201c\u2018]+|["'`\u201d\u2019.!?:;,]+$/g, "")
    .trim();
  if (!/\s/.test(text) && /-/.test(text)) text = text.replace(/-+/g, " ");
  // Shouted all-caps names are lowercased first, so only real acronyms keep caps.
  if (/[A-Z]{4,}/.test(text) && !/[a-z]/.test(text) && text.split(/\s+/).length > 1) text = text.toLowerCase();
  const words = text
    .replace(/[^A-Za-z0-9.+#&'\-\s]+/g, " ")
    .split(/\s+/)
    .map((w) => w.replace(/^[-.']+|[-.']+$/g, ""))
    .filter(Boolean)
    .slice(0, MAX_NAME_WORDS)
    .map((w, i) => titleWord(w, i === 0));
  // Whole words only: stop before the word that would exceed the cap, so a
  // tab never shows a clipped fragment. A single over-long first word still
  // hard-truncates rather than leaving the session unnamed.
  let name = "";
  for (const word of words) {
    const next = name ? `${name} ${word}` : word;
    if (next.length > MAX_NAME_CHARS) break;
    name = next;
  }
  if (!name && words.length > 0) name = words[0]!.slice(0, MAX_NAME_CHARS);
  return name;
}

/** Checked against the name lowercased with spaces turned to hyphens. */
const INSTRUCTION_ECHO =
  /at-?most-?\d+-?(short-?)?(words|characters)|session-?picker|short-?title|coding-?agent-?sessions?|the-?user-?wants|plain-?text-?only|role-?noun|title-?case/i;

/** Keep final answer text only — drop thinking blocks and instruction echo. */
export function titleFromContent(
  content: { type?: string; text?: string; thinking?: string }[] | undefined,
): string {
  const raw = (content || [])
    .filter((c) => c?.type === "text" && c.text)
    .map((c) => c.text as string)
    .join(" ");
  const line = raw.split(/\n/)[0] || "";
  if (INSTRUCTION_ECHO.test(line.toLowerCase().replace(/[\s-]+/g, "-"))) return "";
  return sanitizeName(line);
}

// pi writes an expanded skill command as `<skill name="..." location="...">` + the skill body
// + `</skill>`, then the user's own arguments after a blank line (agent-session.ts's
// parseSkillBlock). Only those args say what the user wants, so the body is dropped here too.
const SKILL_BLOCK = /^<skill name="([^"]+)" location="([^"]+)">\n([\s\S]*?)\n<\/skill>(?:\n\n([\s\S]+))?$/;

/** A message with any skill block replaced by the args that followed it (none: ""). */
export function withoutSkillBlock(text: string): string {
  const match = SKILL_BLOCK.exec(text.trim());
  return match ? (match[4] ?? "").trim() : text;
}

function messageText(content: unknown): string {
  if (typeof content === "string") return withoutSkillBlock(content).trim();
  if (!Array.isArray(content)) return "";
  return content
    .filter((b: { type?: string; text?: string }) => b?.type === "text")
    .map((b: { text?: string }) => withoutSkillBlock(String(b.text ?? "")))
    .join(" ")
    .trim();
}

/** Newest user + assistant turns, capped, for a rename from recent context. */
export function recentContext(branch: unknown[], maxChars = 2000): string {
  const parts: string[] = [];
  let used = 0;
  for (let i = branch.length - 1; i >= 0 && used < maxChars; i--) {
    const entry = branch[i] as { type?: string; message?: { role?: string; content?: unknown } };
    if (entry?.type !== "message") continue;
    const role = entry.message?.role;
    if (role !== "user" && role !== "assistant") continue;
    const t = messageText(entry.message?.content);
    if (!t) continue;
    if (isInboundPeerPrompt(t)) continue;
    const chunk = `${role}: ${t.slice(0, 400)}`;
    parts.unshift(chunk);
    used += chunk.length;
  }
  return parts.join("\n\n").slice(-maxChars);
}

/** True once the transcript holds a real exchange (i.e. this is a resume). */
export function hasHistory(branch: unknown[]): boolean {
  return (branch || []).some((e) => {
    const entry = e as { type?: string; message?: { role?: string } };
    return entry?.type === "message" && entry.message?.role === "assistant";
  });
}

type NameModel = { provider?: string; id?: string; reasoning?: boolean };
type CompleteResult = {
  stopReason?: string;
  errorMessage?: string;
  content?: { type?: string; text?: string; thinking?: string }[];
};
type NamingRegistry = {
  find?: (provider: string, id: string) => NameModel | undefined;
  hasConfiguredAuth?: (model: NameModel) => boolean;
  complete?: (
    model: NameModel,
    req: { systemPrompt?: string; messages: { role: string; content: string }[] },
    opts: Record<string, unknown>,
  ) => Promise<CompleteResult>;
};
/** Remembers which model last produced a title so later calls start there. */
export type NamerState = { preferred?: string };

const modelKey = (m: NameModel) => `${m.provider}/${m.id}`;

/**
 * Configured naming models with credentials, preferred first. No generic
 * fallback (any "flash" model, the session model): that could silently land
 * on a pay-per-token provider.
 */
export function candidateModels(
  ctx: Pick<ExtensionContext, "modelRegistry"> & { model?: unknown },
  specs: string[],
  state: NamerState = {},
  // parseModelList hands back DEFAULT_NAME_MODELS itself when nothing is set.
  fallback = specs === DEFAULT_NAME_MODELS,
): NameModel[] {
  const reg = ctx.modelRegistry as unknown as NamingRegistry;
  const hasAuth = (m: NameModel) =>
    typeof reg?.hasConfiguredAuth === "function" ? reg.hasConfiguredAuth(m) : true;
  const out: NameModel[] = [];
  const add = (m?: NameModel) => {
    if (!m || !hasAuth(m) || out.some((o) => modelKey(o) === modelKey(m))) return;
    out.push(m);
  };
  for (const spec of specs) {
    const slash = spec.indexOf("/");
    if (slash > 0 && typeof reg?.find === "function") {
      add(reg.find(spec.slice(0, slash), spec.slice(slash + 1)));
    }
  }
  // None of the default naming models is set up: the session's own model.
  if (!out.length && fallback) add(ctx.model as NameModel | undefined);
  const i = state.preferred ? out.findIndex((m) => modelKey(m) === state.preferred) : -1;
  if (i > 0) out.unshift(...out.splice(i, 1));
  return out;
}

/**
 * Names read like a character on the job: the specific thing being worked on,
 * then one role noun. Examples steer a small flash model better than rules.
 */
export const NAMING_PROMPT = [
  "Name this conversation like a character on the job: the specific thing being worked on (2-3 words), then one role noun for what is being done to it. Playful but clear; the subject must say what it is about. Take the subject from the real task, not greetings or setup instructions.",
  "Pick a vivid, playful role noun (Tamer, Wrangler, Whisperer, Sherpa, Plumber, Sleuth, Herder, Wizard, Janitor, Detective) over plain ones (Fixer, Updater, Finder, Helper, Manager, Remover).",
  "Title Case with spaces. Keep acronyms and brand casing (CI, GitHub, NAS). At most 30 characters.",
  "Reply with only the name: no quotes, no period, no markdown. Name the conversation as it is now, not the first message alone.",
  "Examples:",
  "chicken coop door notifications firing every morning -> Chicken Door Alert Tamer",
  "a CI test that fails one run in five -> Flaky CI Wrangler",
  "memory leak in the canvas server -> Canvas Leak Plumber",
  "upgrading Rails 7.1 to 8 -> Rails 8 Upgrade Sherpa",
  "rotating an expired GitHub token -> GitHub Token Janitor",
  "what time is it in Tokyo -> Tokyo Clock Whisperer",
].join("\n");

/** What to add to the prompt when Botsun offers looks: pick one that fits, and one color. */
export function lookPrompt(catalog: NamingCatalog): string {
	const looks = catalog.looks.map((l) => (l.about ? `${l.id}: ${l.about}` : l.id)).join("\n");
	return [
		"Then dress the session: pick the one look whose meaning fits what the conversation is about, and one color, from these Botsun offers. A cactus tamer gets a cactus; a leak, a drop.",
		`Reply with only JSON, no markdown: {"name": "Canvas Leak Plumber", "look": "drop", "color": "blue"}`,
		"Looks (id: what it draws):",
		looks,
		`Colors: ${catalog.colors.join(", ")}`,
	].join("\n");
}

/** The text of a reply, thinking left out. */

/** The first JSON object in a reply, past the fences a model likes to wrap it in. */
function jsonObject(raw: string): Record<string, unknown> | null {
	const text = raw.trim();
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	if (start < 0 || end <= start) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(text.slice(start, end + 1));
	} catch {
		return null;
	}
	return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
}

/** A name, and (when Botsun's catalog was offered) a look and color it allows, from a reply. */
export interface NamingReply {
	name: string;
	look?: string;
	color?: string;
}

/**
 * The model's reply as a name and a look. Its JSON is the name with the look and color to dress
 * the session in, each checked against what Botsun offers (#21: an unoffered look is dropped, and
 * the name still lands). A reply that isn't JSON is a name alone, as it always was.
 */
export function parseNamingReply(raw: string, catalog: NamingCatalog | null = null): NamingReply {
	const obj = jsonObject(raw);
	// Asked for JSON (a catalog armed the call) and got a broken object: no name, so the next
	// model (or /auto-name) tries again, rather than a title made of the JSON's words.
	if (!obj && catalog && raw.includes("{")) return { name: "" };
	if (!obj) return { name: titleFromContent([{ type: "text", text: raw }]) };
	const name = typeof obj.name === "string" ? sanitizeName(obj.name) : "";
	if (!name) return { name: "" };
	const suggestion = validSuggestion(obj, catalog);
	if (!suggestion) return { name };
	return suggestion.color ? { name, look: suggestion.look, color: suggestion.color } : { name, look: suggestion.look };
}

/** The session model may spend tokens reasoning even with thinking off; titles stay short anyway. */
const FALLBACK_MAX_TOKENS = 1024;

/** generateNaming's error when there is no model it could ask at all. */
export const NO_NAMING_MODEL = "no naming model with credentials";

/** A subagent's child with a task title (extensions/subagent sets both): it keeps that title. */
export function isTitledSubagent(env: NodeJS.ProcessEnv = process.env): boolean {
  return !!env.PI_SUBAGENT_CHILD && !!env.PI_SUBAGENT_TITLE?.trim();
}

/** A title alone, for a caller that only wants the words. */
export async function generateTitle(
  ctx: Pick<ExtensionContext, "modelRegistry"> & { model?: unknown },
  source: string,
  state: NamerState = {},
  specs: string[] = parseModelList(process.env.PI_AUTO_NAME_MODEL),
): Promise<string> {
  return (await generateNaming(ctx, source, state, specs)).name;
}

/**
 * Ask each candidate in turn for a title, and (when catalog offers looks) a look and a color to
 * dress the session in. Provider errors (stopReason "error", e.g. Ollama's 402 free-tier refusal)
 * come back as results, not throws, so they are checked explicitly. Throws with every model's
 * reason if none work.
 */
export async function generateNaming(
  ctx: Pick<ExtensionContext, "modelRegistry"> & { model?: unknown },
  source: string,
  state: NamerState = {},
  specs: string[] = parseModelList(process.env.PI_AUTO_NAME_MODEL),
  catalog: NamingCatalog | null = null,
): Promise<NamingReply> {
  if (!source.trim()) return { name: "" };
  const reg = ctx.modelRegistry as unknown as NamingRegistry;
  if (typeof reg?.complete !== "function") throw new Error("modelRegistry.complete unavailable");
  const listed = candidateModels(ctx, specs, state, false);
  // Only the session's own model: it may not turn thinking off, so give it
  // room, and a failure there is quiet (there was nothing better to try).
  const usingFallback = listed.length === 0;
  const candidates = usingFallback ? candidateModels(ctx, specs, state) : listed;
  if (!candidates.length) throw new Error(NO_NAMING_MODEL);
  const errors: string[] = [];
  for (const model of candidates) {
    try {
      // Pass the model unchanged: for reasoning models pi sends the model's
      // thinking-off value (e.g. reasoning_effort "none"); forcing
      // reasoning:false suppressed that and let thinking eat the budget.
      const res = await reg.complete(
        model,
        {
          systemPrompt: catalog ? `${NAMING_PROMPT}\n\n${lookPrompt(catalog)}` : NAMING_PROMPT,
          messages: [{ role: "user", content: source.slice(0, 2000) }],
        },
        {
          maxTokens: usingFallback ? FALLBACK_MAX_TOKENS : catalog ? 160 : 64,
          cacheRetention: "none",
          signal: AbortSignal.timeout(15_000),
          sessionId: randomUUID(),
          samplingParams: { enable_thinking: false, thinking: { type: "disabled" } },
        },
      );
      if (res?.stopReason === "error" || res?.stopReason === "aborted") {
        errors.push(`${modelKey(model)}: ${summarizeError(res.errorMessage || res.stopReason)}`);
        continue;
      }
      const naming = parseNamingReply(textOf(res?.content, "").trim(), catalog);
      if (naming.name) {
        state.preferred = modelKey(model);
        return naming;
      }
      errors.push(`${modelKey(model)}: no usable title (${res?.stopReason || "empty"})`);
    } catch (e) {
      errors.push(`${modelKey(model)}: ${summarizeError((e as Error)?.message)}`);
    }
  }
  throw Object.assign(new Error(errors.join("; ")), { quiet: usingFallback });
}

/**
 * The opening prompt when it says enough to name a session from (a few words, not a bare "hi",
 * a relayed cross-agent message, a slash command, or a skill body expanded into the prompt), trimmed
 * to what the naming call reads; else "".
 */
export function promptForNaming(prompt: unknown, minWords = 3, minChars = 12): string {
  if (typeof prompt !== "string") return "";
  const t = withoutSkillBlock(prompt).trim();
  if (!t || isInboundPeerPrompt(t) || t.startsWith("/") || t.startsWith("<skill")) return "";
  if (t.length < minChars || t.split(/\s+/).length < minWords) return "";
  return t.slice(0, 2000);
}

/** The pi event a picked look goes out on: extensions/session-icon takes it, if the session has none. */
export const SUGGEST_EVENT = "session-icon:suggest";
/** A look the user asked for (here, /auto-name run by hand): it replaces the session's. */
export const SET_EVENT = "session-icon:set";

/** What the naming call may dress the session in: Botsun's live catalog, else the export on this Mac. */
export function catalogForNaming(env: NodeJS.ProcessEnv = process.env): NamingCatalog | null {
  if (env.PI_AUTO_ICON === "0") return null;
  return namingCatalog() ?? localCatalog();
}

export default function (pi: ExtensionAPI) {
  let attempted = false;
  let failures = 0;
  let fork: { inherited: string | undefined; entries: Set<string> } | undefined;
  let revision = 0;

  function protectedName() {
    const name = pi.getSessionName();
    return fork ? name !== fork.inherited : isUserGivenName(name);
  }
  const namer: NamerState = {};
  /** The look the last naming picked ("look, color"), for /auto-name's note; "" for none. */
  let lastLook = "";

  async function applyGeneratedName(ctx: ExtensionContext, opts: { force: boolean; source?: string }): Promise<string> {
    const started = revision;
    const source = opts.source ?? recentContext(ctx.sessionManager.getBranch() || []);
    if (!source) return "";
    // What the session may be dressed in: Botsun's offer, else its export here; null, a name alone.
    const naming = await generateNaming(ctx, source, namer, undefined, catalogForNaming());
    if (!naming.name) return "";
    if (started !== revision || (!opts.force && protectedName())) return "";
    pi.setSessionName(naming.name);
    lastLook = naming.look ? (naming.color ? `${naming.look}, ${naming.color}` : naming.look) : "";
    // Handed to botsun-owner, which sends it only when nothing is saved (and Botsun stores it only
    // then too): a suggestion never covers a pick. Nothing listening: nothing happens.
    if (naming.look) {
      const sessionId = (() => {
        try { return ctx.sessionManager.getSessionId?.() || undefined; } catch { return undefined; }
      })();
      const suggestion = { look: naming.look, ...(naming.color ? { color: naming.color } : {}), ...(sessionId ? { sessionId } : {}) };
      // The footer avatar (extensions/session-icon) first, so it shows with or without Botsun.
      // /auto-name run by hand re-dresses the session: the new look replaces the old, on Botsun
      // too (now or once it's back). The automatic naming only suggests: it never covers a look.
      if (opts.force) {
        try { pi.events?.emit?.(SET_EVENT, { ...suggestion, color: suggestion.color ?? null }); } catch {}
        sendIconPick(suggestion);
      } else {
        try { pi.events?.emit?.(SUGGEST_EVENT, { ...suggestion }); } catch {}
        suggestIcon(suggestion);
      }
    }
    return naming.name;
  }

  pi.on("session_start", (event, ctx) => {
    revision++;
    failures = 0;
    const branch = ctx.sessionManager.getBranch() || [];
    fork = event.reason === "fork"
      ? { inherited: pi.getSessionName(), entries: new Set(branch.map((entry) => entry.id)) }
      : undefined;
    attempted = fork
      ? !!(process.env.PI_SUBAGENT_CHILD || process.env.PI_BOTSUN_PARENT)
      : event.reason === "resume" || event.reason === "reload" || protectedName() || hasHistory(branch);
  });

  pi.on("session_shutdown", () => {
    revision++;
    attempted = true;
  });

  pi.on("session_info_changed", (event) => {
    const name = event.name ?? pi.getSessionName();
    if (fork || isUserGivenName(name)) {
      revision++;
      attempted = true;
    }
  });

  // One automatic try per fresh session (a few on real failures): as soon as the first assistant
  // reply with text is in, so the name doesn't wait for the whole turn, else when the turn settles.
  async function autoName(ctx: ExtensionContext, source?: string): Promise<void> {
    if (process.env.PI_AUTO_NAME === "0") return;
    // A subagent's child goes by its task title (agent-link registers it under that), not a
    // generated name, and it skips the naming model's round trip.
    if (isTitledSubagent()) return;
    if (attempted || protectedName()) {
      attempted = true;
      return;
    }
    if (fork && !source) {
      const inherited = fork.entries;
      const fresh = ctx.sessionManager.getBranch().filter((entry) => !inherited.has(entry.id));
      if (!fresh.some((entry) => entry.type === "message" && entry.message.role === "user")) return;
      source = recentContext(fresh);
    }
    attempted = true;
    const started = revision;
    try {
      const title = await applyGeneratedName(ctx, { force: false, source });
      if (title) failures = 0;
      else if (started === revision) attempted = false;
    } catch (e) {
      if (started !== revision) return;
      // A quiet miss (no naming model with credentials here, say a window started without them,
      // or only the session's own model and it couldn't) is still a miss: a later turn tries
      // again, up to MAX_AUTO_FAILURES, without a warning. /auto-name still reports it.
      failures += 1;
      attempted = failures >= MAX_AUTO_FAILURES;
      if ((e as Error).message === NO_NAMING_MODEL || (e as { quiet?: boolean }).quiet) return;
      // Stop hammering providers that keep refusing, and say so once.
      if (attempted && ctx.hasUI) {
        ctx.ui.notify(`auto-name gave up: ${(e as Error).message}`, "warning");
      }
    }
  }

  // First choice: name from the opening prompt as the run starts, so the title shows up while the
  // agent works. A prompt too thin to name from ("hi", "continue") waits for the reply below.
  pi.on("before_agent_start", (event, ctx) => {
    if (attempted) return;
    const e = event as { messageType?: string; prompt?: string };
    if (e.messageType !== "user") return;
    const prompt = promptForNaming(e.prompt);
    if (!prompt) return;
    void autoName(ctx, `user: ${prompt}`).catch(() => {});
  });

  pi.on("message_end", (event, ctx) => {
    const m = (event as { message?: { role?: string; content?: unknown } }).message;
    if (m?.role !== "assistant" || attempted) return;
    const content = m.content;
    const text = typeof content === "string" ? content : Array.isArray(content) ? content.filter((b) => b?.type === "text").map((b) => b.text ?? "").join("") : "";
    if (!text.trim()) return;
    // Not awaited: the turn goes on while the name is asked for.
    void autoName(ctx).catch(() => {});
  });

  // Not awaited, as on message_end: pi runs every settled handler before later extensions get
  // theirs (botsun-owner's idle is one), and a naming call is a model round trip. It marks the
  // attempt before its first await, so a second settle can't start a second call.
  pi.on("agent_settled", (_event, ctx) => void autoName(ctx).catch(() => {}));

  pi.registerCommand("auto-name", {
    description: "Generate a Title Case session name from recent context",
    handler: async (_args, ctx) => {
      ctx.ui.notify("naming…", "info");
      try {
        const title = await applyGeneratedName(ctx, { force: true });
        const look = title && lastLook ? ` · icon: ${lastLook}` : "";
        ctx.ui.notify(title ? `named ${title}${look}` : "could not generate a name", title ? "info" : "warning");
      } catch (e) {
        ctx.ui.notify(`naming failed: ${(e as Error).message}`, "error");
      }
    },
  });
}
