import assert from "node:assert/strict";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { buildSessionContext, SessionManager, type ExtensionAPI, type ExtensionContext, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { listChildren } from "../../lib/children.ts";
import { continuityId } from "../../lib/fresh.ts";
import { stashChanged, stashStack } from "../../lib/stash-store.ts";

type Source = ExtensionContext["sessionManager"];
const snapshots = new Set(["session-icon", "skill-mode", "meeting-watch", "pi-update-available"]);

function cleanup(path: string) {
  try {
    rmSync(path, { force: true });
  } catch (err) {
    console.warn(`/fresh could not remove ${path}:`, err);
  }
}

function liveBranch(branch: SessionEntry[]): SessionEntry[] {
  const checkpoint = branch.findLast(e => e.type === "compaction");
  if (!checkpoint) throw new Error("Run /compact first; without a summary there is no history to trim.");
  const cut = branch.findIndex(e => e.id === checkpoint.firstKeptEntryId);
  if (cut < 0 || cut > branch.indexOf(checkpoint)) throw new Error("Invalid compaction boundary; run /compact again.");

  // Settings can predate the entire kept range. An assistant also selects
  // a model in pi, but carrying that message itself would retain old history.
  const prefix = new Map<string, SessionEntry>();
  for (let i = 0; i < cut; i++) {
    const e = branch[i]!;
    if (e.type === "thinking_level_change" || e.type === "model_change") prefix.set(e.type, e);
    if (e.type === "message" && e.message.role === "assistant") {
      prefix.set("model_change", { type: "model_change", id: e.id, parentId: null, timestamp: e.timestamp,
        provider: e.message.provider, modelId: e.message.model });
    }
    if (e.type === "custom" && snapshots.has(e.customType)) prefix.set(e.customType, e);
  }
  // An older compaction can itself be the first kept entry.
  const kept = branch.slice(cut);
  const ids = new Set(kept.map(e => e.id));
  return [...prefix.values(), ...kept.filter(e => e.type !== "label" || ids.has(e.targetId))];
}

// Materialize before switching: newSession.setup runs AFTER runtime creation,
// too late to restore the model and tools. Re-appending also regenerates IDs,
// timestamps and the compaction's system snapshot. Keep the native JSONL shape
// and order (kept messages BEFORE the checkpoint), changing only parent links.
export function prepareFresh(sm: Source): string {
  const parentSession = sm.getSessionFile();
  if (!parentSession) throw new Error("/fresh needs a saved session.");
  const entries = liveBranch(sm.getBranch());
  const dest = SessionManager.create(sm.getCwd(), sm.getSessionDir());
  const path = dest.getSessionFile()!;
  const header = { ...dest.getHeader(), parentSession, freshRoot: continuityId(sm) };
  mkdirSync(sm.getSessionDir(), { recursive: true });
  const tmp = path + ".tmp";
  const fd = openSync(tmp, "wx", 0o600);
  let published = false;
  try {
    try {
      writeFileSync(fd, JSON.stringify(header) + "\n");
      let parentId: string | null = null;
      for (const entry of entries) {
        writeFileSync(fd, JSON.stringify({ ...entry, parentId }) + "\n");
        parentId = entry.id;
      }
      // Stage file-wide names and labels before making the session discoverable.
      dest.setSessionFile(tmp);
      const name = sm.getSessionName();
      if (dest.getSessionName() !== name) dest.appendSessionInfo(name ?? "");
      for (const e of entries) {
        // A synthetic model change is not the discarded assistant's bookmark.
        if (e.type === "model_change" && sm.getEntry(e.id)?.type === "message") continue;
        const label = sm.getLabel(e.id);
        if (dest.getLabel(e.id) !== label) dest.appendLabelChange(e.id, label);
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    // The read-only extension API omits SessionManager.buildSessionContext.
    const expected = buildSessionContext(sm.getEntries(), sm.getLeafId());
    const actual = SessionManager.open(tmp, sm.getSessionDir()).buildSessionContext();
    try {
      // Live messages and rebuilt context can each add undefined optional fields.
      assert.deepEqual(JSON.parse(JSON.stringify(actual)), JSON.parse(JSON.stringify(expected)));
    } catch {
      throw new Error("/fresh context verification failed; refusing to switch.");
    }
    renameSync(tmp, path);
    published = true;
    const dir = openSync(sm.getSessionDir(), "r");
    try {
      fsyncSync(dir);
    } finally {
      closeSync(dir);
    }
    return path;
  } catch (err) {
    cleanup(published ? path : tmp);
    throw err;
  }
}

function blockers(pi: ExtensionAPI, sessionId: string): string[] {
  const reasons: string[] = [];
  for (const child of listChildren(sessionId)) {
    if (child.state === "running") reasons.push(`Subagent ${child.id}: ${child.title}`);
  }
  pi.events.emit("fresh:check", { block: (reason: string) => reasons.push(reason) });
  pi.events.emit("bg:list", { includeQuiet: true, reply: (jobs: { id: string; name: string; endedAt?: number }[]) => {
    for (const j of jobs) if (j.endedAt == null) reasons.push(`Job ${j.id}: ${j.name} (wait or stop in /bg)`);
  } });
  pi.events.emit("scheduler:list", { reply: (tasks: { id: string; name: string }[]) => {
    for (const t of tasks) reasons.push(`Timer ${t.id}: ${t.name} (/loop cancel ${t.id})`);
  } });
  return reasons;
}

function stats(sm: Source): string {
  return `${statSync(sm.getSessionFile()!).size} bytes, ${sm.getEntries().length} entries`;
}

export default function fresh(pi: ExtensionAPI) {
  // Ownership passes at teardown, before runtime creation, rebind and withSession.
  const pending = new Set<string>();
  pi.on("session_shutdown", event => {
    if (event.targetSessionFile) pending.delete(event.targetSessionFile);
  });
  pi.registerCommand("fresh", {
    description: "Continue the current compacted context in a smaller session file",
    async handler(_args, ctx) {
      await ctx.waitForIdle();
      const sm = ctx.sessionManager;
      const oldId = sm.getSessionId();
      const reasons = blockers(pi, oldId);
      if (reasons.length) return ctx.ui.notify(`/fresh blocked:\n${reasons.join("\n")}`, "warning");
      let before: string, path: string;
      try {
        const file = sm.getSessionFile();
        if (!file || !existsSync(file)) throw new Error("/fresh needs a saved session. Run /compact first.");
        before = stats(sm);
        path = prepareFresh(sm);
      } catch (err) {
        return ctx.ui.notify(String(err), "error");
      }
      pending.add(path);
      try {
        const result = await ctx.switchSession(path, {
          async withSession(next) {
            pending.delete(path);
            const id = next.sessionManager.getSessionId();
            const drafts = stashStack(oldId);
            if (drafts.length) {
              stashStack(id).push(...drafts.map(d => ({ ...d })));
              stashChanged(id);
            }
            next.ui.notify(`/fresh: ${before} -> ${stats(next.sessionManager)}`, "info");
          },
        });
        if (!result.cancelled) pending.delete(path);
      } finally {
        if (pending.delete(path)) cleanup(path);
      }
    },
  });
}
