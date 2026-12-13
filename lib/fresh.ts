import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

// Only /fresh shares a canvas and todo identity. Ordinary forks, clones and
// /new (even with a parentSession) must start independently.
export function continuityId(sm: ExtensionContext["sessionManager"]): string {
  const id = sm.getSessionId();
  const header = sm.getHeader?.() as { freshRoot?: unknown } | null;
  const root = header?.freshRoot;
  return typeof root === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(root) ? root : id;
}
