import { mkdirSync, rmSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";

import { commandReceipt } from "./commands.ts";
import { DATA_DIR } from "./config.ts";
import { closeMessageDb } from "./message-db.ts";
import { claimSlackThreadOwner, hasRoutedSlackConversation, readSlackThreadOwner, recordSlackOrigin, reserveSlackThread, resolveSlackOrigin, slackArtifactCutoff, slackThreadId } from "./slack-routed.ts";
import { Store } from "./store.ts";
import type { ModelSelection } from "./contracts.ts";

const selection = (): ModelSelection => ({ instanceId: "claude", model: "claude-sonnet-5" });

function reserve(store: Store, botId: string, overrides: Partial<Parameters<typeof reserveSlackThread>[0]> = {}) {
  return reserveSlackThread({
    store,
    workBotId: botId,
    title: "Slack request",
    teamId: "T1",
    channelId: "C1",
    rootTs: "100.1",
    requestTs: "100.1",
    userId: "22222222-2222-4222-8222-222222222222",
    email: "bob@example.test",
    slackUserId: "U1",
    ...overrides,
  });
}

describe("Slack routed conversation", () => {
  beforeEach(() => {
    closeMessageDb();
    rmSync(DATA_DIR, { recursive: true, force: true });
    mkdirSync(DATA_DIR, { recursive: true });
  });

  it("derives a stable UUID per Slack thread and user", () => {
    const first = slackThreadId("T1", "C1", "100.1", "u1");
    expect(first).toBe(slackThreadId("T1", "C1", "100.1", "u1"));
    expect(first).not.toBe(slackThreadId("T1", "C1", "100.2", "u1"));
    expect(first).not.toBe(slackThreadId("T1", "C1", "100.1", "u2"));
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("reserves one parent per Slack thread and advances the latest request", () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Mercury" });
    const first = reserve(store, bot.id);
    const second = reserve(store, bot.id, { requestTs: "101.1" });

    expect(second).toBe(first);
    expect(store.taskByThread(bot.id, first)?.slackRouted).toMatchObject({
      teamId: "T1",
      channelId: "C1",
      rootTs: "100.1",
      requestTs: "101.1",
      slackUserId: "U1",
    });
    expect(commandReceipt("slack.thread", "T1:C1:100.1:22222222-2222-4222-8222-222222222222")?.result)
      .toEqual({ threadId: first });
  });

  it("claims one durable owner per Slack channel thread", () => {
    const first = claimSlackThreadOwner({
      teamId: "T1",
      channelId: "C1",
      rootTs: "100.1",
      slackUserId: "U1",
      relayUserId: "user-1",
      now: () => 1_000,
    });
    expect(first).toMatchObject({ kind: "claimed", owner: { slackUserId: "U1", relayUserId: "user-1", createdAt: 1_000 } });

    const second = claimSlackThreadOwner({
      teamId: "T1",
      channelId: "C1",
      rootTs: "100.1",
      slackUserId: "U2",
      relayUserId: "user-2",
      now: () => 2_000,
    });
    expect(second).toMatchObject({ kind: "existing", owner: { slackUserId: "U1", relayUserId: "user-1" } });
    expect(readSlackThreadOwner("T1", "C1", "100.1")).toMatchObject({ slackUserId: "U1" });
    expect(readSlackThreadOwner("T1", "C1", "other")).toBeUndefined();
  });

  it("uses Relay's accept time for the delegated-artifact cutoff", () => {
    expect(slackArtifactCutoff({ requestedAt: 1_700, requestTs: "100.1" }, 900)).toBe(1_700);
    expect(slackArtifactCutoff({ requestTs: "100.1" }, 900)).toBe(900);
    expect(slackArtifactCutoff({ requestTs: "100.1" })).toBe(100_100);
    expect(slackArtifactCutoff({ requestTs: "not-a-ts" })).toBeUndefined();
  });

  it("only reports a routed conversation after its user message exists", () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Mercury" });
    const user = "22222222-2222-4222-8222-222222222222";
    const threadId = reserve(store, bot.id);
    const input = {
      store,
      workBotId: bot.id,
      teamId: "T1",
      channelId: "C1",
      rootTs: "100.1",
      relayUserId: user,
    };

    expect(hasRoutedSlackConversation(input)).toBe(false);
    store.appendMessage(threadId, { role: "user", kind: "text", text: "education?" });
    expect(hasRoutedSlackConversation(input)).toBe(true);
    expect(hasRoutedSlackConversation({ ...input, relayUserId: "another-user" })).toBe(false);
    expect(hasRoutedSlackConversation({ ...input, channelId: "C2" })).toBe(false);
  });

  it("refuses to rebind the conversation to another Slack user", () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Mercury" });
    reserve(store, bot.id);

    expect(() => reserve(store, bot.id, { slackUserId: "U2" }))
      .toThrow(/different person/);
  });

  it("resolves an origin from the message or its durable queue id", () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Mercury" });
    const threadId = reserve(store, bot.id);
    const origin = {
      teamId: "T1",
      channelId: "C1",
      rootTs: "100.1",
      requestTs: "100.1",
      userId: "22222222-2222-4222-8222-222222222222",
      email: "bob@example.test",
      slackUserId: "U1",
    };
    recordSlackOrigin("message-1", origin);
    expect(resolveSlackOrigin(store, threadId, "message-1")).toEqual(origin);

    const message = store.appendMessage(threadId, { role: "user", kind: "text", text: "hi", queueId: "queue-1" });
    recordSlackOrigin("queue-1", origin);
    expect(resolveSlackOrigin(store, threadId, message.id)).toEqual(origin);
  });
});
