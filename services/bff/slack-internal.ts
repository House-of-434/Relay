import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";

import type { RelayActor } from "./actor-assertion.ts";
import { jsonResponse, verifyInternalRequest } from "./internal-request.ts";
import { slackRequest } from "./slack-api.ts";
import type { SlackConnectionStore } from "./slack-connections.ts";

/** Internal Slack routes for the Tool Layer.
 *
 * Every route resolves the token from the verified actor's own connection, so
 * a call can only ever read what that person can read in Slack. Reads are
 * opened to every research agent; posting as the person stays with Mercury,
 * which owns outbound correspondence. */

export const INTERNAL_SLACK_SEARCH = "/api/internal/slack/search";
export const INTERNAL_SLACK_CHANNELS = "/api/internal/slack/channels";
export const INTERNAL_SLACK_HISTORY = "/api/internal/slack/history";
export const INTERNAL_SLACK_REPLIES = "/api/internal/slack/replies";
export const INTERNAL_SLACK_POST = "/api/internal/slack/post";

const INTERNAL_SLACK_PATHS = [
  INTERNAL_SLACK_SEARCH,
  INTERNAL_SLACK_CHANNELS,
  INTERNAL_SLACK_HISTORY,
  INTERNAL_SLACK_REPLIES,
  INTERNAL_SLACK_POST,
] as const;

/** Slack channel ids for public and private channels. DMs (D…) and group DMs
 * (mpim) are deliberately not addressable: the connection does not request
 * `im:history`, and the gateway will not pretend otherwise. */
const CHANNEL_ID = /^[CG][A-Z0-9]{1,63}$/;
const MESSAGE_TS = /^\d{1,13}\.\d{1,6}$/;

const MAX_QUERY_LENGTH = 512;
const MAX_TEXT_LENGTH = 4_000;
const MAX_MESSAGE_TEXT = 2_000;
const MAX_PAGE_SIZE = 200;
const DEFAULT_PAGE_SIZE = 50;

const searchSchema = z.object({
  query: z.string().min(1).max(MAX_QUERY_LENGTH),
  count: z.number().int().min(1).max(100).optional(),
}).strict();

const channelsSchema = z.object({
  limit: z.number().int().min(1).max(MAX_PAGE_SIZE).optional(),
  cursor: z.string().min(1).max(MAX_QUERY_LENGTH).optional(),
}).strict();

const historySchema = z.object({
  channelId: z.string().regex(CHANNEL_ID),
  oldest: z.string().regex(MESSAGE_TS).optional(),
  latest: z.string().regex(MESSAGE_TS).optional(),
  limit: z.number().int().min(1).max(MAX_PAGE_SIZE).optional(),
  cursor: z.string().min(1).max(MAX_QUERY_LENGTH).optional(),
}).strict();

const repliesSchema = z.object({
  channelId: z.string().regex(CHANNEL_ID),
  ts: z.string().regex(MESSAGE_TS),
  limit: z.number().int().min(1).max(MAX_PAGE_SIZE).optional(),
  cursor: z.string().min(1).max(MAX_QUERY_LENGTH).optional(),
}).strict();

const postSchema = z.object({
  channelId: z.string().regex(CHANNEL_ID),
  text: z.string().min(1).max(MAX_TEXT_LENGTH),
  threadTs: z.string().regex(MESSAGE_TS).optional(),
}).strict();

export interface InternalSlackOptions {
  capability: string;
  actorSecret: string | undefined;
  connections: SlackConnectionStore;
  fetcher?: typeof fetch;
  now?: () => number;
}

const SLACK_READ_AGENTS: ReadonlySet<RelayActor["agent"]> = new Set(["scout", "mercury", "curator"]);
const SLACK_POST_AGENTS: ReadonlySet<RelayActor["agent"]> = new Set(["mercury"]);

export function isInternalSlackPath(pathname: string): boolean {
  return (INTERNAL_SLACK_PATHS as readonly string[]).includes(pathname);
}

export async function handleInternalSlack(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  options: InternalSlackOptions,
): Promise<void> {
  const verified = await verifyInternalRequest(req, res, pathname, options, pathname);
  if (!verified) return;
  const { actor, body } = verified;

  const posting = pathname === INTERNAL_SLACK_POST;
  if (posting ? !SLACK_POST_AGENTS.has(actor.agent) : !SLACK_READ_AGENTS.has(actor.agent)) {
    jsonResponse(res, 403, { error: "this agent may not use the Slack connector" });
    return;
  }

  let accessToken: string | undefined;
  try {
    accessToken = await options.connections.accessTokenForDefault(actor.userId);
  } catch {
    // A missing or unusable encryption key fails closed here instead of
    // hanging the request: the connection exists but cannot be decrypted.
    jsonResponse(res, 503, { error: "the Slack connection cannot be opened; reconnect Slack in Apps" });
    return;
  }
  if (!accessToken) {
    jsonResponse(res, 409, { error: "Slack is not connected for this user" });
    return;
  }

  const call = { accessToken, fetcher: options.fetcher };
  try {
    await dispatch(res, pathname, body, call);
  } catch (error) {
    const status = typeof (error as { status?: unknown }).status === "number"
      ? (error as { status: number }).status
      : 502;
    const message = error instanceof Error ? error.message : "Slack request failed";
    jsonResponse(res, status >= 400 && status < 600 ? status : 502, { error: message });
  }
}

async function dispatch(
  res: ServerResponse,
  pathname: string,
  body: unknown,
  call: { accessToken: string; fetcher?: typeof fetch },
): Promise<void> {
  if (pathname === INTERNAL_SLACK_SEARCH) {
    const parsed = searchSchema.safeParse(body);
    if (!parsed.success) {
      jsonResponse(res, 400, { error: "invalid Slack search" });
      return;
    }
    const raw = await slackRequest<{ messages?: { matches?: unknown[]; total?: number } }>({
      ...call,
      method: "search.messages",
      query: { query: parsed.data.query, count: parsed.data.count ?? 20, sort: "timestamp" },
    });
    const matches = (raw.messages?.matches ?? [])
      .map((item) => (item && typeof item === "object" ? searchMatch(item as Record<string, unknown>) : undefined))
      .filter((item): item is Record<string, unknown> => item !== undefined);
    const total = typeof raw.messages?.total === "number" ? raw.messages.total : matches.length;
    jsonResponse(res, 200, { matches, total });
    return;
  }

  if (pathname === INTERNAL_SLACK_CHANNELS) {
    const parsed = channelsSchema.safeParse(body ?? {});
    if (!parsed.success) {
      jsonResponse(res, 400, { error: "invalid Slack channel list" });
      return;
    }
    const raw = await slackRequest<{
      channels?: unknown[];
      response_metadata?: { next_cursor?: unknown };
    }>({
      ...call,
      method: "conversations.list",
      query: {
        types: "public_channel,private_channel",
        exclude_archived: "true",
        limit: parsed.data.limit ?? MAX_PAGE_SIZE,
        ...(parsed.data.cursor ? { cursor: parsed.data.cursor } : {}),
      },
    });
    const channels = (raw.channels ?? [])
      .map((item) => (item && typeof item === "object" ? channelSummary(item as Record<string, unknown>) : undefined))
      .filter((item): item is Record<string, unknown> => item !== undefined);
    jsonResponse(res, 200, { channels, nextCursor: nextCursor(raw.response_metadata) });
    return;
  }

  if (pathname === INTERNAL_SLACK_HISTORY) {
    const parsed = historySchema.safeParse(body);
    if (!parsed.success) {
      jsonResponse(res, 400, { error: "invalid Slack channel history request" });
      return;
    }
    const raw = await slackRequest<{
      messages?: unknown[];
      has_more?: unknown;
      response_metadata?: { next_cursor?: unknown };
    }>({
      ...call,
      method: "conversations.history",
      query: {
        channel: parsed.data.channelId,
        limit: parsed.data.limit ?? DEFAULT_PAGE_SIZE,
        ...(parsed.data.oldest ? { oldest: parsed.data.oldest } : {}),
        ...(parsed.data.latest ? { latest: parsed.data.latest } : {}),
        ...(parsed.data.cursor ? { cursor: parsed.data.cursor } : {}),
      },
    });
    jsonResponse(res, 200, {
      messages: (raw.messages ?? []).map(messageSummary).filter((item) => item !== undefined),
      hasMore: raw.has_more === true,
      nextCursor: nextCursor(raw.response_metadata),
    });
    return;
  }

  if (pathname === INTERNAL_SLACK_REPLIES) {
    const parsed = repliesSchema.safeParse(body);
    if (!parsed.success) {
      jsonResponse(res, 400, { error: "invalid Slack thread request" });
      return;
    }
    const raw = await slackRequest<{
      messages?: unknown[];
      has_more?: unknown;
      response_metadata?: { next_cursor?: unknown };
    }>({
      ...call,
      method: "conversations.replies",
      query: {
        channel: parsed.data.channelId,
        ts: parsed.data.ts,
        limit: parsed.data.limit ?? DEFAULT_PAGE_SIZE,
        ...(parsed.data.cursor ? { cursor: parsed.data.cursor } : {}),
      },
    });
    jsonResponse(res, 200, {
      messages: (raw.messages ?? []).map(messageSummary).filter((item) => item !== undefined),
      hasMore: raw.has_more === true,
      nextCursor: nextCursor(raw.response_metadata),
    });
    return;
  }

  if (pathname === INTERNAL_SLACK_POST) {
    const parsed = postSchema.safeParse(body);
    if (!parsed.success) {
      jsonResponse(res, 400, { error: "invalid Slack post" });
      return;
    }
    const raw = await slackRequest<{ channel?: unknown; ts?: unknown }>({
      ...call,
      method: "chat.postMessage",
      body: {
        channel: parsed.data.channelId,
        text: parsed.data.text,
        ...(parsed.data.threadTs ? { thread_ts: parsed.data.threadTs } : {}),
        unfurl_links: "false",
      },
    });
    jsonResponse(res, 200, {
      channel: typeof raw.channel === "string" ? raw.channel : parsed.data.channelId,
      ts: typeof raw.ts === "string" ? raw.ts : undefined,
      threadTs: parsed.data.threadTs,
    });
    return;
  }

  jsonResponse(res, 404, { error: "not found" });
}

function nextCursor(metadata: { next_cursor?: unknown } | undefined): string | undefined {
  const value = metadata?.next_cursor;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function boundedText(value: unknown, max: number): string | undefined {
  return typeof value === "string" && value.length > 0 ? value.slice(0, max) : undefined;
}

function channelSummary(raw: Record<string, unknown>): Record<string, unknown> | undefined {
  const id = typeof raw.id === "string" && CHANNEL_ID.test(raw.id) ? raw.id : undefined;
  if (!id) return undefined;
  return {
    id,
    name: boundedText(raw.name, 200),
    isPrivate: raw.is_private === true,
    isMember: raw.is_member === true,
    topic: boundedText((raw.topic as Record<string, unknown> | undefined)?.value, 400),
  };
}

function searchMatch(raw: Record<string, unknown>): Record<string, unknown> | undefined {
  const channel = raw.channel && typeof raw.channel === "object" ? raw.channel as Record<string, unknown> : {};
  const channelId = typeof channel.id === "string" ? channel.id : undefined;
  // DMs and group DMs are out of scope for this connection even when a
  // search result happens to include one.
  if (!channelId || !CHANNEL_ID.test(channelId) || raw.type === "im" || raw.type === "mpim") return undefined;
  const text = boundedText(raw.text, MAX_MESSAGE_TEXT);
  if (!text) return undefined;
  return {
    channel: {
      id: channelId,
      name: boundedText(channel.name, 200),
      isPrivate: channel.is_private === true,
    },
    ts: boundedText(raw.ts, 40),
    threadTs: boundedText(raw.thread_ts, 40),
    user: boundedText(raw.user, 40),
    username: boundedText(raw.username, 200),
    text,
    permalink: boundedText(raw.permalink, 500),
  };
}

function messageSummary(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const message = raw as Record<string, unknown>;
  const ts = typeof message.ts === "string" && MESSAGE_TS.test(message.ts) ? message.ts : undefined;
  if (!ts) return undefined;
  const subtype = boundedText(message.subtype, 60);
  return {
    ts,
    threadTs: boundedText(message.thread_ts, 40),
    user: boundedText(message.user, 40),
    botId: boundedText(message.bot_id, 40),
    username: boundedText(message.username, 200),
    text: boundedText(message.text, MAX_MESSAGE_TEXT) ?? "",
    replyCount: typeof message.reply_count === "number" ? message.reply_count : undefined,
    subtype,
  };
}
