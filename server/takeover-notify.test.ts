import { describe, expect, it } from "vitest";

import { notifyTakeoverOnce } from "./takeover-notify.ts";
import type { Notification } from "./notify.ts";
import type { TakeoverCardData } from "../shared/wire.ts";

const card = (over: Partial<TakeoverCardData> = {}): TakeoverCardData => ({
  kind: "browser_takeover",
  sessionId: "session-1",
  generation: 1,
  title: "example.com",
  status: "pending",
  expiresAt: "2026-01-01T00:10:00.000Z",
  ...over,
});

const bot = {
  id: "22222222-2222-4222-8222-222222222222",
  name: "Scout",
  threadId: "33333333-3333-4333-8333-333333333333",
  notifications: true,
};

function harness(initial: TakeoverCardData, notifications = true) {
  const sent: Notification[] = [];
  let current = initial;
  const result = notifyTakeoverOnce(
    {
      notify: (notification) => { if (notification) sent.push(notification); },
      patch: (_threadId, _messageId, next) => { current = next; },
      now: () => 1_000,
    },
    {
      bot: { ...bot, notifications },
      threadId: bot.threadId,
      messageId: "m1",
      card: initial,
    },
  );
  return { result, sent, card: () => current };
}

describe("takeover notification", () => {
  it("emits once and stamps the card", () => {
    const run = harness(card({ reason: "Cloudflare wants a person" }));
    expect(run.result).toBe(true);
    expect(run.sent).toHaveLength(1);
    expect(run.sent[0]).toMatchObject({
      kind: "takeover",
      botId: bot.id,
      threadId: bot.threadId,
      title: "Scout needs your hands",
      body: "Cloudflare wants a person",
    });
    expect(run.card().notifiedAt).toBe(new Date(1_000).toISOString());
  });

  it("falls back to the host when the agent gave no reason", () => {
    const run = harness(card());
    expect(run.sent[0]?.body).toBe("example.com");
  });

  it("does not emit twice for the same card", () => {
    const notified = card({ notifiedAt: new Date(0).toISOString() });
    const run = harness(notified);
    expect(run.result).toBe(false);
    expect(run.sent).toHaveLength(0);
    expect(run.card()).toBe(notified);
  });

  it("stamps the card even when the person muted the bot", () => {
    const run = harness(card(), false);
    expect(run.result).toBe(false);
    expect(run.sent).toHaveLength(0);
    expect(run.card().notifiedAt).toBeTruthy();
  });
});
