import net from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

export const CARDS_TIMEOUT_MS = 300;

export function botsunCardsSocketPath(env: NodeJS.ProcessEnv = process.env): string {
  const dir = env.BOTSUN_STATE_DIR && env.BOTSUN_STATE_DIR.trim() ? env.BOTSUN_STATE_DIR : join(homedir(), ".local", "state", "botsun");
  return join(dir, "owner-relay.sock");
}

export type CardsCallResult =
  | { reply: Record<string, unknown>; reason: null }
  | { reply: null; reason: "nosocket" | "timeout" | "bad" | "socket" };

const MAX_REPLY = 2 * 1024 * 1024;

export function cardsCall(body: Record<string, unknown>, opts: { timeoutMs?: number } = {}): Promise<CardsCallResult> {
  return new Promise((resolve) => {
    let done = false;
    let sock: net.Socket | undefined;
    let buf = "";
    const finish = (result: CardsCallResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        sock?.destroy();
      } catch {}
      resolve(result);
    };
    const timer = setTimeout(() => finish({ reply: null, reason: "timeout" }), opts.timeoutMs ?? CARDS_TIMEOUT_MS);
    timer.unref?.();
    try {
      sock = net.createConnection(botsunCardsSocketPath());
    } catch {
      finish({ reply: null, reason: "nosocket" });
      return;
    }
    sock.setEncoding("utf8");
    sock.on("connect", () => {
      try {
        sock!.write(`${JSON.stringify({ op: "cards", ...body })}\n`);
      } catch {
        finish({ reply: null, reason: "socket" });
      }
    });
    sock.on("data", (chunk: string) => {
      buf += chunk;
      if (buf.length > MAX_REPLY) return finish({ reply: null, reason: "bad" });
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      try {
        const parsed = JSON.parse(buf.slice(0, nl));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return finish({ reply: null, reason: "bad" });
        finish({ reply: parsed as Record<string, unknown>, reason: null });
      } catch {
        finish({ reply: null, reason: "bad" });
      }
    });
    sock.on("error", (error: NodeJS.ErrnoException) => {
      finish({ reply: null, reason: error.code === "ENOENT" || error.code === "ECONNREFUSED" || error.code === "ENOTCONN" ? "nosocket" : "socket" });
    });
    sock.on("close", () => finish({ reply: null, reason: "socket" }));
  });
}

export async function cardsRequest(body: Record<string, unknown>, opts: { timeoutMs?: number } = {}): Promise<Record<string, unknown> | null> {
  return (await cardsCall(body, opts)).reply;
}

export function cardsUnsupported(reply: Record<string, unknown> | null | undefined): boolean {
  const error = reply && typeof reply.error === "string" ? reply.error : "";
  return error === "unknown relay op" || error === "unknown cards op";
}
