import { mkdirSync, rmSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";

import { DATA_DIR } from "./config.ts";
import { closeMessageDb } from "./message-db.ts";
import {
  closeSlackPendingQuestion,
  consumeSlackPendingQuestion,
  readSlackPendingQuestion,
  recordSlackPendingQuestion,
  SLACK_PENDING_TTL_MS,
} from "./slack-pending.ts";

const OWNER = "22222222-2222-4222-8222-222222222222";
const OTHER = "33333333-3333-4333-8333-333333333333";

function record(requestId: string, overrides: Partial<Parameters<typeof recordSlackPendingQuestion>[0]> = {}) {
  return recordSlackPendingQuestion({
    requestId,
    teamId: "T1",
    channelId: "C1",
    rootTs: "100.1",
    slackUserId: "U1",
    relayUserId: OWNER,
    threadId: "thread-1",
    botId: "bot-1",
    question: `Question ${requestId}?`,
    ...overrides,
  });
}

function consume(overrides: Partial<Parameters<typeof consumeSlackPendingQuestion>[0]> = {}) {
  return consumeSlackPendingQuestion({
    teamId: "T1",
    channelId: "C1",
    rootTs: "100.1",
    slackUserId: "U1",
    relayUserId: OWNER,
    ...overrides,
  });
}

describe("Slack pending questions", () => {
  beforeEach(() => {
    closeMessageDb();
    rmSync(DATA_DIR, { recursive: true, force: true });
    mkdirSync(DATA_DIR, { recursive: true });
  });

  it("consumes the oldest active question, then promotes the next", () => {
    record("req-1", { now: 1_000 });
    record("req-2", { now: 1_001 });

    const first = consume({ now: 2_000 });
    expect(first).toMatchObject({ kind: "consumed", pending: { requestId: "req-1" } });
    expect(consume({ now: 2_001 })).toMatchObject({ kind: "consumed", pending: { requestId: "req-2" } });
    expect(consume({ now: 2_002 })).toMatchObject({ kind: "already_consumed", pending: { requestId: "req-2" } });
  });

  it("only lets the mapped Slack user and Relay user answer", () => {
    record("req-1", { now: 1_000 });

    expect(consume({ now: 2_000, slackUserId: "U2" })).toMatchObject({ kind: "wrong_user" });
    expect(consume({ now: 2_000, relayUserId: OTHER })).toMatchObject({ kind: "wrong_user" });
    expect(readSlackPendingQuestion("req-1")?.state).toBe("pending");
  });

  it("expires a question and never answers it afterward", () => {
    record("req-1", { now: 1_000 });

    const outcome = consume({ now: 1_000 + SLACK_PENDING_TTL_MS + 1 });
    expect(outcome).toMatchObject({ kind: "expired", pending: { requestId: "req-1" } });
    expect(readSlackPendingQuestion("req-1")?.state).toBe("expired");
    expect(consume({ now: 1_000 + SLACK_PENDING_TTL_MS + 2 })).toMatchObject({ kind: "expired" });
  });

  it("closes a question answered in Relay", () => {
    record("req-1", { now: 1_000 });
    closeSlackPendingQuestion("req-1", 2_000);

    expect(readSlackPendingQuestion("req-1")).toMatchObject({ state: "consumed", consumedAt: 2_000 });
    expect(consume({ now: 2_001 })).toMatchObject({ kind: "already_consumed" });
  });

  it("does not overwrite a receipt for the same request id", () => {
    record("req-1", { now: 1_000, question: "First?" });
    record("req-1", { now: 2_000, question: "Second?" });

    expect(readSlackPendingQuestion("req-1")).toMatchObject({ question: "First?", createdAt: 1_000 });
  });
});
