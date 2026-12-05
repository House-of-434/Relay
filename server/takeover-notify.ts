/** The "needs your hands" notification for a browser handover.
 *
 * Kept pure and injected so the exactly-once rule is testable without the
 * 21k-line harness. The card's `notifiedAt` is the idempotency key: a retried
 * card creation, and a restart between persisting the card and emitting the
 * frame, both converge on one notification.
 */
import type { Notification } from "./notify.ts";
import { buildNotification } from "./notify.ts";
import type { NotifyBot } from "./notify.ts";
import type { TakeoverCardData } from "../shared/wire.ts";

export interface TakeoverNotifyInput {
  bot: NotifyBot;
  avatarUrl?: string;
  group?: { id: string; name: string };
  threadId: string;
  messageId: string;
  card: TakeoverCardData;
}

export interface TakeoverNotifyDeps {
  notify(notification: Notification | null): void;
  patch(threadId: string, messageId: string, card: TakeoverCardData): void;
  now?: () => number;
}

/** Emit once per card. Returns true when this call was the one that notified. */
export function notifyTakeoverOnce(deps: TakeoverNotifyDeps, input: TakeoverNotifyInput): boolean {
  if (input.card.notifiedAt) return false;
  const body = input.card.reason ?? input.card.title;
  const notification = buildNotification("takeover", input.bot, input.threadId, body, {
    ...(input.avatarUrl ? { avatarUrl: input.avatarUrl } : {}),
    ...(input.group ? { group: input.group } : {}),
  });
  deps.notify(notification);
  deps.patch(input.threadId, input.messageId, {
    ...input.card,
    notifiedAt: new Date((deps.now ?? Date.now)()).toISOString(),
  });
  return notification !== null;
}
