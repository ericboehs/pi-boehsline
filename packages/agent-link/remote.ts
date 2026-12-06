/**
 * The local half of a cross-host link: one `ssh` exec per call.
 *
 * `ssh -o BatchMode=yes -o ConnectTimeout=3 <target> <relay> <verb>` with the
 * JSON argument on stdin. There is no daemon and no tunnel on either side, and
 * nothing is ever handed to a shell: the argv is an array, so a session name
 * with spaces, quotes or a `;` stays one argument, and the payload travels on
 * stdin where no shell can see it.
 *
 * Node built-ins only, like claude-protocol.ts.
 */

import { spawn } from "node:child_process";
import { ASK_TIMEOUT_MS } from "./claude-protocol.ts";
import { CONVERSATION_WAIT_MS, describeSend, type Outcome } from "./delivery.ts";
import { describeOutcome, type ReloadOutcome } from "./reload.ts";
import type { HostConfig, HostsConfig } from "./hosts.ts";

/** Options every call carries: no password prompt, and a connect that doesn't hang. */
export const SSH_OPTS = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=3"];
/** What to run on the other host unless the config names something else. */
export const RELAY_COMMAND = "pi-agent-link-relay";
/** `PI_AGENT_LINK_SSH` swaps the binary (the tests run a fake one). */
export const sshBinary = (): string => process.env.PI_AGENT_LINK_SSH || "ssh";
/** `list` asks every host in parallel; one that is down costs this much. */
export const LIST_TIMEOUT_MS = 3000;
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
  parent?: string;
  printMode?: boolean;
}

export interface RemoteCall { ok: boolean; data?: any; error?: string; }

/** The argv for one call: ssh, its options, the target, the relay, the verb. */
export function sshCommand(host: HostConfig, verb: string): string[] {
  return [sshBinary(), ...SSH_OPTS, host.ssh, host.pi || RELAY_COMMAND, verb];
}

export interface ExecOutcome {
  stdout: string;
  stderr: string;
  code: number | null;
  timedOut: boolean;
  failed?: string;
}

/** Run a program with `payload` on stdin, killing it at `timeoutMs`. */
export function execWithStdin(argv: string[], payload: string, timeoutMs: number): Promise<ExecOutcome> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let child: ReturnType<typeof spawn>;
    const finish = (o: ExecOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(o);
    };
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
      finish({ stdout, stderr, code: null, timedOut: true });
    }, timeoutMs);
    try {
      child = spawn(argv[0]!, argv.slice(1), { stdio: ["pipe", "pipe", "pipe"] });
    } catch (e) {
      finish({ stdout, stderr, code: null, timedOut: false, failed: (e as Error).message });
      return;
    }
    child.stdout?.on("data", (d) => { stdout += String(d); });
    child.stderr?.on("data", (d) => { stderr += String(d); });
    child.on("error", (e) => finish({ stdout, stderr, code: null, timedOut: false, failed: e.message }));
    child.on("close", (code) => finish({ stdout, stderr, code, timedOut: false }));
    child.stdin?.on("error", () => { /* the child may exit without reading it */ });
    child.stdin?.end(payload);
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
export async function callHost(host: HostConfig, verb: string, args: object | undefined, timeoutMs: number): Promise<RemoteCall> {
  const r = await execWithStdin(sshCommand(host, verb), args ? JSON.stringify(args) : "", timeoutMs);
  if (r.timedOut) return { ok: false, error: `timed out after ${Math.round(timeoutMs / 1000)}s` };
  if (r.failed) return { ok: false, error: shortReason(r.failed) || "could not run ssh" };
  const data = parseAnswer(r.stdout);
  if (r.code !== 0) return { ok: false, error: shortReason(String(data?.error ?? r.stderr ?? "")) || `exit ${r.code}` };
  if (!data) return { ok: false, error: shortReason(r.stderr) || "the relay printed no JSON answer" };
  if (data.ok !== true) return { ok: false, error: shortReason(String(data.error ?? "")) || "the relay refused" };
  return { ok: true, data };
}

export interface HostOffline { host: string; reason: string; }

export interface RemoteListing { sessions: RemoteSession[]; offline: HostOffline[]; }

/** Every configured host at once, merged; an unreachable one becomes a line. */
export async function listHosts(config: HostsConfig, opts: { timeoutMs?: number } = {}): Promise<RemoteListing> {
  const timeoutMs = opts.timeoutMs ?? LIST_TIMEOUT_MS;
  const hosts = Object.keys(config.hosts).sort();
  const answers = await Promise.all(hosts.map(async (host) => ({
    host,
    res: await callHost(config.hosts[host]!, "list", undefined, timeoutMs),
  })));
  const sessions: RemoteSession[] = [];
  const offline: HostOffline[] = [];
  for (const { host, res } of answers) {
    if (!res.ok) { offline.push({ host, reason: res.error || "unreachable" }); continue; }
    const rows = Array.isArray(res.data.sessions) ? res.data.sessions : [];
    for (const row of rows) {
      sessions.push({
        name: String(row.name ?? ""), host, cwd: String(row.cwd ?? "?"), status: String(row.status ?? "unknown"),
        ...(typeof row.pid === "number" && { pid: row.pid }),
        ...(typeof row.entrypoint === "string" && { entrypoint: row.entrypoint }),
        ...(row.subagent === true && { subagent: true }),
        ...(typeof row.parent === "string" && { parent: row.parent }),
        ...(row.printMode === true && { printMode: true }),
      });
    }
  }
  return { sessions, offline };
}

export const offlineLine = (o: HostOffline): string => `${o.host}: offline (${o.reason})`;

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
