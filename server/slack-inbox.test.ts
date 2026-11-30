import { mkdirSync, rmSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";

import { DATA_DIR } from "./config.ts";
import { closeMessageDb } from "./message-db.ts";
import {
  claimSlackInbox,
  completeSlackInbox,
  failSlackInbox,
  listSlackInbox,
  persistSlackEvent,
  readSlackInbox,
} from "./slack-inbox.ts";
import type { SlackInboundEvent } from "./slack-events.ts";

function event(overrides: Partial<SlackInboundEvent> = {}): SlackInboundEvent {
  return {
    eventId: "Ev1",
    teamId: "T1",
    channelId: "C1",
    channelType: "channel",
    userId: "U1",
    text: "hello",
    ts: "100.1",
    rootTs: "100.1",
    eventType: "app_mention",
    mentionsBot: true,
    mentionsOtherUser: false,
    direct: false,
    files: [],
    ...overrides,
  };
}

function persist(overrides: {
  messageKey?: string;
  eventId?: string;
  envelopeId?: string;
  eventPatch?: Partial<SlackInboundEvent>;
  ignore?: boolean;
  reason?: string;
} = {}): ReturnType<typeof persistSlackEvent> {
  const value = event(overrides.eventPatch ?? {});
  return persistSlackEvent({
    messageKey: overrides.messageKey ?? "T1:C1:100.1",
    eventId: overrides.eventId ?? value.eventId,
    envelopeId: overrides.envelopeId ?? "env-1",
    ...(overrides.ignore ? {} : { event: value }),
    ...(overrides.reason ? { reason: overrides.reason } : {}),
  });
}

describe("Slack inbox", () => {
  beforeEach(() => {
    closeMessageDb();
    rmSync(DATA_DIR, { recursive: true, force: true });
    mkdirSync(DATA_DIR, { recursive: true });
  });

  it("persists one canonical row for retries and duplicate event types", () => {
    persist();
    persist({ eventId: "Ev1", envelopeId: "env-1" });
    persist({ eventId: "Ev2", envelopeId: "env-2" });

    const rows = listSlackInbox();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.eventIds).toEqual(["Ev1", "Ev2"]);
    expect(rows[0]?.envelopeIds).toEqual(["env-1", "env-2"]);
  });

  it("persists an ignored row with its reason", () => {
    persist({ messageKey: "T1:C1:200.1", eventId: "Ev2", ignore: true, reason: "unsupported_attachment" });
    expect(readSlackInbox("T1:C1:200.1")).toMatchObject({
      state: "ignored",
      reason: "unsupported_attachment",
    });
  });

  it("upgrades an ignored duplicate when a routable event arrives for the same message", () => {
    persist({ messageKey: "T1:C1:200.1", eventId: "Ev-msg", ignore: true, reason: "not_a_known_follow_up" });
    expect(readSlackInbox("T1:C1:200.1")?.state).toBe("ignored");

    persist({ messageKey: "T1:C1:200.1", eventId: "Ev-mention", eventPatch: { eventId: "Ev-mention", ts: "200.1" } });
    expect(readSlackInbox("T1:C1:200.1")).toMatchObject({ state: "pending", event: { eventId: "Ev-mention" } });
  });

  it("claims in Slack timestamp order and blocks a second row in the same thread", () => {
    persist({ messageKey: "T1:C1:102.1", eventId: "Ev3", eventPatch: { ts: "102.1" } });
    persist({ messageKey: "T1:C1:101.1", eventId: "Ev2", eventPatch: { ts: "101.1", rootTs: "100.1" } });
    persist({ messageKey: "T1:C1:100.1", eventId: "Ev1", eventPatch: { ts: "100.1" } });

    const first = claimSlackInbox(1_000);
    expect(first?.messageKey).toBe("T1:C1:100.1");
    const blocked = claimSlackInbox(1_001);
    expect(blocked).toBeUndefined();

    completeSlackInbox(first!, "completed", undefined, 1_002);
    expect(claimSlackInbox(1_003)?.messageKey).toBe("T1:C1:101.1");
  });

  it("retries a failed row after its backoff", () => {
    const row = persist();
    const claimed = claimSlackInbox(1_000)!;
    expect(failSlackInbox(claimed, "temporary", false, 1_001)).toBe(true);
    expect(claimSlackInbox(1_002)).toBeUndefined();
    expect(claimSlackInbox(61_001)?.messageKey).toBe(row.messageKey);
  });

  it("does not claim a completed row", () => {
    persist();
    const claimed = claimSlackInbox(1_000)!;
    completeSlackInbox(claimed, "completed", undefined, 1_001);
    expect(claimSlackInbox(1_002)).toBeUndefined();
  });
});
