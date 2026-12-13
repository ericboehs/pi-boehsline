import { closeSync, openSync, readSync, statSync } from "node:fs";
import type { ExtensionContext, SessionHeader } from "@earendil-works/pi-coding-agent";

type Header = SessionHeader & { freshRoot?: unknown };

// Ancestors can be hundreds of MB. Only inspect their first JSONL line.
function parentHeader(path: string): Header | undefined {
  if (!statSync(path).isFile()) return;
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(64 * 1024);
    const bytes = readSync(fd, buffer, 0, buffer.length, 0);
    const line = buffer.toString("utf8", 0, bytes).split("\n", 1)[0]!;
    const header = JSON.parse(line) as Header;
    if (header.type === "session" && typeof header.id === "string") return header;
  } finally {
    closeSync(fd);
  }
}

// Only /fresh shares a canvas and todo identity. Ordinary forks, clones and
// /new (even with a parentSession) must start independently.
export function continuityId(sm: ExtensionContext["sessionManager"]): string {
  const id = sm.getSessionId();
  const header = sm.getHeader?.() as Header | null;
  const root = header?.freshRoot;
  if (typeof root !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(root)) return id;
  const seen = new Set([id]);
  let path = header?.parentSession;
  try {
    while (typeof path === "string") {
      const parent = parentHeader(path);
      if (!parent || seen.has(parent.id)) return id;
      if (parent.id === root) return root;
      if (parent.freshRoot !== root) return id;
      seen.add(parent.id);
      path = parent.parentSession;
    }
  } catch {
    // Missing, unreadable or malformed ancestor: use this session's own ID.
  }
  return id;
}
