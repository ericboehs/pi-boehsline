/**
 * The local half of a cross-host link: one `ssh` exec per call.
 *
 * `ssh -T -o BatchMode=yes ... -- <target> <relay> <verb>` with the JSON
 * argument on stdin. There is no daemon and no tunnel on either side, and the
 * local argv is an array, so a session name with spaces, quotes or a `;` stays
 * one argument. On the far side sshd runs `<relay> <verb>` through the remote
 * login shell, so `relay` is trusted config; the payload is on stdin.
 *
 * Node built-ins only, like claude-protocol.ts.
 */

import { spawn } from "node:child_process";
import { ASK_TIMEOUT_MS } from "./claude-protocol.ts";
import { CONVERSATION_WAIT_MS, describeSend, type Outcome } from "./delivery.ts";
import { describeOutcome, type ReloadOutcome } from "./reload.ts";
import type { HostConfig, HostsConfig } from "./hosts.ts";

/** Options every call carries: no prompt, no tty, no forwards, no agent. */
export const SSH_OPTS = [
  "-T",
  "-o", "BatchMode=yes",
  "-o", "ConnectTimeout=3",
  "-o", "ClearAllForwardings=yes",
  "-o", "ForwardAgent=no",
  "-o", "ForwardX11=no",
  "-o", "PermitLocalCommand=no",
  "-o", "LogLevel=ERROR",
  "-o", "RequestTTY=no",
];
export const MAX_CALL_OUTPUT = 1024 * 1024;
export const MAX_REMOTE_NAME = 64;
export const MAX_REMOTE_CWD = 256;
const CONTROL = /[\x00-\x1f\x7f]/g;
/** What to run on the other host unless the config names something else. */
export const RELAY_COMMAND = "pi-agent-link-relay";
/** `PI_AGENT_LINK_SSH` swaps the binary (the tests run a fake one). */
export const sshBinary = (): string => process.env.PI_AGENT_LINK_SSH || "ssh";
/** `list` asks every host in parallel; one that is down costs this much. */
export const LIST_TIMEOUT_MS = 6000;
export const SEND_TIMEOUT_MS = CONVERSATION_WAIT_MS + 10_000;
export const ASK_CALL_TIMEOUT_MS = ASK_TIMEOUT_MS + 15_000;
export const RELOAD_CALL_TIMEOUT_MS = 20_000;
const REASON_MAX = 120;

export interface RemoteSession {
  /** As listed and addressed: `name@host`. */
  name: string;
  host: string;
  pid?: number;
  cwd: string;
  status: string;
  entrypoint?: string;
  subagent?: boolean;
  model?: string;
  parent?: string;
  printMode?: boolean;
}

export interface RemoteCall { ok: boolean; data?: any; error?: string; }

/** The argv for one call: ssh, its options, `--`, the target, the relay, the verb. */
export function sshCommand(host: HostConfig, verb: string): string[] {
  const extra = (host.sshOptions ?? []).flatMap((o) => ["-o", o]);
  return [sshBinary(), ...SSH_OPTS, ...extra, "--", host.ssh, host.pi || RELAY_COMMAND, verb];
}

export interface ExecOutcome {
  stdout: string;
  stderr: string;
  code: number | null;
  timedOut: boolean;
  failed?: string;
}

export interface ExecOptions {
  signal?: AbortSignal | undefined;
}

/** Run a program with `payload` on stdin, killing it at `timeoutMs`. */
export function execWithStdin(argv: string[], payload: string, timeoutMs: number, opts: ExecOptions = {}): Promise<ExecOutcome> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let child: ReturnType<typeof spawn>;
    const finish = (o: ExecOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      try { child?.stdin?.destroy(); } catch { /* already gone */ }
      resolve(o);
    };
    const kill = (why: ExecOutcome) => {
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
      finish(why);
    };
    const onAbort = () => kill({ stdout, stderr, code: null, timedOut: false, failed: "cancelled" });
    const timer = setTimeout(() => kill({ stdout, stderr, code: null, timedOut: true }), timeoutMs);
    if (opts.signal?.aborted) {
      finish({ stdout, stderr, code: null, timedOut: false, failed: "cancelled" });
      return;
    }
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      child = spawn(argv[0]!, argv.slice(1), { stdio: ["pipe", "pipe", "pipe"] });
    } catch (e) {
      finish({ stdout, stderr, code: null, timedOut: false, failed: (e as Error).message });
      return;
    }
    const collect = (buf: string, d: unknown, cap: string) => {
      if (buf.length + String(d).length > MAX_CALL_OUTPUT) {
        kill({ stdout, stderr, code: null, timedOut: false, failed: `${cap} exceeded ${MAX_CALL_OUTPUT / 1024} KiB` });
        return buf;
      }
      return buf + String(d);
    };
    child.stdout?.on("data", (d) => { stdout = collect(stdout, d, "the answer"); });
    child.stderr?.on("data", (d) => { stderr = collect(stderr, d, "its error output"); });
    child.on("error", (e) => finish({ stdout, stderr, code: null, timedOut: false, failed: e.message }));
    child.on("close", (code) => finish({ stdout, stderr, code, timedOut: false }));
    child.stdin?.on("error", () => { /* the child may exit without reading it */ });
    child.stdin?.write(payload);
  });
}

/** One line of a host's complaint, short enough for a list row. */
export function shortReason(text: string): string {
  const line = text.split("\n").map((s) => s.trim()).find(Boolean) ?? "";
  return line.length > REASON_MAX ? `${line.slice(0, REASON_MAX - 3)}...` : line;
}

/** The relay's JSON answer, ignoring any ssh noise printed before it. */
function parseAnswer(stdout: string): any {
  const lines = stdout.trim().split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (!line.startsWith("{")) continue;
    try { return JSON.parse(line); } catch { /* keep looking */ }
  }
  return undefined;
}

/** One verb on one host. */
export async function callHost(host: HostConfig, verb: string, args: object | undefined, timeoutMs: number, opts: ExecOptions = {}): Promise<RemoteCall> {
  const r = await execWithStdin(sshCommand(host, verb), JSON.stringify(args ?? {}), timeoutMs, opts);
  if (r.timedOut) return { ok: false, error: `timed out after ${Math.round(timeoutMs / 1000)}s` };
  if (r.failed) return { ok: false, error: shortReason(r.failed) || "could not run ssh" };
  const data = parseAnswer(r.stdout);
  if (r.code !== 0) return { ok: false, error: shortReason(String(data?.error ?? r.stderr ?? "")) || `exit ${r.code}` };
  if (!data) return { ok: false, error: shortReason(r.stderr) || "the relay printed no JSON answer" };
  if (data.ok !== true) return { ok: false, error: shortReason(String(data.error ?? "")) || "the relay refused" };
  return { ok: true, data };
}

export interface HostOffline { host: string; reason: string; }

export interface RemoteListing { sessions: RemoteSession[]; offline: HostOffline[]; empty: string[]; }

const remoteText = (value: unknown, max: number): string => String(value ?? "").replace(CONTROL, "").slice(0, max);

/** Every configured host at once, merged; an unreachable one becomes a line. */
export async function listHosts(config: HostsConfig, opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<RemoteListing> {
  const timeoutMs = opts.timeoutMs ?? LIST_TIMEOUT_MS;
  const hosts = Object.keys(config.hosts).sort();
  const answers = await Promise.all(hosts.map(async (host) => ({
    host,
    res: await callHost(config.hosts[host]!, "list", undefined, timeoutMs, { signal: opts.signal }),
  })));
  const sessions: RemoteSession[] = [];
  const offline: HostOffline[] = [];
  const empty: string[] = [];
  for (const { host, res } of answers) {
    if (!res.ok) { offline.push({ host, reason: res.error || "unreachable" }); continue; }
    if (!Array.isArray(res.data.sessions)) { offline.push({ host, reason: "the relay sent no session list" }); continue; }
    const rows = res.data.sessions;
    const before = sessions.length;
    let unreadable = 0;
    for (const row of rows) {
      if (!row || typeof row !== "object") {
        unreadable++;
        continue;
      }
      const name = remoteText(row.name, MAX_REMOTE_NAME);
      if (!name.trim()) {
        unreadable++;
        continue;
      }
      sessions.push({
        name, host, cwd: remoteText(row.cwd, MAX_REMOTE_CWD) || "?", status: remoteText(row.status, 32) || "unknown",
        ...(typeof row.pid === "number" && { pid: row.pid }),
        ...(typeof row.entrypoint === "string" && { entrypoint: remoteText(row.entrypoint, 16) }),
        ...(typeof row.model === "string" && { model: remoteText(row.model, 256) }),
        ...(row.subagent === true && { subagent: true }),
        ...(typeof row.parent === "string" && { parent: remoteText(row.parent, MAX_REMOTE_NAME) }),
        ...(row.printMode === true && { printMode: true }),
      });
    }
    if (sessions.length === before) {
      if (unreadable) offline.push({ host, reason: `the relay sent ${unreadable} unreadable session rows` });
      else empty.push(host);
    }
  }
  return { sessions, offline, empty };
}

export const offlineLine = (o: HostOffline): string => `${o.host}: offline (${o.reason})`;

export const emptyLine = (host: string): string => `${host}: 0 sessions`;

export type HostState = "empty" | { offline: string };

export function hostStates(offline: HostOffline[], empty: string[]): Record<string, HostState> {
  const states: Record<string, HostState> = {};
  for (const host of empty) states[host] = "empty";
  for (const o of offline) states[o.host] = { offline: o.reason };
  return states;
}

export function hostLines(offline: HostOffline[], empty: string[]): string[] {
  return [...offline.map((o) => ({ host: o.host, line: offlineLine(o) })), ...empty.map((h) => ({ host: h, line: emptyLine(h) }))]
    .sort((a, b) => (a.host < b.host ? -1 : a.host > b.host ? 1 : 0))
    .map((n) => n.line);
}

/** What the sender's own host calls it: the origin a remote receiver sees. */
export const originTag = (name: string, selfHost: string): string => `${name}@${selfHost}`;

export function describeRemoteSend(label: string, data: { state?: string; reason?: string }): { text: string; isError: boolean } {
  const state = data.state ?? "none";
  if (state === "none") return { text: `Delivered to "${label}".`, isError: false };
  return describeSend(label, { state: state as Outcome["state"], ...(data.reason && { reason: data.reason }) });
}

export function describeRemoteReload(label: string, data: { results?: unknown; outcome?: ReloadOutcome; error?: string }): { text: string; isError: boolean } {
  const results = Array.isArray(data.results) ? (data.results as { name: string; outcome: ReloadOutcome }[]) : undefined;
  if (results) {
    if (!results.length) return { text: `No other idle pi sessions to reload on ${label}.`, isError: false };
    const lines = results.map((r) => `- ${r.name}: ${describeOutcome(r.outcome)}`);
    return { text: `Reload of ${results.length} idle session(s) on ${label}:\n${lines.join("\n")}`, isError: false };
  }
  const outcome: ReloadOutcome = data.outcome ?? { status: "refused", reason: data.error ?? "no reason given" };
  return { text: `"${label}": ${describeOutcome(outcome)}`, isError: outcome.status === "refused" };
}
