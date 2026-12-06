import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import type { Agent } from "../domain/permissions.js";
import { authorizeSlack, SLACK_PERMISSIONS } from "../domain/permissions.js";
import type { RelaySlackClient } from "../infra/slack.js";

export interface SlackToolContext {
  client: RelaySlackClient;
  actorAssertion: string;
}

function toolError(error: unknown) {
  const message = error instanceof Error ? error.message : "request refused";
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

const channelId = z.string().min(2).max(64);
const messageTs = z.string().min(1).max(40);
const pageSize = z.number().int().min(1).max(200).optional();
const cursor = z.string().min(1).max(512).optional();

/** Slack history for the connected person.
 *
 * These tools read what the actor's own Slack account can read and nothing
 * more, because the BFF attaches that person's token. Reads are open to every
 * research agent; posting as the person stays with Mercury. The descriptions
 * carry the reach rule: thread context first, wider search only when the
 * request points outside the conversation at hand. */
export function registerSlackTools(server: McpServer, agent: Agent, context: SlackToolContext): void {
  const { client, actorAssertion } = context;

  server.registerTool(
    "slack_search",
    {
      description: "Search Slack across the channels the connected person can read. Use it when the request points outside the current conversation (an earlier discussion, another channel, last week). Slack query syntax works: in:#channel, from:@person, before:2026-11-01, after:2026-11-30, and quoted phrases. Returns channel, timestamp, author, text, and permalink; read the surrounding thread with slack_thread_replies before summarising.",
      inputSchema: { query: z.string().min(1).max(512), count: z.number().int().min(1).max(100).optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ query, count }) => {
      try {
        authorizeSlack(agent, "read");
        const result = await client.search(actorAssertion, { query, ...(count ? { count } : {}) });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "slack_list_channels",
    {
      description: "List the Slack channels the connected person is a member of (id, name, private or not, topic). Read-only, paginated. Use it to resolve a channel name the person mentioned to the id the history tools need.",
      inputSchema: { limit: pageSize, cursor },
      annotations: { readOnlyHint: true },
    },
    async ({ limit, cursor: startCursor }) => {
      try {
        authorizeSlack(agent, "read");
        const result = await client.listChannels(actorAssertion, {
          ...(limit ? { limit } : {}),
          ...(startCursor ? { cursor: startCursor } : {}),
        });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "slack_channel_history",
    {
      description: "Read a Slack channel's messages, newest first, bounded and paginated. `oldest` and `latest` are Slack timestamps that narrow the window, so a question about a specific day reads only that day. Read-only; use it when the conversation at hand does not contain what the person is asking about.",
      inputSchema: {
        channelId,
        oldest: messageTs.optional(),
        latest: messageTs.optional(),
        limit: pageSize,
        cursor,
      },
      annotations: { readOnlyHint: true },
    },
    async ({ channelId: channel, oldest, latest, limit, cursor: startCursor }) => {
      try {
        authorizeSlack(agent, "read");
        const result = await client.history(actorAssertion, {
          channelId: channel,
          ...(oldest ? { oldest } : {}),
          ...(latest ? { latest } : {}),
          ...(limit ? { limit } : {}),
          ...(startCursor ? { cursor: startCursor } : {}),
        });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "slack_thread_replies",
    {
      description: "Read every reply in one Slack thread, given the channel and the thread's parent timestamp. Read-only, bounded and paginated. This is the tool for \"what did we say in that thread\" — prefer it over widening to channel history when the person named a specific discussion.",
      inputSchema: { channelId, ts: messageTs, limit: pageSize, cursor },
      annotations: { readOnlyHint: true },
    },
    async ({ channelId: channel, ts, limit, cursor: startCursor }) => {
      try {
        authorizeSlack(agent, "read");
        const result = await client.replies(actorAssertion, {
          channelId: channel,
          ts,
          ...(limit ? { limit } : {}),
          ...(startCursor ? { cursor: startCursor } : {}),
        });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return toolError(error);
      }
    },
  );

  if (!SLACK_PERMISSIONS[agent].includes("post")) return;

  server.registerTool(
    "slack_post_as_me",
    {
      description: "Post a message to Slack as the connected person. The message appears from them, not from Relay, and Slack adds no marker saying Relay wrote it, so only call this when the person explicitly asked you to post on their behalf. Never post proactively. Returns the channel and message timestamp.",
      inputSchema: {
        channelId,
        text: z.string().min(1).max(4_000),
        threadTs: messageTs.optional(),
      },
    },
    async ({ channelId: channel, text, threadTs }) => {
      try {
        authorizeSlack(agent, "post");
        const result = await client.postMessage(actorAssertion, {
          channelId: channel,
          text,
          ...(threadTs ? { threadTs } : {}),
        });
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return toolError(error);
      }
    },
  );
}
