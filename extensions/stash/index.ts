/**
 * Message stash — Claude Code-style ctrl+s, plus /stash manager.
 *
 * Parks the editor draft on a LIFO stack and restores it on empty ctrl+s. After
 * the next message typed here, the newest draft stashed here comes back too; one
 * from the phone never does, and neither does a message from anywhere else bring
 * one back. The stack is lib/stash-store.ts's: shared with every device, kept
 * across /reload, a crash and a restart, and never in model context.
 *
 * /stash opens the stack in a panel (same pattern as /bg): top entry restores
 * first. j/k (or arrows) select, J/K move the entry (reorder = rearrange
 * restore priority), enter restores one into the editor, e edits the selected
 * stash raw in $EDITOR and returns to the list (escaping the edit does too),
 * d drops it, esc closes. Reorders and deletes apply immediately; only
 * restore, empty, or esc leaves the manager. Clicking the stashed bar above
 * the editor opens the manager too (same click-only pattern as the
 * next-steps chips, so transcript drag-select keeps working).
 *
 * Mid-turn safe: the command is local UI + the stash store only. Extension
 * commands bypass the input queue, so /stash opens immediately even while the
 * agent is working. Restore parks text in the editor as a draft and never
 * steers or interrupts the run.
 *
 * @replaces npm:@nicknisi/pi-stash
 * Do not load both — they both bind ctrl+s.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import {
  adoptStash, announceStash, damagedStash, editStash, onStashChange, pushStash, shiftStash, stashStack, swapStash, sweepStash, takeOwn, takeStash, TERMINAL,
  type StashEntry,
} from "../../lib/stash-store.ts";

const WIDGET_KEY = "message-stash";
/** Full-text preview lines for the selected stash in the panel. */
const PREVIEW_LINES = 8;
/** How often a pi that stays open deletes taken text past its week. */
const SWEEP_MS = 86_400_000;

type Stack = readonly Readonly<StashEntry>[];

/** The session's stack (lib/stash-store.ts: shared with botsun-owner, survives a restart). */
function stackFor(ctx: ExtensionContext): Stack {
  return stashStack(ctx.sessionManager.getSessionId());
}

/** Runs a change to the stash; one the store refuses is said, and false: nothing was changed. */
function attempt(ctx: ExtensionContext, change: () => void): boolean {
  try {
    change();
    return true;
  } catch (err) {
    ctx.ui.notify(`Stash: ${err instanceof Error ? err.message : err}`, "error");
    return false;
  }
}

function age(ts: number): string {
  const seconds = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

type StashAction = { action: "restore" | "edit"; id: string };

interface PanelDeps {
  tui: { requestRender(): void };
  theme: { fg(color: string, text: string): string };
  getStack: () => Stack;
  shift: (id: string, by: 1 | -1) => void;
  drop: (id: string) => void;
  done: (result: StashAction | undefined) => void;
}

/**
 * Stash panel: list view with full-text preview of the selection.
 * Selection is tracked by entry id so deletes/moves never strand it on the
 * wrong row. Rows show newest (restores-first) at the top.
 */
class StashPanel {
  private selectedId: string | undefined;
  // Declared field rather than a constructor parameter property: the shared
  // tsconfig sets erasableSyntaxOnly, so extensions stay importable by plain
  // Node in strip-only mode.
  private readonly deps: PanelDeps;

  constructor(deps: PanelDeps) {
    this.deps = deps;
  }

  /** Newest first: rows[0] is what the next ctrl+s would restore. */
  private ordered(): Readonly<StashEntry>[] {
    return [...this.deps.getStack()].reverse();
  }

  private current(): Readonly<StashEntry> | undefined {
    const rows = this.ordered();
    return rows.find((entry) => entry.id === this.selectedId) ?? rows[0];
  }

  private moveSelection(delta: number): void {
    const rows = this.ordered();
    if (rows.length === 0) return;
    const index = Math.max(
      0,
      rows.findIndex((entry) => entry.id === this.selectedId),
    );
    const next = Math.max(0, Math.min(rows.length - 1, index + delta));
    this.selectedId = rows[next]?.id;
  }

  /**
   * Move the selected entry. direction -1 = up (restores sooner), +1 = down
   * (restores later). Rows are reversed vs the stack, so row-up is stack +1.
   */
  private moveEntry(direction: -1 | 1): void {
    const selected = this.current();
    if (selected) this.deps.shift(selected.id, direction === -1 ? 1 : -1);
  }

  private deleteSelected(): void {
    const selected = this.current();
    if (!selected) return;
    this.deps.drop(selected.id);
    if (this.deps.getStack().length === 0) this.deps.done(undefined);
  }

  handleInput(data: string): void {
    if (this.selectedId === undefined) this.selectedId = this.ordered()[0]?.id;

    if (matchesKey(data, "up") || data === "k") {
      this.moveSelection(-1);
    } else if (matchesKey(data, "down") || data === "j") {
      this.moveSelection(1);
    } else if (data === "K") {
      this.moveEntry(-1);
    } else if (data === "J") {
      this.moveEntry(1);
    } else if (matchesKey(data, "enter")) {
      const selected = this.current();
      if (selected) this.deps.done({ action: "restore", id: selected.id });
      return;
    } else if (data === "e") {
      const selected = this.current();
      if (selected) this.deps.done({ action: "edit", id: selected.id });
      return;
    } else if (data === "d" || data === "x") {
      this.deleteSelected();
    } else if (matchesKey(data, "escape") || data === "q") {
      this.deps.done(undefined);
      return;
    }
    this.deps.tui.requestRender();
  }

  invalidate(): void {
    // Nothing cached between renders.
  }

  render(width: number): string[] {
    const { theme } = this.deps;
    const rows = this.ordered();
    if (this.selectedId === undefined) this.selectedId = rows[0]?.id;
    const out = [
      truncateToWidth(theme.fg("accent", `Stash (${rows.length}) · top restores first`), width),
      "",
    ];

    rows.forEach((entry, n) => {
      const firstLine = (entry.text.split("\n")[0] ?? "").replace(/\s+/g, " ").trim();
      const lineCount = entry.text.split("\n").length;
      const meta = ` · ${age(entry.ts)} · ${lineCount} line${lineCount === 1 ? "" : "s"}`;
      const room = Math.max(10, width - visibleWidth(`${n + 1}${meta}`) - 4);
      const preview = truncateToWidth(firstLine, room);
      const row = `${n + 1} ${preview}${theme.fg("dim", meta)}`;
      out.push(
        entry.id === this.selectedId
          ? truncateToWidth(theme.fg("accent", `❯ ${row}`), width)
          : truncateToWidth(`  ${row}`, width),
      );
    });

    const selected = this.current();
    if (selected) {
      out.push("");
      out.push(truncateToWidth(theme.fg("dim", "Preview:"), width));
      const lines = selected.text.split("\n").slice(0, PREVIEW_LINES);
      for (const line of lines) out.push(truncateToWidth(`  ${line}`, width));
      const rest = selected.text.split("\n").length - lines.length;
      if (rest > 0) out.push(truncateToWidth(theme.fg("dim", `  … (+${rest} lines)`), width));
    }

    out.push("");
    out.push(
      truncateToWidth(
        theme.fg("dim", "j/k select · J/K move · enter restore · e edit · d delete · esc close"),
        width,
      ),
    );
    return out;
  }
}

export default function stash(pi: ExtensionAPI) {
  // Latest TUI context, for widget clicks. The widget factory closes over the
  // ctx that showed it, but clicks arriving later use this instead so they
  // survive session_start rebinding (same pattern as next-steps/footer).
  let liveCtx: ExtensionContext | undefined;
  // Re-entrancy guard: a click while the manager is already open is swallowed.
  let managerOpen = false;

  let sweeping: ReturnType<typeof setInterval> | undefined;

  // A change made elsewhere (the phone): redraw only. Subscribed per session_start.
  let stopListening: (() => void) | undefined;
  const listen = () => {
    stopListening?.();
    stopListening = onStashChange((sessionId) => {
      const live = liveCtx;
      try {
        if (live?.hasUI && live.sessionManager.getSessionId() === sessionId) renderWidget(live, stackFor(live));
      } catch {}
    });
  };

  const renderWidget = (ctx: ExtensionContext, stack: Stack) => {
    if (!ctx.hasUI) return;
    liveCtx = ctx;
    if (stack.length === 0) {
      ctx.ui.setWidget(WIDGET_KEY, undefined);
      return;
    }
    const latest = stack[stack.length - 1]!;
    const firstLine = latest.text.split("\n")[0] ?? "";
    const preview =
      firstLine.length > 60 ? `${firstLine.slice(0, 60)}…` : firstLine;
    const countText = stack.length > 1 ? ` (+${stack.length - 1} more)` : "";
    ctx.ui.setWidget(WIDGET_KEY, (_tui, theme) => {
      // Click zone, recomputed every render from the unstyled widths (same
      // pattern as next-steps/footer chips).
      let end = 0;
      return {
        invalidate() {},
        render(width: number): string[] {
          if (width <= 0) return [];
          const prefix = "⧉ stashed: ";
          const body = `${preview}${countText}`;
          const hint = " · click or /stash";
          end = visibleWidth(prefix) + visibleWidth(body) + visibleWidth(hint);
          return [
            truncateToWidth(
              `${theme.fg("accent", prefix)}${theme.fg("muted", body)}${theme.fg("dim", hint)}`,
              width,
            ),
          ];
        },
        handleMouse(event: { type: string; button: string; x: number }) {
          if (event.type !== "click" || event.button !== "left") return undefined;
          if (event.x < 0 || event.x >= end) return undefined;
          const live = liveCtx;
          if (!live?.hasUI || managerOpen) return { handled: true };
          managerOpen = true;
          openManager(live)
            .catch((err: unknown) => {
              try {
                live.ui.notify(
                  `Stash: ${err instanceof Error ? err.message : err}`,
                  "error",
                );
              } catch {
                // session is gone; nothing to tell
              }
            })
            .finally(() => {
              managerOpen = false;
            });
          return { handled: true };
        },
      };
    });
  };

  const openManager = async (ctx: ExtensionContext): Promise<void> => {
    const sessionId = ctx.sessionManager.getSessionId();
    // Loop: editing (or escaping an edit) returns to the list. Only
    // restore, empty, or esc leaves the manager. The stack is looked up again
    // after every wait: another device may have changed it meanwhile.
    for (;;) {
      if (stackFor(ctx).length === 0) {
        renderWidget(ctx, []);
        return;
      }
      const result = await ctx.ui.custom<StashAction | undefined>(
        (tui, theme, _keybindings, done) =>
          new StashPanel({
            tui: tui as unknown as PanelDeps["tui"],
            theme,
            getStack: () => stackFor(ctx),
            shift: (id, by) => attempt(ctx, () => shiftStash(sessionId, id, by)),
            drop: (id) => attempt(ctx, () => takeStash(sessionId, id)),
            done: (value) => done(value),
          }) as never,
      );

      if (result === undefined) {
        const left = stackFor(ctx);
        renderWidget(ctx, left);
        if (left.length === 0) ctx.ui.notify("All stashes deleted.", "info");
        return;
      }

      if (result.action === "restore") {
        // Swap, don't clobber: the current draft is parked on the stack in the same step.
        let entry: StashEntry | null = null;
        if (!attempt(ctx, () => { entry = swapStash(sessionId, result.id, ctx.ui.getEditorText(), TERMINAL); })) return;
        if (!entry) {
          ctx.ui.notify("That stash is already gone.", "warning");
          return;
        }
        ctx.ui.setEditorText((entry as StashEntry).text);
        renderWidget(ctx, stackFor(ctx));
        return;
      }

      const entry = stackFor(ctx).find((item) => item.id === result.id);
      if (!entry) {
        continue; // gone (shouldn't happen); back to the list
      }
      // An edit the store refuses opens again as he left it, so it isn't lost.
      let edited: string | undefined = entry.text;
      do {
        edited = await ctx.ui.editor("Edit stash", edited);
      } while (
        edited !== undefined &&
        !attempt(ctx, () => {
          if (edited!.trim().length === 0) takeStash(sessionId, entry.id);
          else editStash(sessionId, entry.id, edited!, TERMINAL);
        })
      );
      if (edited === undefined) {
        continue; // escaped the edit; back to the list
      }
      if (edited.trim().length === 0) {
        const left = stackFor(ctx);
        renderWidget(ctx, left);
        if (left.length === 0) {
          ctx.ui.notify("All stashes deleted.", "info");
          return;
        }
        ctx.ui.notify("Stash deleted.", "info");
        continue;
      }
      renderWidget(ctx, stackFor(ctx));
      // saved; back to the list
    }
  };

  pi.on("session_start", async (_event, ctx) => {
    listen();
    const sessionId = ctx.sessionManager.getSessionId();
    // Saves only what an older version kept in memory: the file may have moved on in another pi.
    attempt(ctx, () => adoptStash(sessionId));
    renderWidget(ctx, stackFor(ctx));
    announceStash(sessionId);
    sweepStash();
    const bad = damagedStash(sessionId);
    if (bad.length) ctx.ui.notify(`Stash: this session's file was damaged. It is kept, until you delete it, at ${bad.join(" and ")}`, "warning");
    clearInterval(sweeping);
    sweeping = setInterval(sweepStash, SWEEP_MS);
    sweeping.unref();
  });

  pi.registerShortcut("ctrl+s", {
    description: "Stash / restore the typed message",
    handler: async (ctx) => {
      if (!ctx.hasUI) return;
      const sessionId = ctx.sessionManager.getSessionId();
      const text = ctx.ui.getEditorText();
      if (text.trim().length > 0) {
        if (attempt(ctx, () => pushStash(sessionId, text, TERMINAL))) ctx.ui.setEditorText("");
      } else {
        const top = stackFor(ctx).at(-1);
        attempt(ctx, () => {
          const entry = top && takeStash(sessionId, top.id);
          if (entry) ctx.ui.setEditorText(entry.text);
        });
      }
      renderWidget(ctx, stackFor(ctx));
    },
  });

  pi.registerCommand("stash", {
    description: "List, reorder, restore, or edit stashed prompts",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI || ctx.mode !== "tui") {
        ctx.ui.notify("stash needs the interactive TUI.", "error");
        return;
      }
      if (stackFor(ctx).length === 0) {
        ctx.ui.notify("No stashed messages — type something and hit ctrl+s to stash it.", "info");
        return;
      }
      await openManager(ctx);
    },
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    stopListening?.();
    stopListening = undefined;
    clearInterval(sweeping);
    if (ctx.hasUI) ctx.ui.setWidget(WIDGET_KEY, undefined);
  });

  // After a message typed here is submitted, the newest draft stashed here comes
  // back into the now-empty editor (mirrors Claude Code's behavior). A message
  // from the phone, another agent or a job brings nothing back, and a draft
  // stashed on a device waits for that device.
  const autoRestore = (ctx: ExtensionContext) => {
    if (!ctx.hasUI || ctx.ui.getEditorText().trim().length > 0) return;
    attempt(ctx, () => {
      const entry = takeOwn(ctx.sessionManager.getSessionId(), TERMINAL);
      if (entry) ctx.ui.setEditorText(entry.text);
    });
    renderWidget(ctx, stackFor(ctx));
  };
  let typedHere = false;
  pi.on("input", async (event, ctx) => {
    const typed = event.source === "interactive";
    typedHere = typed && !event.streamingBehavior;
    // A steer starts no run of its own.
    if (typed && event.streamingBehavior) autoRestore(ctx);
  });
  pi.on("before_agent_start", async (_event, ctx) => {
    if (!typedHere) return;
    typedHere = false;
    autoRestore(ctx);
  });
}
