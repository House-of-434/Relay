import type { SlackSocketEnvelope } from "./slack-client.ts";

export interface SlackFileRef {
  id?: string;
  name?: string;
  mimetype?: string;
  size?: number;
}

export interface SlackInboundEvent {
  eventId: string;
  teamId: string;
  channelId: string;
  channelType: "channel" | "group" | "im";
  userId: string;
  text: string;
  ts: string;
  rootTs: string;
  eventType: "app_mention" | "message";
  /** True when a message event itself contains the bot's mention. */
  mentionsBot: boolean;
  /** True when the message mentions a human other than the bot. */
  mentionsOtherUser: boolean;
  /** A one-to-one DM. DMs do not need a mention or a channel allowlist entry. */
  direct: boolean;
  files: SlackFileRef[];
}

export type SlackInboundParse =
  | { kind: "event"; event: SlackInboundEvent }
  | {
      kind: "ignored";
      reason: string;
      messageKey?: string;
      teamId?: string;
      channelId?: string;
      channelType?: "channel" | "group" | "im";
      userId?: string;
      text?: string;
      ts?: string;
      rootTs?: string;
      eventId?: string;
      files?: SlackFileRef[];
    };

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function slackMessageKey(teamId: string, channelId: string, ts: string): string {
  return `${teamId}:${channelId}:${ts}`;
}

export function isSlackDirectChannel(channelId: string): boolean {
  return /^D[A-Z0-9]+$/.test(channelId);
}

function filesOf(value: unknown): SlackFileRef[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const file = record(entry);
    if (!file) return [];
    return [{
      ...(typeof file.id === "string" ? { id: file.id } : {}),
      ...(typeof file.name === "string" ? { name: file.name } : {}),
      ...(typeof file.mimetype === "string" ? { mimetype: file.mimetype } : {}),
      ...(typeof file.size === "number" ? { size: file.size } : {}),
    }];
  });
}

/** Turn one Socket Mode envelope into either a routable Slack event or a
 * deliberate ignore. The caller persists the result before acking. */
export function parseSlackEnvelope(
  envelope: SlackSocketEnvelope,
  options: { botUserId?: string } = {},
): SlackInboundParse {
  if (envelope.type !== "events_api") return { kind: "ignored", reason: "not_events_api" };
  const payload = record(envelope.payload);
  if (!payload) return { kind: "ignored", reason: "invalid_payload" };
  if (payload.type !== "event_callback") return { kind: "ignored", reason: "not_event_callback" };

  const teamId = nonEmpty(payload.team_id);
  const event = record(payload.event);
  const eventId = nonEmpty(payload.event_id);
  if (!teamId || !event || !eventId) return { kind: "ignored", reason: "missing_envelope_fields" };

  const channelId = nonEmpty(event.channel);
  const ts = nonEmpty(event.ts);
  const rawChannelType = event.channel_type;
  // app_mention often omits channel_type. Infer the same kinds Slack uses from
  // the channel id, but never turn an explicitly unsupported type (mpim) into
  // a supported one.
  const inferredChannelType: "channel" | "group" | "im" | undefined = channelId
    ? channelId.startsWith("C")
      ? "channel"
      : channelId.startsWith("G")
        ? "group"
        : isSlackDirectChannel(channelId)
          ? "im"
          : undefined
    : undefined;
  const channelType: "channel" | "group" | "im" | undefined = rawChannelType === "group"
    ? "group"
    : rawChannelType === "channel"
      ? "channel"
      : rawChannelType === "im"
        ? "im"
        : rawChannelType === undefined || rawChannelType === ""
          ? inferredChannelType
          : undefined;
  const direct = channelType === "im";
  const rootTs = nonEmpty(event.thread_ts) ?? (direct ? channelId : ts);
  const userId = nonEmpty(event.user);
  const text = typeof event.text === "string" ? event.text : "";
  const files = filesOf(event.files);
  const escapedBot = options.botUserId?.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const mentionsBot = Boolean(escapedBot && new RegExp(`<@${escapedBot}(?:\\|[^>]+)?>`).test(text));
  const mentionsOtherUser = [...text.matchAll(/<@([UW][A-Z0-9]+)(?:\|[^>]+)?>/g)]
    .some((match) => match[1] !== options.botUserId);

  const common = {
    ...(teamId ? { teamId } : {}),
    ...(channelId ? { channelId } : {}),
    ...(channelType ? { channelType } : {}),
    ...(userId ? { userId } : {}),
    text,
    ...(ts ? { ts } : {}),
    ...(rootTs ? { rootTs } : {}),
    eventId,
    ...(files.length ? { files } : {}),
    ...(teamId && channelId && ts ? { messageKey: slackMessageKey(teamId, channelId, ts) } : {}),
  };

  if (event.type !== "app_mention" && event.type !== "message") {
    return { kind: "ignored", reason: "unsupported_event", ...common };
  }
  if (!channelId || !ts) return { kind: "ignored", reason: "missing_message_fields", ...common };
  if (!channelType) return { kind: "ignored", reason: "unsupported_channel", ...common };
  if (event.bot_id) return { kind: "ignored", reason: "bot_message", ...common };
  if (options.botUserId && userId === options.botUserId) {
    return { kind: "ignored", reason: "self_message", ...common };
  }
  if (typeof event.subtype === "string" && event.subtype && event.subtype !== "file_share") {
    return { kind: "ignored", reason: `subtype:${event.subtype}`, ...common };
  }
  if (!userId) return { kind: "ignored", reason: "missing_user", ...common };
  if (!text.trim() && files.length === 0) return { kind: "ignored", reason: "empty_message", ...common };

  return {
    kind: "event",
    event: {
      eventId,
      teamId,
      channelId,
      channelType,
      userId,
      text,
      ts,
      rootTs: rootTs ?? ts,
      eventType: event.type,
      mentionsBot,
      mentionsOtherUser,
      direct,
      files,
    },
  };
}

/** Remove the bot's own mention, leaving the user's words and any other
 * mentions intact. */
export function stripSlackMention(text: string, botUserId: string): string {
  if (!botUserId) return text.trim();
  const escaped = botUserId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text.replace(new RegExp(`<@${escaped}(?:\\|[^>]+)?>`, "g"), " ").replace(/\s+/g, " ").trim();
}
