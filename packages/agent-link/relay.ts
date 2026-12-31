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
import { unlink } from "node:fs/promises";
import { hostname } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  ASK_MODE, ASK_TIMEOUT_MS, bindSocketOrPrivate, ccSocksDir, deregisterPeer, listClaudeSessions,
  privateSocksDir, registerPeer, resolveTarget, sendFrame, sendToClaude, stripEnvelope, type ClaudePeer,
} from "./claude-protocol.ts";
import { ACK_CONVERSATION, CONVERSATION_WAIT_MS, Outbox, describeSend, type Outcome } from "./delivery.ts";
import { RELOAD_REPLY_TIMEOUT_MS, IDLE_TARGETS, outcomeFromFrame, type ReloadOutcome } from "./reload.ts";
import { defaultSelfName, loadHosts } from "./hosts.ts";

/** What the relay registers as on the host it runs on, so reload requests are recognised. */
export const RELAY_NAME = "agent-link-relay";

export const RELAY_VERBS = ["ping", "version", "list", "send", "send-exact", "ask", "reload"] as const;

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
  hops?: number;
}

export const FROM_NAME = /^[\w.-][\w. -]{0,63}@[a-z0-9][a-z0-9-]{0,31}$/;
export const MAX_STDIN = 1024 * 1024;

export interface RelayReply {
  ok: boolean;
  error?: string;
  [key: string]: unknown;
}

function configuredSelf(): string {
  try { return loadHosts().self; } catch { return defaultSelfName(); }
}

/**
 * Whether sshd started this relay. Any of its variables counts, an empty one too,
 * so a doubt (a tmux server first started over ssh) reads as ssh. A caller with a
 * shell here could unset them, but it could also write to the sockets directly:
 * the name is a label, not proof.
 */
export function startedOverSsh(env: NodeJS.ProcessEnv = process.env): boolean {
  return ["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"].some((name) => env[name] !== undefined);
}

/** Only a relay started on this host may carry this host's name; over ssh it is a false claim. */
export function validateFrom(raw?: string): string | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const from = raw.trim();
  if (!FROM_NAME.test(from)) return '"from" must be a sender name and a host, like name@host';
  const host = from.slice(from.lastIndexOf("@") + 1);
  if (startedOverSsh() && (host === defaultSelfName() || host === configuredSelf())) {
    return `"from" cannot claim this host ("${host}")`;
  }
  return undefined;
}

function viaAddress(): string | undefined {
  const first = (process.env.SSH_CONNECTION ?? "").trim().split(/\s+/)[0];
  return first || undefined;
}

export function clampWait(value: unknown, ceiling: number): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return ceiling;
  return Math.min(Math.max(Math.trunc(n), 1000), ceiling);
}

type FrameHandler = (frame: any) => void;

interface RelaySocket {
  /** `uds:<path>`, the address frames are sent from. */
  addr: string;
  /** Watch inbound frames; returns the unsubscribe. */
  onFrame(fn: FrameHandler): () => void;
  close(): Promise<void>;
}

let activeConn: RelaySocket | undefined;
const shutdownHooks = new Set<() => void>();

async function openRelaySocket(): Promise<RelaySocket> {
  const handlers = new Set<FrameHandler>();
  const wanted = path.join(ccSocksDir(), `relay-${process.pid}.sock`);
  const bound = await bindSocketOrPrivate(wanted, (frame) => {
    for (const fn of [...handlers]) {
      try { fn(frame); } catch { /* one verb's handler */ }
    }
  });
  let closed = false;
  const conn: RelaySocket = {
    addr: `uds:${bound.sockPath}`,
    onFrame(fn) {
      handlers.add(fn);
      return () => handlers.delete(fn);
    },
    async close() {
      if (closed) return;
      closed = true;
      if (activeConn === conn) activeConn = undefined;
      await new Promise<void>((resolve) => bound.server.close(() => resolve()));
      await unlink(bound.sockPath).catch(() => { /* already gone */ });
      await deregisterPeer(process.pid, bound.sockPath);
    },
  };
  activeConn = conn;
  return conn;
}

export async function shutdown(): Promise<void> {
  for (const fn of [...shutdownHooks]) {
    try { fn(); } catch { /* one verb's cleanup */ }
  }
  shutdownHooks.clear();
  const conn = activeConn;
  activeConn = undefined;
  try { await conn?.close(); } catch { /* already closed */ }
  const sock = `relay-${process.pid}.sock`;
  for (const dir of [ccSocksDir(), privateSocksDir()]) {
    await unlink(path.join(dir, sock)).catch(() => { /* not there */ });
  }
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
    ...(peer.model && { model: peer.model }),
    ...(peer.printMode && { printMode: true }),
  };
}

function originName(args: RelayArgs): string {
  return (args.from ?? "").trim() || "unknown@ssh";
}

/** The target, or the same "no match" error the local tool gives. */
async function resolveOrError(to?: string, exact = false): Promise<{ target?: ClaudePeer; error?: string }> {
  if (!to) return { error: "no target" };
  const res = await resolveTarget(to, { exact });
  if (res.target) return { target: res.target };
  const hint = res.candidates?.length ? ` Available: ${res.candidates.join(", ")}.` : "";
  return { error: `${res.error}.${hint}` };
}

function errorText(name: string, outcome: Outcome): string {
  return describeSend(name, outcome).text.replace(/^Error: /, "");
}

async function sendVerb(args: RelayArgs, exact: boolean): Promise<RelayReply> {
  if (!args.message) return { ok: false, error: "no message" };
  const fromError = validateFrom(args.from);
  if (fromError) return { ok: false, error: fromError };
  const { target, error } = await resolveOrError(args.to, exact);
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
      hops: args.hops, via: viaAddress(), ...(staged && { ack: ACK_CONVERSATION }),
    });
    if (!staged) return { ok: true, to: target.name, state: "none" };
    const outcome = await outbox.wait(msgId, clampWait(args.ackWaitMs, CONVERSATION_WAIT_MS));
    return { ok: true, to: target.name, state: outcome.state, ...(outcome.reason && { reason: outcome.reason }) };
  } finally {
    await conn.close();
  }
}

async function askVerb(args: RelayArgs): Promise<RelayReply> {
  if (!args.message) return { ok: false, error: "no message" };
  const fromError = validateFrom(args.from);
  if (fromError) return { ok: false, error: fromError };
  const { target, error } = await resolveOrError(args.to);
  if (!target) return { ok: false, error };
  const conn = await openRelaySocket();
  const timeoutMs = clampWait(args.timeoutMs, ASK_TIMEOUT_MS);
  let timer: NodeJS.Timeout | undefined;
  const onShutdown = () => answered(undefined);
  let answered!: (body: string | undefined) => void;
  try {
    const outbox = new Outbox();
    const reply = new Promise<string | undefined>((resolve) => { answered = resolve; });
    shutdownHooks.add(onShutdown);
    const targetAddr = `uds:${target.sock}`;
    conn.onFrame((frame) => {
      if (frame?.type === "control" && frame.action === "peer_message_status") outbox.onReceipt(frame);
      else if (frame?.type === "user" && frame.from === targetAddr) answered(stripEnvelope(frame.message?.content).body);
    });
    timer = setTimeout(() => answered(undefined), timeoutMs);
    const staged = target.entrypoint === "pi";
    const msgId = randomUUID();
    if (staged) outbox.track(msgId);
    await sendToClaude({
      sock: target.sock, body: args.message, from: conn.addr, fromName: originName(args), msgId,
      hops: args.hops, via: viaAddress(), fromMode: ASK_MODE, ...(staged && { ack: ACK_CONVERSATION }),
    });
    if (staged) {
      const first = await outbox.wait(msgId, Math.min(clampWait(args.ackWaitMs, CONVERSATION_WAIT_MS), timeoutMs), "received");
      if (first.state === "refused" || first.state === "dropped") {
        return { ok: false, error: errorText(target.name, first) };
      }
    }
    const body = await reply;
    return body === undefined
      ? { ok: true, to: target.name, reply: null, timedOut: true }
      : { ok: true, to: target.name, reply: body };
  } finally {
    shutdownHooks.delete(onShutdown);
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
      host: hostname(), self: configuredSelf(), pid: process.pid,
    };
  }
  if (verb === "list") return { ok: true, sessions: (await listClaudeSessions()).map(sessionRow) };
  if (verb === "send" || verb === "send-exact") return sendVerb(args, verb === "send-exact");
  if (verb === "ask") return askVerb(args);
  if (verb === "reload") return reloadVerb(args);
  return { ok: false, error: `unknown verb "${verb}" (want ${RELAY_VERBS.join(", ")})` };
}

export interface RelayIo {
  stdin: NodeJS.ReadableStream;
  stdout: { write(chunk: string): unknown };
  stderr: { write(chunk: string): unknown };
  exit?: (code: number) => void;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

interface ReadArgs {
  args: RelayArgs;
  error?: string;
  closed?: Promise<void>;
}

/** Read the JSON argument: stdin when it is a pipe, else the second argv entry. */
function readArgs(argv: string[], stdin: NodeJS.ReadableStream): Promise<ReadArgs> {
  const inline = argv.find((a) => a !== "--version");
  if (inline !== undefined) {
    let parsed: unknown;
    try { parsed = JSON.parse(inline); } catch { return Promise.resolve({ args: {}, error: "the JSON argument is not valid JSON" }); }
    if (!isPlainObject(parsed)) return Promise.resolve({ args: {}, error: "the JSON argument is not an object" });
    return Promise.resolve({ args: parsed as RelayArgs });
  }
  if ((stdin as { isTTY?: boolean }).isTTY) return Promise.resolve({ args: {} });
  return new Promise<ReadArgs>((resolve) => {
    let text = "";
    let ended = false;
    let settled = false;
    let markClosed: (() => void) | undefined;
    const closed = new Promise<void>((r) => { markClosed = r; });
    const stop = () => {
      stdin.removeListener("data", onData);
      stdin.removeListener("end", onEnd);
      stdin.removeListener("close", onEnd);
      stdin.removeListener("error", onEnd);
    };
    const finish = (o: { args?: RelayArgs; error?: string }) => {
      if (settled) return;
      settled = true;
      setImmediate(() => {
        resolve({ args: o.args ?? {}, ...(o.error && { error: o.error }), ...(!ended && { closed }) });
        if (ended) stop();
      });
    };
    const onData = (chunk: unknown) => {
      if (settled) return;
      text += String(chunk);
      if (text.length > MAX_STDIN) return finish({ error: `the JSON argument is larger than ${MAX_STDIN / 1024} KiB` });
      if (!text.trim()) return;
      try {
        const parsed: unknown = JSON.parse(text);
        if (!isPlainObject(parsed)) return finish({ error: "the JSON argument must be an object" });
        finish({ args: parsed as RelayArgs });
      } catch { /* not complete yet */ }
    };
    const onEnd = () => {
      ended = true;
      markClosed?.();
      if (!settled) {
        if (!text.trim()) return finish({ args: {} });
        finish({ error: "stdin is not a JSON object" });
      }
    };
    stdin.on("data", onData);
    stdin.on("end", onEnd);
    stdin.on("close", onEnd);
    stdin.on("error", onEnd);
  });
}

/** The CLI: one JSON answer on stdout. Exit 1 when the verb failed. */
export async function main(argv: string[], io: RelayIo): Promise<number> {
  const verb = argv[0] ?? "ping";
  const read = await readArgs(argv.slice(1), io.stdin);
  const exit = io.exit ?? ((code: number) => process.exit(code));
  if (read.error) {
    io.stdout.write(`${JSON.stringify({ ok: false, error: read.error })}\n`);
    return 1;
  }
  const work = runRelay(verb, read.args).catch((e: Error) => ({ ok: false, error: e.message }));
  if (read.closed) {
    (io.stdin as { unref?: () => void }).unref?.();
    const answer = await Promise.race([work, read.closed.then(() => undefined)]);
    if (answer === undefined) {
      await shutdown();
      exit(0);
      return 0;
    }
    io.stdout.write(`${JSON.stringify(answer)}\n`);
    return answer.ok ? 0 : 1;
  }
  const answer: RelayReply = await work;
  io.stdout.write(`${JSON.stringify(answer)}\n`);
  return answer.ok ? 0 : 1;
}
