/**
 * Which other hosts this session can reach, and how.
 *
 * Read from `$XDG_CONFIG_HOME/pi-agent-link/hosts.json` (usually
 * `~/.config/pi-agent-link/hosts.json`), or the file named by
 * `PI_AGENT_LINK_HOSTS`. No file means local only. The file is re-read when its
 * mtime or size changes, so an edit takes effect without a restart.
 *
 * Node built-ins only, like claude-protocol.ts, so the relay and the tests can
 * use it too.
 */

import { readFileSync, statSync } from "node:fs";
import { hostname } from "node:os";
import path from "node:path";
import { HOME } from "./claude-protocol.ts";

export interface HostConfig {
  /** The ssh target or Host alias: `user@host.example.com`, inside an ssh config block. */
  ssh: string;
  /** How to run the relay there; defaults to `pi-agent-link-relay` on its PATH. */
  pi?: string;
}

export interface HostsConfig {
  /** This host's own name, as other hosts see it in `name@host`. */
  self: string;
  hosts: Record<string, HostConfig>;
}

/** Lowercase, starts with a letter or digit, letters, digits and dashes, at most 32. */
export const HOST_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;

export class HostsConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HostsConfigError";
  }
}

export function hostsFile(): string {
  if (process.env.PI_AGENT_LINK_HOSTS) return process.env.PI_AGENT_LINK_HOSTS;
  const base = process.env.XDG_CONFIG_HOME || path.join(HOME, ".config");
  return path.join(base, "pi-agent-link", "hosts.json");
}

/** The short hostname, made to fit HOST_NAME: `Devbox.local` is `devbox`. */
export function defaultSelfName(host = hostname()): string {
  const short = (host.toLowerCase().split(".")[0] ?? "").replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32);
  return HOST_NAME.test(short) ? short : "localhost";
}

function parseHosts(text: string, file: string): HostsConfig {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch (e) {
    throw new HostsConfigError(`${file} is not valid JSON: ${(e as Error).message}`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new HostsConfigError(`${file}: want a JSON object with "hosts" (and optionally "self")`);
  }
  const o = raw as Record<string, unknown>;
  if (!o.hosts || typeof o.hosts !== "object" || Array.isArray(o.hosts)) {
    throw new HostsConfigError(`${file}: "hosts" must be an object of host names to { "ssh": ... }`);
  }
  const hosts: Record<string, HostConfig> = {};
  for (const [name, value] of Object.entries(o.hosts as Record<string, unknown>)) {
    if (!HOST_NAME.test(name)) {
      throw new HostsConfigError(`${file}: "${name}" is not a valid host name (lowercase letters, digits and dashes, up to 32 characters)`);
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new HostsConfigError(`${file}: host "${name}" must be an object with an "ssh" target`);
    }
    const entry = value as Record<string, unknown>;
    if (typeof entry.ssh !== "string" || !entry.ssh.trim()) {
      throw new HostsConfigError(`${file}: host "${name}" needs an "ssh" target (user@host or an ssh Host alias)`);
    }
    if (entry.pi !== undefined && (typeof entry.pi !== "string" || !entry.pi.trim())) {
      throw new HostsConfigError(`${file}: host "${name}" has an empty "pi" command`);
    }
    hosts[name] = { ssh: entry.ssh.trim(), ...(typeof entry.pi === "string" && { pi: entry.pi.trim() }) };
  }
  const self = o.self ?? defaultSelfName();
  if (typeof self !== "string" || !HOST_NAME.test(self)) {
    throw new HostsConfigError(`${file}: "self" must be a host name (lowercase letters, digits and dashes, up to 32 characters)`);
  }
  return { self, hosts };
}

let cached: { file: string; stamp: string; config: HostsConfig } | undefined;

/** The configured hosts; throws HostsConfigError on a bad file. */
export function loadHosts(file = hostsFile()): HostsConfig {
  let stamp = "missing";
  try {
    const st = statSync(file);
    stamp = `${st.mtimeMs}:${st.size}`;
  } catch { /* no file: local only */ }
  if (cached && cached.file === file && cached.stamp === stamp) return cached.config;
  const config = stamp === "missing"
    ? { self: defaultSelfName(), hosts: {} }
    : parseHosts(readFileSync(file, "utf8"), file);
  cached = { file, stamp, config };
  return config;
}

export interface RemoteTarget {
  /** The session name on its own host, or "*idle". */
  name: string;
  host: string;
}

/** `triage@devbox` splits; a bare local name, or a tail that isn't a host name, doesn't. */
export function splitRemote(to: string): RemoteTarget | undefined {
  const at = to.lastIndexOf("@");
  if (at <= 0) return undefined;
  const host = to.slice(at + 1);
  if (!HOST_NAME.test(host)) return undefined;
  const name = to.slice(0, at).trim();
  return name ? { name, host } : undefined;
}

/** How a remote session is addressed and listed. */
export function remoteLabel(name: string, host: string): string {
  return `${name}@${host}`;
}
