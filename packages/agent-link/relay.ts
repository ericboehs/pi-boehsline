/**
 * The remote side of a cross-host link: one shot per call.
 *
 * `ssh <target> pi-agent-link-relay <verb>` with a JSON argument on stdin runs
 * this on the other host. It speaks the same local protocol agent-link speaks
 * (Claude's registry and socket frames), so a cross-host call needs nothing
 * running there but the sessions themselves: list, send, ask (blocks for the
 * answer), reload, plus ping for diagnostics. It prints one JSON object on
 * stdout and exits.
 *
 * Node built-ins only, and no pi imports: the same file is the relay and the
 * client's test double.
 */

import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  ASK_MODE, ASK_TIMEOUT_MS, bindSocketOrPrivate, ccSocksDir, deregisterPeer, listClaudeSessions,
  registerPeer, resolveTarget, sendFrame, sendToClaude, stripEnvelope, type ClaudePeer,
} from "./claude-protocol.ts";
import { ACK_CONVERSATION, CONVERSATION_WAIT_MS, Outbox, describeSend, type Outcome } from "./delivery.ts";
import { RELOAD_REPLY_TIMEOUT_MS, IDLE_TARGETS, outcomeFromFrame, type ReloadOutcome } from "./reload.ts";
import { defaultSelfName } from "./hosts.ts";

/** What the relay registers as on the host it runs on, so reload requests are recognised. */
export const RELAY_NAME = "agent-link-relay";

export const RELAY_VERBS = ["ping", "version", "list", "send", "ask", "reload"] as const;

export function relayVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL("package.json", import.meta.url), "utf8")) as { version?: string };
    return pkg.version || "unknown";
  } catch {
    return "unknown";
  }
}

export interface RelayArgs {
  to?: string;
  message?: string;
  /** The caller as the receiver should see it: `name@host`. */
  from?: string;
  force?: boolean;
  ackWaitMs?: number;
  timeoutMs?: number;
}

export interface RelayReply {
  ok: boolean;
  error?: string;
  [key: string]: unknown;
}

type FrameHandler = (frame: any) => void;

interface RelaySocket {
  /** `uds:<path>`, the address frames are sent from. */
  addr: string;
  /** Watch inbound frames; returns the unsubscribe. */
  onFrame(fn: FrameHandler): () => void;
  close(): Promise<void>;
}

async function openRelaySocket(): Promise<RelaySocket> {
  const handlers = new Set<FrameHandler>();
  const wanted = path.join(ccSocksDir(), `relay-${process.pid}.sock`);
  const bound = await bindSocketOrPrivate(wanted, (frame) => {
    for (const fn of [...handlers]) {
      try { fn(frame); } catch { /* one verb's handler */ }
    }
  });
  return {
    addr: `uds:${bound.sockPath}`,
    onFrame(fn) {
      handlers.add(fn);
      return () => handlers.delete(fn);
    },
    async close() {
      await new Promise<void>((resolve) => bound.server.close(() => resolve()));
      await deregisterPeer(process.pid, bound.sockPath);
    },
  };
}

function sessionRow(peer: ClaudePeer) {
  return {
    name: peer.name,
    pid: peer.pid,
    cwd: peer.cwd,
    status: peer.status,
    ...(peer.entrypoint && { entrypoint: peer.entrypoint }),
    ...(peer.sessionId && { sessionId: peer.sessionId }),
    ...(peer.subagent && { subagent: true }),
    ...(peer.parent && { parent: peer.parent }),
    ...(peer.printMode && { printMode: true }),
  };
}

function originName(args: RelayArgs): string {
  return (args.from ?? "").trim() || `${RELAY_NAME}@${defaultSelfName()}`;
}

/** The target, or the same "no match" error the local tool gives. */
async function resolveOrError(to?: string): Promise<{ target?: ClaudePeer; error?: string }> {
  if (!to) return { error: "no target" };
  const res = await resolveTarget(to);
  if (res.target) return { target: res.target };
  const hint = res.candidates?.length ? ` Available: ${res.candidates.join(", ")}.` : "";
  return { error: `${res.error}.${hint}` };
}

function errorText(name: string, outcome: Outcome): string {
  return describeSend(name, outcome).text.replace(/^Error: /, "");
}

async function sendVerb(args: RelayArgs): Promise<RelayReply> {
  if (!args.message) return { ok: false, error: "no message" };
  const { target, error } = await resolveOrError(args.to);
  if (!target) return { ok: false, error };
  const conn = await openRelaySocket();
  try {
    const outbox = new Outbox();
    conn.onFrame((frame) => {
      if (frame?.type === "control" && frame.action === "peer_message_status") outbox.onReceipt(frame);
    });
    const staged = target.entrypoint === "pi";
    const msgId = randomUUID();
    if (staged) outbox.track(msgId);
    await sendToClaude({
      sock: target.sock, body: args.message, from: conn.addr, fromName: originName(args), msgId,
      ...(staged && { ack: ACK_CONVERSATION }),
    });
    if (!staged) return { ok: true, to: target.name, state: "none" };
    const outcome = await outbox.wait(msgId, args.ackWaitMs ?? CONVERSATION_WAIT_MS);
    return { ok: true, to: target.name, state: outcome.state, ...(outcome.reason && { reason: outcome.reason }) };
  } finally {
    await conn.close();
  }
}

async function askVerb(args: RelayArgs): Promise<RelayReply> {
  if (!args.message) return { ok: false, error: "no message" };
  const { target, error } = await resolveOrError(args.to);
  if (!target) return { ok: false, error };
  const conn = await openRelaySocket();
  const timeoutMs = args.timeoutMs ?? ASK_TIMEOUT_MS;
  let timer: NodeJS.Timeout | undefined;
  try {
    const outbox = new Outbox();
    let answered!: (body: string | undefined) => void;
    const reply = new Promise<string | undefined>((resolve) => { answered = resolve; });
    conn.onFrame((frame) => {
      if (frame?.type === "control" && frame.action === "peer_message_status") outbox.onReceipt(frame);
      else if (frame?.type === "user") answered(stripEnvelope(frame.message?.content).body);
    });
    timer = setTimeout(() => answered(undefined), timeoutMs);
    const staged = target.entrypoint === "pi";
    const msgId = randomUUID();
    if (staged) outbox.track(msgId);
    await sendToClaude({
      sock: target.sock, body: args.message, from: conn.addr, fromName: originName(args), msgId,
      fromMode: ASK_MODE, ...(staged && { ack: ACK_CONVERSATION }),
    });
    if (staged) {
      const first = await outbox.wait(msgId, Math.min(args.ackWaitMs ?? CONVERSATION_WAIT_MS, timeoutMs), "received");
      if (first.state === "refused" || first.state === "dropped") {
        return { ok: false, error: errorText(target.name, first) };
      }
    }
    const body = await reply;
    return body === undefined
      ? { ok: true, to: target.name, reply: null, timedOut: true }
      : { ok: true, to: target.name, reply: body };
  } finally {
    if (timer) clearTimeout(timer);
    await conn.close();
  }
}

function requestReload(conn: RelaySocket, target: ClaudePeer, force: boolean): Promise<ReloadOutcome> {
  const reqId = randomUUID();
  return new Promise((resolve) => {
    const off = conn.onFrame((frame) => {
      if (frame?.type === "control" && frame.action === "reload_result" && frame.req_id === reqId) {
        done(outcomeFromFrame(frame));
      }
    });
    const timer = setTimeout(() => done({
      status: "refused",
      reason: `no answer within ${RELOAD_REPLY_TIMEOUT_MS / 1000}s (its agent-link may predate reload)`,
    }), RELOAD_REPLY_TIMEOUT_MS);
    function done(outcome: ReloadOutcome) {
      clearTimeout(timer);
      off();
      resolve(outcome);
    }
    sendFrame(target.sock, { type: "control", action: "reload", req_id: reqId, from: conn.addr, fromName: RELAY_NAME, force })
      .catch((e: Error) => done({ status: "refused", reason: `could not reach it: ${e.message}` }));
  });
}

async function reloadVerb(args: RelayArgs): Promise<RelayReply> {
  const to = (args.to ?? "").trim();
  if (!to) return { ok: false, error: "no target" };
  const conn = await openRelaySocket();
  try {
    await registerPeer({ pid: process.pid, name: RELAY_NAME, cwd: process.cwd(), sockPath: conn.addr.slice(4), status: "idle", relay: true });
    if (to === IDLE_TARGETS) {
      const idle = (await listClaudeSessions()).filter((r) => r.entrypoint === "pi" && r.status === "idle");
      const results = await Promise.all(idle.map(async (row) => ({ name: row.name, outcome: await requestReload(conn, row, args.force === true) })));
      return { ok: true, results };
    }
    const { target, error } = await resolveOrError(to);
    if (!target) return { ok: false, error };
    if (target.entrypoint && target.entrypoint !== "pi") {
      return { ok: false, error: "not a pi session (only pi sessions running agent-link can be reloaded)" };
    }
    const outcome = await requestReload(conn, target, args.force === true);
    return {
      ok: true, to: target.name, outcome,
      ...(outcome.status === "refused" && { error: outcome.reason ?? "refused" }),
    };
  } finally {
    await conn.close();
  }
}

/** One verb: the JSON result the client reads. */
export async function runRelay(verb: string, args: RelayArgs = {}): Promise<RelayReply> {
  if (verb === "--version" || verb === "version") return { ok: true, verb: "version", version: relayVersion() };
  if (verb === "ping") {
    return {
      ok: true, verb: "ping", version: relayVersion(), protocol: 1,
      host: hostname(), self: defaultSelfName(), pid: process.pid,
    };
  }
  if (verb === "list") return { ok: true, sessions: (await listClaudeSessions()).map(sessionRow) };
  if (verb === "send") return sendVerb(args);
  if (verb === "ask") return askVerb(args);
  if (verb === "reload") return reloadVerb(args);
  return { ok: false, error: `unknown verb "${verb}" (want ${RELAY_VERBS.join(", ")})` };
}

export interface RelayIo {
  stdin: NodeJS.ReadableStream;
  stdout: { write(chunk: string): unknown };
  stderr: { write(chunk: string): unknown };
}

/** Read the JSON argument: stdin when it is a pipe, else the second argv entry. */
async function readArgs(argv: string[], stdin: NodeJS.ReadableStream): Promise<{ args: RelayArgs; error?: string }> {
  const inline = argv.find((a) => a !== "--version");
  if (inline !== undefined) {
    try { return { args: JSON.parse(inline) as RelayArgs }; } catch { return { args: {}, error: "the JSON argument is not valid JSON" }; }
  }
  if ((stdin as { isTTY?: boolean }).isTTY) return { args: {} };
  let text = "";
  for await (const chunk of stdin) text += String(chunk);
  if (!text.trim()) return { args: {} };
  try { return { args: JSON.parse(text) as RelayArgs }; } catch { return { args: {}, error: "stdin is not a JSON object" }; }
}

/** The CLI: one JSON answer on stdout. Exit 1 when the verb failed. */
export async function main(argv: string[], io: RelayIo): Promise<number> {
  const verb = argv[0] ?? "ping";
  const { args, error } = await readArgs(argv.slice(1), io.stdin);
  const answer: RelayReply = error ? { ok: false, error } : await runRelay(verb, args).catch((e: Error) => ({ ok: false, error: e.message }));
  io.stdout.write(`${JSON.stringify(answer)}\n`);
  return answer.ok ? 0 : 1;
}
