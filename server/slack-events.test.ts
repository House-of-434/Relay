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
  if (result.kind !== "event") {
    throw new Error(`expected an event, got ${result.kind === "ignored" ? result.reason : result.kind}`);
  }
  return result.event;
}

function actionEnvelope(
  payload: Record<string, unknown> = {},
  container: Record<string, unknown> = {},
): SlackSocketEnvelope {
  return {
    envelope_id: "env-a",
    type: "interactive",
    payload: {
      type: "block_actions",
      team: { id: "T123" },
      channel: { id: "C123" },
      user: { id: "U123" },
      container: { message_ts: "200.1", channel_id: "C123", ...container },
      actions: [{ action_id: "relay.proposal.confirm", value: "v1|allow|research|req-1" }],
      message: { text: "Confirm deep research", blocks: [{ type: "section", text: { type: "mrkdwn", text: "plan" } }] },
      response_url: "https://hooks.slack.com/actions/T123/1/2",
      ...payload,
    },
  };
}

function actionOf(result: ReturnType<typeof parseSlackEnvelope>) {
  if (result.kind !== "action") throw new Error(`expected an action, got ${result.kind}`);
  return result.action;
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

  it("parses a DM thread reply against its thread root", () => {
    const event = eventOf(parseSlackEnvelope(envelope({
      type: "message",
      channel: "D123",
      channel_type: "im",
      thread_ts: "50.1",
      ts: "51.2",
      text: "and the follow-up too",
    })));
    expect(event.direct).toBe(true);
    expect(event.rootTs).toBe("50.1");
    expect(event.ts).toBe("51.2");
  });

  it("parses a channel top-level message as its own root", () => {
    const event = eventOf(parseSlackEnvelope(envelope({
      type: "message",
      channel: "C123",
      channel_type: "channel",
      thread_ts: undefined,
      ts: "301.4",
    })));
    expect(event.direct).toBe(false);
    expect(event.rootTs).toBe("301.4");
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

describe("Slack proposal button parsing", () => {
  it("parses a click on a channel top-level card as its own root", () => {
    const action = actionOf(parseSlackEnvelope(actionEnvelope()));
    expect(action).toMatchObject({
      teamId: "T123",
      channelId: "C123",
      userId: "U123",
      rootTs: "200.1",
      messageTs: "200.1",
      actionId: "relay.proposal.confirm",
      value: "v1|allow|research|req-1",
      text: "Confirm deep research",
      responseUrl: "https://hooks.slack.com/actions/T123/1/2",
    });
    expect(action.blocks).toEqual([{ type: "section", text: { type: "mrkdwn", text: "plan" } }]);
  });

  it("parses a click on a channel thread card against its thread root", () => {
    const action = actionOf(parseSlackEnvelope(actionEnvelope({}, { thread_ts: "100.1", message_ts: "201.2" })));
    expect(action.rootTs).toBe("100.1");
    expect(action.messageTs).toBe("201.2");
  });

  it("parses a top-level DM card against the DM channel", () => {
    const action = actionOf(parseSlackEnvelope(actionEnvelope({ channel: { id: "D123" } })));
    expect(action.channelId).toBe("D123");
    expect(action.rootTs).toBe("D123");
  });

  it("parses a threaded DM card against its thread root", () => {
    const action = actionOf(parseSlackEnvelope(actionEnvelope(
      { channel: { id: "D123" } },
      { thread_ts: "50.1", message_ts: "51.2" },
    )));
    expect(action.rootTs).toBe("50.1");
  });

  it("carries an absent message payload without inventing one", () => {
    const action = actionOf(parseSlackEnvelope(actionEnvelope({ message: undefined })));
    expect(action.blocks).toBeUndefined();
    expect(action.text).toBeUndefined();
  });

  it("ignores other interaction payloads and incomplete clicks", () => {
    expect(parseSlackEnvelope(actionEnvelope({ type: "view_submission" })))
      .toMatchObject({ kind: "ignored", reason: "not_block_actions" });
    expect(parseSlackEnvelope(actionEnvelope({ actions: [] })))
      .toMatchObject({ kind: "ignored", reason: "missing_action_fields" });
    expect(parseSlackEnvelope(actionEnvelope({ user: undefined })))
      .toMatchObject({ kind: "ignored", reason: "missing_action_fields" });
    expect(parseSlackEnvelope(actionEnvelope({}, { message_ts: undefined })))
      .toMatchObject({ kind: "ignored", reason: "missing_action_fields" });
    expect(parseSlackEnvelope({ envelope_id: "e", type: "interactive" }))
      .toMatchObject({ kind: "ignored" });
  });
});
