export const NEEDS_KINDS = ["decision", "blocked", "deadline", "ready", "asked", "failed"] as const;
export type NeedsKind = (typeof NEEDS_KINDS)[number];

export const NEEDS_CARD_TIMEOUT_MS = 2_000;

let lastCardAt = 0;

export function needsCardId(now = Date.now()): string {
  let at = Math.floor(now);
  if (at <= lastCardAt) at = lastCardAt + 1;
  lastCardAt = at;
  return `needs-${at.toString(36)}`;
}

export type NeedsCardInput = {
  kind: string;
  text: string;
  detail?: string;
  replies?: string[];
};

export type NeedsCardResult = { id: string; replaced?: string[] };

export function needsCardBody(input: Pick<NeedsCardInput, "text" | "detail" | "replies">): string {
  return JSON.stringify({
    question: input.text,
    ...(input.detail ? { caption: input.detail } : {}),
    options: (input.replies ?? []).map((reply) => ({ label: reply, pick: reply })),
  });
}

export function postNeedsCard(
  pi: { events?: { emit?: (channel: string, payload: unknown) => void } },
  ctx: unknown,
  input: NeedsCardInput,
  opts: { timeoutMs?: number } = {},
): Promise<NeedsCardResult | null> {
  if (typeof pi?.events?.emit !== "function") return Promise.resolve(null);
  const id = needsCardId();
  const params = {
    id,
    title: input.text,
    kind: "options",
    needs: input.kind,
    thread: true,
    body: needsCardBody(input),
  };
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: NeedsCardResult | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), opts.timeoutMs ?? NEEDS_CARD_TIMEOUT_MS);
    try {
      pi.events!.emit!("canvas:put", {
        params,
        ctx,
        reply: (error?: unknown, result?: unknown) => {
          if (error) return finish(null);
          const r = result as { details?: { id?: unknown; replaced?: unknown }; id?: unknown } | undefined;
          const card = typeof r?.details?.id === "string" ? r.details.id : typeof r?.id === "string" ? r.id : "";
          if (!card) return finish(null);
          const replaced = Array.isArray(r?.details?.replaced)
            ? r!.details!.replaced!.filter((title): title is string => typeof title === "string")
            : [];
          finish({ id: card, ...(replaced.length ? { replaced } : {}) });
        },
      });
    } catch {
      finish(null);
    }
  });
}
