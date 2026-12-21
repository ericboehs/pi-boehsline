import type { UsageWindowSnapshot } from "../../lib/usage-snapshot.ts";

/** One window of `nexusPlanUsage`: `usedPercent` is a percent (0.678 is 0.678%),
 *  and proto3 JSON omits it at zero. `endTime` is the reset. */
interface PlanWindow { startTime?: unknown; endTime?: unknown; usedPercent?: unknown }
export interface NexusPlanUsage { monthly?: PlanWindow | null; rollingWindow?: PlanWindow | null; overageStatus?: unknown }

const SIX_HOURS_MS = 6 * 3_600_000;

function timeMs(value: unknown): number | undefined {
  if (typeof value !== "string" || value.length > 64) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

/** A short note for an overage status worth mentioning; none for ACTIVE or unset. */
export function nexusOverageNote(status: unknown): string | undefined {
  if (typeof status !== "string" || !/^[A-Z_]{1,64}$/.test(status)) return undefined;
  if (status === "OVERAGE_STATUS_ACTIVE" || status === "OVERAGE_STATUS_UNSPECIFIED") return undefined;
  const word = status.replace(/^OVERAGE_STATUS_/, "").toLowerCase().replace(/_/g, " ");
  return word === "disabled" ? "overage off" : `overage ${word}`;
}

/** Format a `nexusPlanUsage` body: rollingWindow is the 5h session, monthly the 1m window. */
export function nexusDisplay(body: NexusPlanUsage, now = Date.now()) {
  if (!body || typeof body !== "object" || !body.monthly || typeof body.monthly !== "object") {
    throw new Error("Nexus usage response had no monthly window");
  }
  const chips: string[] = [];
  const detail: string[] = [];
  const windows: UsageWindowSnapshot[] = [];
  function add(meter: PlanWindow, monthly: boolean) {
    const raw = meter.usedPercent ?? 0;
    const pct = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : raw;
    if (typeof pct !== "number" || !Number.isFinite(pct) || pct < 0) return false;
    const fill = pct > 0 && pct < 1 ? "<1%" : `${Math.round(pct)}%`;
    const reset = timeMs(meter.endTime);
    const start = timeMs(meter.startTime);
    const iso = reset !== undefined ? new Date(reset).toISOString() : undefined;
    // The window's own length says 5h; without a start, a reset within 6h does.
    const short = start !== undefined && reset !== undefined
      ? reset - start <= SIX_HOURS_MS
      : reset !== undefined && reset > now && reset - now <= SIX_HOURS_MS;
    const span = monthly ? "1M" : short ? "5H" : "session";
    chips.push(`${span}: ${fill}`);
    detail.push(`${monthly ? "Monthly" : "Session"}: ${fill}${iso ? ` · resets ${iso}` : ""}`);
    windows.push({ label: span.toLowerCase(), percent: Math.min(100, Math.round(pct)), ...(iso ? { resets_at: iso } : {}) });
    return true;
  }
  if (body.rollingWindow && typeof body.rollingWindow === "object") add(body.rollingWindow, false);
  if (!add(body.monthly, true)) throw new Error("Nexus usage response had no monthly window");
  const overage = nexusOverageNote(body.overageStatus);
  if (overage) {
    chips.push(`(${overage})`);
    detail.push(`Overage: ${overage.replace(/^overage /, "")}`);
  }
  return { value: chips.join(" "), commandText: detail.join("\n"), windows };
}
