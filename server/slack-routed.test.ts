import { mkdirSync, rmSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";

import { commandReceipt } from "./commands.ts";
import { DATA_DIR } from "./config.ts";
import { closeMessageDb } from "./message-db.ts";
import { claimSlackThreadOwner, hasRoutedSlackConversation, legacySlackThreadId, originatingSlackRequestId, readSlackThreadOwner, recordSlackOrigin, reserveSlackThread, resolveSlackOrigin, slackArtifactCutoff, slackThreadId } from "./slack-routed.ts";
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

  it("derives a stable UUID per Slack thread, user and work bot", () => {
    const first = slackThreadId("T1", "C1", "100.1", "u1", "bot-1");
    expect(first).toBe(slackThreadId("T1", "C1", "100.1", "u1", "bot-1"));
    expect(first).not.toBe(slackThreadId("T1", "C1", "100.2", "u1", "bot-1"));
    expect(first).not.toBe(slackThreadId("T1", "C1", "100.1", "u2", "bot-1"));
    // The work bot is part of the identity: the same Slack thread routed to
    // a different bot is a different Relay conversation.
    expect(first).not.toBe(slackThreadId("T1", "C1", "100.1", "u1", "bot-2"));
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    // The legacy id (no bot) stays stable and distinct, for old cards only.
    const legacy = legacySlackThreadId("T1", "C1", "100.1", "u1");
    expect(legacy).toBe(legacySlackThreadId("T1", "C1", "100.1", "u1"));
    expect(legacy).not.toBe(first);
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
    expect(commandReceipt("slack.thread", `T1:C1:100.1:22222222-2222-4222-8222-222222222222:${bot.id}`)?.result)
      .toEqual({ threadId: first });
    // A receipt written for another bot must not claim this conversation.
    expect(commandReceipt("slack.thread", "T1:C1:100.1:22222222-2222-4222-8222-222222222222:another-bot")).toBeNull();
  });

  it("gives the same Slack thread a distinct conversation per work bot", () => {
    const store = new Store(selection);
    const mercury = store.createBot({ name: "Mercury" });
    const chief = store.createBot({ name: "Chief" });
    const mercuryThread = reserve(store, mercury.id);
    const chiefThread = reserve(store, chief.id);

    expect(chiefThread).not.toBe(mercuryThread);
    expect(store.taskByThread(mercury.id, mercuryThread)?.slackRouted).toBeDefined();
    expect(store.taskByThread(chief.id, chiefThread)?.slackRouted).toBeDefined();
    // The old bot's task is untouched by the new bot's reservation, and a
    // same-bot retry still resolves to its own original thread.
    expect(reserve(store, chief.id, { requestTs: "102.1" })).toBe(chiefThread);
    expect(reserve(store, mercury.id, { requestTs: "102.1" })).toBe(mercuryThread);
    expect(store.tasks(mercury.id).filter((task) => task.slackRouted)).toHaveLength(1);
    expect(store.tasks(chief.id).filter((task) => task.slackRouted)).toHaveLength(1);
    // The legacy (pre-front-door) id never resolves into either new thread.
    const legacy = legacySlackThreadId("T1", "C1", "100.1", "22222222-2222-4222-8222-222222222222");
    expect(store.taskByThread(mercury.id, legacy)).toBeUndefined();
    expect(store.taskByThread(chief.id, legacy)).toBeUndefined();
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
    // Another bot's conversation under the same Slack thread does not count.
    expect(hasRoutedSlackConversation({ ...input, workBotId: "another-bot" })).toBe(false);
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

  it("captures the originating Slack request at creation time, never an app message", () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Chief" });
    const threadId = reserve(store, bot.id);
    const origin = {
      teamId: "T1", channelId: "C1", rootTs: "100.1", requestTs: "100.1",
      userId: "22222222-2222-4222-8222-222222222222", email: "bob@example.test", slackUserId: "U1",
    };
    // App-originated first (no Slack receipt): nothing captured.
    const appMessage = store.appendMessage(threadId, { role: "user", kind: "text", text: "typed in the app" });
    expect(originatingSlackRequestId(store, threadId)).toBeUndefined();
    // The Slack request (receipted) becomes the capturable origin.
    const slackMessage = store.appendMessage(threadId, { role: "user", kind: "text", text: "via Slack" });
    recordSlackOrigin(slackMessage.id, origin);
    const captured = originatingSlackRequestId(store, threadId);
    expect(captured).toBe(slackMessage.id);
    // A newer Slack message mid-run must not steal the captured routing:
    // the snapshot taken at creation is what the wake carries.
    const newer = store.appendMessage(threadId, { role: "user", kind: "text", text: "newer" });
    recordSlackOrigin(newer.id, { ...origin, requestTs: "101.1" });
    expect(captured).toBe(slackMessage.id);
    expect(originatingSlackRequestId(store, threadId)).toBe(newer.id);
    expect(appMessage.id).not.toBe(captured);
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
