import type { UsageWindowSnapshot } from "../../lib/usage-snapshot.ts";

// Flight records may be raw, or split across JSON strings in Next's script tags.
function flightText(page: string): string {
  const pieces: string[] = [];
  for (const match of page.matchAll(/self\.__next_f\.push\(\[\s*1\s*,\s*("(?:[^"\\]|\\.)*")\s*\]\)/g)) {
    try { pieces.push(JSON.parse(match[1]!)); } catch { /* ignore malformed chunks */ }
  }
  return pieces.length ? pieces.join("") : page;
}

// Only consume the object after planUsage, not the rest of the flight record.
function objectAt(text: string, start: number) {
  let depth = 0;
  let quoted = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (quoted && ch === "\\") i++;
    else if (ch === '"') quoted = !quoted;
    else if (!quoted && ch === "{") depth++;
    else if (!quoted && ch === "}" && --depth === 0) {
      try { return JSON.parse(text.slice(start, i + 1)); } catch { return; }
    }
  }
}

interface Meter { usedPercent?: number | string; resetsAtMs?: number }

/** Format a supplied Nexus page without retaining the page or unrelated props. */
export function nexusDisplay(page: string, now = Date.now()) {
  const text = flightText(page);
  for (const match of text.matchAll(/"planUsage"\s*:\s*(?=\{)/g)) {
    const plan = objectAt(text, match.index + match[0].length);
    if (!plan?.monthly) continue;
    const chips: string[] = [];
    const detail: string[] = [];
    const windows: UsageWindowSnapshot[] = [];
    function label(key: string): string | undefined {
      const literal = text.match(new RegExp(`"${key}"\\s*:\\s*("(?:[^"\\\\]|\\\\.)*")`))?.[1];
      if (!literal) return;
      try { return JSON.parse(literal).replace(/[\x00-\x1f\x7f-\x9f]/g, "").slice(0, 100); } catch { return; }
    }
    function add(meter: Meter, monthly: boolean) {
      const used = meter.usedPercent;
      const pct = used === "<1%" ? 0 : used;
      if (typeof pct !== "number" || !Number.isFinite(pct) || pct < 0) return false;
      const fill = used === "<1%" || (pct > 0 && pct < 1) ? "<1%" : `${Math.round(pct)}%`;
      const reset = meter.resetsAtMs;
      const date = typeof reset === "number" ? new Date(reset) : undefined;
      const iso = date && Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
      // Remaining time can select a column, but cannot tell us elapsed time.
      const short = reset !== undefined && reset > now && reset - now <= 6 * 3_600_000;
      const span = monthly ? "1M" : short ? "5H" : "session";
      const when = iso ?? (monthly ? label("monthlyResetLabel") : undefined);
      chips.push(`${span}: ${fill}`);
      detail.push(`${monthly ? "Monthly" : "Session"}: ${fill}${when ? ` · resets ${when}` : ""}`);
      windows.push({ label: span.toLowerCase(), percent: Math.min(100, Math.round(pct)), ...(iso ? { resets_at: iso } : {}) });
      return true;
    }
    if (plan.session) add(plan.session, false);
    if (!add(plan.monthly, true)) continue;
    const tier = label("planTierLabel");
    const end = label("planEndLabel");
    const credits = Number(text.match(/"creditsBalanceUsd"\s*:\s*(-?\d+(?:\.\d+)?)/)?.[1]);
    if (tier) detail.push(`Plan: ${tier}`);
    if (end) detail.push(`Plan end: ${end}`);
    if (Number.isFinite(credits)) detail.push(`Credits: $${credits.toFixed(2)}`);
    return { value: chips.join(" "), commandText: detail.join("\n"), windows };
  }
  throw new Error("cookie invalid or expired");
}
