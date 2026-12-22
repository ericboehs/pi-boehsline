import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { listClaudeSessions, peerLabel, resolveTarget, sendFrame, type ClaudePeer } from "./claude-protocol.ts";

const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export function parseModel(value: unknown) {
  if (typeof value !== "string" || value.length > 256) return;
  const parts = /^([^\s/:]+)\/([^\s:]+)(?::([^\s:]+))?$/.exec(value);
  if (!parts) return;
  const thinking = levels.find((level) => level === parts[3]);
  if (parts[3] && !thinking) return;
  return { provider: parts[1]!, id: parts[2]!, thinking };
}

function available(ctx: ExtensionContext, spec: string) {
  const { provider, id } = parseModel(spec)!;
  // The catalog (find) also contains explicitly disabled providers.
  const matches = ctx.modelRegistry.getAvailable().filter((m) => m.provider === provider && m.id === id);
  return matches.length === 1 ? matches[0] : undefined;
}

const usage = "Expected provider/id[:thinking], e.g. openai-codex/gpt-6.3-astra:medium";
const parentOnly = "Only the parent session can switch a running local subagent";
const tooOld = "that session is too old for this";
const timeout = 3000;
type Result = { status: "refused" | "queued" | "applied" | "sent, not confirmed"; reason: string };
type Frame = { action: string; req_id: string; from: string; model?: string; nonce?: string; status?: string; reason?: string };
type Request = { sock: string; id: string; model: string };

/** A name is for display, not authority. Pin the launching process and session,
 * then challenge its registered socket: `from` alone is forgeable. */
type Self = () => {
  sock: string; name: string; identity: string; parent: string; parentId: string;
  ctx?: ExtensionContext; running: boolean;
};

export class ModelControl {
  private pi: ExtensionAPI;
  private self: Self;
  private waiting = new Map<string, { sock: string; model: string; sent: boolean; answer: (r: Result) => void }>();
  private challenge?: Request & { nonce: string; expires: number };
  private queued?: Request;

  constructor(pi: ExtensionAPI, self: Self) {
    this.pi = pi;
    this.self = self;
  }

  async targets(to: string, model: string) {
    const error = (text: string) => ({ text: `Error: ${text}`, isError: true });
    if (!to) return error("'to' is required.");
    if (!parseModel(model)) return error(usage);
    const { sock, name, identity } = this.self();
    const own = (r: ClaudePeer) => r.entrypoint === "pi" && r.subagent &&
      (r.parentId ? r.parentId === identity : r.parent === name);
    let rows: ClaudePeer[];
    if (to === "*children") {
      rows = (await listClaudeSessions({ excludeSock: sock })).filter(own);
      if (!rows.length) return { text: "No running local subagents of this session.", isError: false };
    } else {
      const res = await resolveTarget(to, { excludeSock: sock });
      if (!res.target) return error(res.error || "No target");
      if (!own(res.target)) return error(parentOnly);
      rows = [res.target];
    }
    const results = await Promise.all(rows.map((r) => this.request(r.sock, model)));
    return {
      text: results.map((r, i) => `${peerLabel(rows[i]!, rows)}: ${r.status}: ${r.reason}`).join("\n"),
      isError: results.some((r) => r.status === "refused"),
    };
  }

  private send(sock: string, action: string, req_id: string, data: Partial<Frame>) {
    return sendFrame(sock, { type: "control", action, req_id, from: `uds:${this.self().sock}`, ...data });
  }

  private request(sock: string, model: string): Promise<Result> {
    const id = randomUUID();
    return new Promise((resolve) => {
      const answer = (result: Result) => {
        if (result.status === "queued") return;
        clearTimeout(timer);
        this.waiting.delete(id);
        resolve(result);
      };
      const timer = setTimeout(() => {
        answer(this.waiting.get(id)?.sent ? { status: "sent, not confirmed", reason: "check the list" }
          : { status: "refused", reason: tooOld });
      }, timeout);
      this.waiting.set(id, { sock, model, sent: false, answer });
      this.send(sock, "model", id, { model }).catch(() => answer({ status: "refused", reason: "could not reach it" }));
    });
  }

  private reply(req: Request, status: Result["status"], reason: string) {
    return this.send(req.sock, "model_result", req.id, { status, reason }).catch(() => {});
  }

  async receive(frame: Frame) {
    const { req_id: id, action, from, model, nonce } = frame;
    if (typeof id !== "string" || !id || id.length > 64 || typeof from !== "string" || !from.startsWith("uds:")) return;
    const sock = from.slice(4);
    const waiter = this.waiting.get(id);
    if (action === "model_result" || action === "model_challenge") {
      if (!waiter || waiter.sock !== sock) return;
      if (action === "model_challenge") {
        if (model === waiter.model && typeof nonce === "string") {
          // Delivery may race the deadline, even before the queued reply arrives.
          waiter.sent = true;
          await this.send(sock, "model_confirm", id, { nonce });
        }
      } else if (frame.status === "refused" || frame.status === "queued" || frame.status === "applied") {
        waiter.answer({ status: frame.status, reason: String(frame.reason || "").replace(/[\p{Cc}\p{Cf}]/gu, " ").slice(0, 300) });
      }
      return;
    }
    const { parent, parentId, ctx, running } = this.self();
    if (!parent || !parentId || !ctx || (ctx.mode !== "json" && ctx.mode !== "print")) return;
    if (action === "model") {
      const peers = (await listClaudeSessions()).filter((p) => p.sock === sock);
      if (peers.length !== 1) return;
      const peer = peers[0]!;
      const req = { id, sock, model: model ?? "" };
      if (peer.entrypoint !== "pi" || `${peer.pid}:${peer.sessionId}` !== parentId) return this.reply(req, "refused", parentOnly);
      if (!parseModel(model)) return this.reply(req, "refused", usage);
      if (this.queued || (this.challenge && this.challenge.expires > Date.now())) return this.reply(req, "refused", "a switch is pending");
      this.challenge = { ...req, nonce: randomUUID(), expires: Date.now() + timeout };
      await this.send(sock, "model_challenge", id, { model, nonce: this.challenge.nonce });
      return;
    }
    const req = this.challenge;
    if (action !== "model_confirm" || !req || req.expires <= Date.now() || req.id !== id || req.sock !== sock || req.nonce !== nonce) return;
    this.challenge = undefined;
    if (!running) return this.reply(req, "refused", "not running");
    try {
      if (!available(ctx, req.model)) return this.reply(req, "refused", "model not configured or not logged in");
    } catch {
      return this.reply(req, "refused", "could not check available models");
    }
    this.queued = req;
    await this.reply(req, "queued", "next turn");
  }

  /** Only called from pi's awaited turn_start, before prepareRequest reads the model. */
  async turn(ctx: ExtensionContext) {
    const req = this.queued;
    if (!req) return;
    this.queued = undefined;
    const { provider, id, thinking } = parseModel(req.model)!;
    try {
      // The launching session may have exited or changed while this turn waited.
      const peers = (await listClaudeSessions()).filter((p) => p.sock === req.sock);
      const peer = peers[0];
      if (peers.length !== 1 || peer?.entrypoint !== "pi" || `${peer.pid}:${peer.sessionId}` !== this.self().parentId) return;
      const target = available(ctx, req.model);
      if (target && await this.pi.setModel(target)) {
        if (thinking) this.pi.setThinkingLevel(thinking);
        await this.reply(req, "applied", `${provider}/${id}:${this.pi.getThinkingLevel()}`);
        return;
      }
    } catch { /* pi checks login again at selection time */ }
    await this.reply(req, "refused", "could not select model; check configuration and login");
  }

  async settled() {
    const req = this.queued;
    this.queued = this.challenge = undefined;
    if (req) await this.reply(req, "refused", "run ended before the next turn");
  }
}
