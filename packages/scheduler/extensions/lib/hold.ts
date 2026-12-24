/**
 * Whether this chat is waiting for its owner's first message.
 *
 * A chat opened by a timer wake sends only the timer it was opened for.
 * Everything else that would start a turn waits, and an extension with
 * something to report (bg) asks here right before it does.
 */

import { TIMER_WAKE_ID_ENV } from "./timer-wake-state.ts";

export const HELD_EVENT = "scheduler:held";
export const RELEASED_EVENT = "scheduler:released";

interface Events {
  emit?(channel: string, data: unknown): void;
}

/** The scheduler's answer. Without one, a pi started by a wake counts as held. */
export function chatHeld(events: Events | undefined): boolean {
  let held: boolean | undefined;
  events?.emit?.(HELD_EVENT, {
    reply: (answer: unknown) => {
      if (typeof answer === "boolean") held = answer;
    },
  });
  return held ?? process.env[TIMER_WAKE_ID_ENV] !== undefined;
}
