import { describe, expect, it } from "vitest";

import {
  parseSlackEnvelope,
  slackMessageKey,
  stripSlackMention,
  type SlackInboundEvent,
} from "./slack-events.ts";
import type { SlackSocketEnvelope } from "./slack-client.ts";

function envelope(event: Record<string, unknown>, overrides: Record<string, unknown> = {}): SlackSocketEnvelope {
  return {
    envelope_id: "env-1",
    type: "events_api",
    payload: {
      type: "event_callback",
      team_id: "T123",
      event_id: "Ev123",
      event: {
        type: "app_mention",
        channel: "C123",
        channel_type: "channel",
        ts: "100.1",
        user: "U123",
        text: "<@UBOT> please check the deck",
        ...event,
      },
      ...overrides,
    },
  };
}

function eventOf(result: ReturnType<typeof parseSlackEnvelope>): SlackInboundEvent {
  if (result.kind !== "event") throw new Error(`expected an event, got ${result.reason}`);
  return result.event;
}

describe("Slack event parsing", () => {
  it("parses an app mention", () => {
    const event = eventOf(parseSlackEnvelope(envelope({}), { botUserId: "UBOT" }));
    expect(event).toMatchObject({
      eventId: "Ev123",
      teamId: "T123",
      channelId: "C123",
      channelType: "channel",
      userId: "U123",
      eventType: "app_mention",
      ts: "100.1",
      rootTs: "100.1",
      direct: false,
    });
    expect(event.text).toContain("please check");
    expect(event.mentionsBot).toBe(true);
    expect(event.files).toEqual([]);
  });

  it("parses a one-to-one DM without a mention and keeps one conversation root", () => {
    const event = eventOf(parseSlackEnvelope(envelope({
      type: "message",
      channel: "D123",
      channel_type: "im",
      text: "summarize this",
    })));
    expect(event).toMatchObject({
      channelType: "im",
      direct: true,
      eventType: "message",
      rootTs: "D123",
      mentionsBot: false,
    });
    expect(stripSlackMention(event.text, "UBOT")).toBe("summarize this");
  });

  it("infers a channel type when app_mention omits it", () => {
    expect(eventOf(parseSlackEnvelope(envelope({ channel: "C123", channel_type: undefined }))))
      .toMatchObject({ channelType: "channel", direct: false });
    expect(eventOf(parseSlackEnvelope(envelope({ channel: "G123", channel_type: undefined }))))
      .toMatchObject({ channelType: "group", direct: false });
  });

  it("distinguishes the bot mention from human mentions", () => {
    const both = eventOf(parseSlackEnvelope(envelope({ text: "<@UBOT> check <@UOTHER>" }), { botUserId: "UBOT" }));
    expect(both.mentionsBot).toBe(true);
    expect(both.mentionsOtherUser).toBe(true);

    const botOnly = eventOf(parseSlackEnvelope(envelope({ text: "<@UBOT> check this" }), { botUserId: "UBOT" }));
    expect(botOnly.mentionsBot).toBe(true);
    expect(botOnly.mentionsOtherUser).toBe(false);

    const humanOnly = eventOf(parseSlackEnvelope(envelope({ text: "<@UOTHER> check this" }), { botUserId: "UBOT" }));
    expect(humanOnly.mentionsBot).toBe(false);
    expect(humanOnly.mentionsOtherUser).toBe(true);
  });

  it("parses a channel thread follow-up", () => {
    const event = eventOf(parseSlackEnvelope(envelope({
      type: "message",
      thread_ts: "100.1",
      ts: "101.2",
      text: "and the numbers too",
    })));
    expect(event.eventType).toBe("message");
    expect(event.mentionsBot).toBe(false);
    expect(event.rootTs).toBe("100.1");
    expect(event.ts).toBe("101.2");
  });

  it("parses file shares instead of rejecting them", () => {
    const event = eventOf(parseSlackEnvelope(envelope({
      subtype: "file_share",
      text: "",
      files: [{ id: "F1", name: "a.pdf", mimetype: "application/pdf", size: 12 }],
    })));
    expect(event.files).toEqual([{ id: "F1", name: "a.pdf", mimetype: "application/pdf", size: 12 }]);
    expect(event.text).toBe("");
  });

  it("accepts an attachment-only DM", () => {
    const event = eventOf(parseSlackEnvelope(envelope({
      type: "message",
      channel: "D123",
      channel_type: "im",
      text: "",
      files: [{ id: "F1", name: "a.png" }],
    })));
    expect(event.direct).toBe(true);
    expect(event.files).toHaveLength(1);
  });

  it("ignores the bot itself, other bots, and edits", () => {
    expect(parseSlackEnvelope(envelope({}), { botUserId: "U123" })).toMatchObject({ kind: "ignored", reason: "self_message" });
    expect(parseSlackEnvelope(envelope({ bot_id: "B123" }))).toMatchObject({ kind: "ignored", reason: "bot_message" });
    expect(parseSlackEnvelope(envelope({ subtype: "message_changed" }))).toMatchObject({ kind: "ignored" });
  });

  it("still rejects unsupported events, channels, and empty messages", () => {
    expect(parseSlackEnvelope(envelope({ channel_type: "mpim" }))).toMatchObject({ kind: "ignored", reason: "unsupported_channel" });
    expect(parseSlackEnvelope(envelope({ type: "reaction_added" }))).toMatchObject({ kind: "ignored", reason: "unsupported_event" });
  });

  it("rejects incomplete events", () => {
    expect(parseSlackEnvelope({ envelope_id: "e", type: "events_api" })).toMatchObject({ kind: "ignored" });
    expect(parseSlackEnvelope(envelope({ user: undefined }))).toMatchObject({ kind: "ignored", reason: "missing_user" });
    expect(parseSlackEnvelope(envelope({ text: "   " }))).toMatchObject({ kind: "ignored", reason: "empty_message" });
  });

  it("builds a stable message key", () => {
    expect(slackMessageKey("T123", "C123", "100.1")).toBe("T123:C123:100.1");
    expect(parseSlackEnvelope(envelope({})).kind).toBe("event");
  });

  it("strips only the bot mention", () => {
    expect(stripSlackMention("<@UBOT> check this <@UOTHER>", "UBOT")).toBe("check this <@UOTHER>");
    expect(stripSlackMention("<@UBOT|relay> hello", "UBOT")).toBe("hello");
  });
});
