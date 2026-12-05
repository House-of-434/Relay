import { mkdirSync, rmSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";

import { DATA_DIR } from "./config.ts";
import { closeMessageDb } from "./message-db.ts";
import {
  readSlackProposalReceipt,
  recordSlackProposalReceipt,
  settleSlackProposalReceipt,
} from "./slack-proposal-receipts.ts";

const OWNER = "22222222-2222-4222-8222-222222222222";
const DAY = 24 * 60 * 60 * 1000;

function record(overrides: Partial<Parameters<typeof recordSlackProposalReceipt>[0]> = {}) {
  return recordSlackProposalReceipt({
    kind: "research",
    requestId: "req-1",
    threadId: "scout-thread",
    botId: "bot-scout",
    teamId: "T1",
    channelId: "C1",
    rootTs: "100.1",
    slackUserId: "U1",
    relayUserId: OWNER,
    ...overrides,
  });
}

describe("Slack proposal receipts", () => {
  beforeEach(() => {
    closeMessageDb();
    rmSync(DATA_DIR, { recursive: true, force: true });
    mkdirSync(DATA_DIR, { recursive: true });
  });

  it("remembers the thread a card was mirrored from", () => {
    record({ now: 1_000 });
    expect(readSlackProposalReceipt("research", "req-1")).toMatchObject({
      kind: "research",
      requestId: "req-1",
      threadId: "scout-thread",
      botId: "bot-scout",
      teamId: "T1",
      channelId: "C1",
      rootTs: "100.1",
      slackUserId: "U1",
      relayUserId: OWNER,
      createdAt: 1_000,
    });
  });

  it("keeps one receipt per requestId even if the append is retried", () => {
    record({ now: 1_000, threadId: "scout-thread" });
    record({ now: 2_000, threadId: "another-thread" });
    expect(readSlackProposalReceipt("research", "req-1")?.threadId).toBe("scout-thread");
  });

  it("keys by kind as well as id", () => {
    record({ now: 1_000 });
    expect(readSlackProposalReceipt("routine", "req-1")).toBeUndefined();
  });

  it("records the outcome once", () => {
    record({ now: 1_000 });
    settleSlackProposalReceipt("research", "req-1", "Confirmed", 2_000);
    expect(readSlackProposalReceipt("research", "req-1")).toMatchObject({ settledAt: 2_000, outcome: "Confirmed" });
    settleSlackProposalReceipt("research", "req-1", "Cancelled", 3_000);
    expect(readSlackProposalReceipt("research", "req-1")).toMatchObject({ settledAt: 2_000, outcome: "Confirmed" });
  });

  it("prunes settled receipts after the retention window", () => {
    record({ now: 1_000, requestId: "old" });
    settleSlackProposalReceipt("research", "old", "Confirmed", 2_000);
    record({ now: 2_000 + 8 * DAY, requestId: "new" });
    expect(readSlackProposalReceipt("research", "old")).toBeUndefined();
    expect(readSlackProposalReceipt("research", "new")).toBeDefined();
  });

  it("keeps an unsettled receipt past the window", () => {
    record({ now: 1_000, requestId: "open" });
    record({ now: 2_000 + 8 * DAY, requestId: "new" });
    expect(readSlackProposalReceipt("research", "open")).toBeDefined();
  });
});
