import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";

import { SlackConnectionStore } from "./slack-connections.ts";
import {
  handleInternalSlack,
  INTERNAL_SLACK_CHANNELS,
  INTERNAL_SLACK_HISTORY,
  INTERNAL_SLACK_POST,
  INTERNAL_SLACK_REPLIES,
  INTERNAL_SLACK_SEARCH,
} from "./slack-internal.ts";

const CAPABILITY = "internal-bff-capability-fixture-value-0000000000000000";
const ACTOR_SECRET = "internal-actor-secret-fixture-value-0000000000000000";
const TOKEN_KEY = Buffer.alloc(32, 0x53).toString("base64");
const USER_ID = "1457cb2a-7543-4b48-8854-a63cd160241f";
const OTHER_USER_ID = "f7cd9c1b-5f39-4892-b37e-baf8ae27c0c5";
const BOT_ID = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";
const THREAD_ID = "9c858901-8a57-4791-81fe-4c455b099bc9";
const TEAM_ID = "T01234567";
const OTHER_TEAM_ID = "T07654321";
const CHANNEL_ID = "C01234567";
const MESSAGE_TS = "1763012345.000100";

interface SeenCall {
  method: string;
  token: string;
  params: URLSearchParams;
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

function actorAssertion(userId: string, agent: string): string {
  const issuedAt = Math.floor(Date.now() / 1000);
  const signature = createHmac("sha256", ACTOR_SECRET)
    .update(JSON.stringify(["relay-actor", userId, issuedAt, BOT_ID, THREAD_ID, agent]))
    .digest("base64url");
  return JSON.stringify({ userId, issuedAt, botId: BOT_ID, threadId: THREAD_ID, agent, signature });
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** Stub Slack Web API. Records the bearer token and parameters of every call
 * so a test can prove which person's connection was used. */
function slackFetcher(seen: SeenCall[]) {
  return async (url: URL, init?: RequestInit): Promise<Response> => {
    const method = url.pathname.replace(/^\/api\//, "");
    const headers = new Headers(init?.headers);
    const token = (headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
    const params = typeof init?.body === "string"
      ? new URLSearchParams(init.body)
      : new URLSearchParams(url.search);
    seen.push({ method, token, params });

    if (method === "search.messages") {
      return json(200, {
        ok: true,
        messages: {
          total: 2,
          matches: [
            {
              type: "message",
              channel: { id: CHANNEL_ID, name: "deals", is_private: false },
              ts: MESSAGE_TS,
              user: "U01",
              text: "term sheet landed for Nakato",
              permalink: "https://houseof434.slack.com/archives/C01234567/p1763012345000100",
            },
            {
              type: "im",
              channel: { id: "D01234567", name: "U02", is_private: true },
              ts: "1763012300.000200",
              user: "U02",
              text: "a direct message that must never surface",
            },
          ],
        },
      });
    }
    if (method === "conversations.list") {
      return json(200, {
        ok: true,
        channels: [
          { id: CHANNEL_ID, name: "deals", is_private: false, is_member: true, topic: { value: "Pipeline" } },
          { id: "D01234567", name: "dm", is_private: true, is_member: true },
          { id: "invalid", name: "malformed" },
        ],
        response_metadata: { next_cursor: "" },
      });
    }
    if (method === "conversations.history" || method === "conversations.replies") {
      return json(200, {
        ok: true,
        messages: [
          { ts: MESSAGE_TS, user: "U01", text: "what we agreed", reply_count: 2, thread_ts: MESSAGE_TS },
          { ts: "not-a-ts", text: "malformed" },
        ],
        has_more: false,
        response_metadata: { next_cursor: "" },
      });
    }
    if (method === "chat.postMessage") {
      return json(200, { ok: true, channel: params.get("channel"), ts: "1763012400.000300" });
    }
    return json(200, { ok: false, error: "unknown_method" });
  };
}

async function createFixture(input: { otherToken?: string } = {}) {
  const seen: SeenCall[] = [];
  const dataDir = mkdtempSync(join(tmpdir(), "relay-slack-internal-"));
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
  const connections = new SlackConnectionStore({ dataDir, encryptionKey: TOKEN_KEY });
  await connections.save({
    userId: USER_ID,
    teamId: TEAM_ID,
    teamName: "House of 434",
    accessToken: "xoxp-user-a-token",
  });
  if (input.otherToken) {
    await connections.save({
      userId: OTHER_USER_ID,
      teamId: OTHER_TEAM_ID,
      accessToken: input.otherToken,
    });
  }
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void handleInternalSlack(req, res, new URL(req.url ?? "/", "http://bff.test").pathname, {
      capability: CAPABILITY,
      actorSecret: ACTOR_SECRET,
      connections,
      fetcher: slackFetcher(seen) as typeof fetch,
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  cleanups.push(() => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  }));
  return { port, seen };
}

async function post(
  port: number,
  path: string,
  userId: string,
  agent: string,
  body: unknown,
): Promise<{ status: number; body: unknown }> {
  const response = await fetch(new URL(path, `http://127.0.0.1:${port}`), {
    method: "POST",
    headers: {
      authorization: `Bearer ${CAPABILITY}`,
      "x-relay-actor-user": actorAssertion(userId, agent),
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as unknown };
}

test("search uses the actor's own token and drops direct messages", async () => {
  const { port, seen } = await createFixture();
  const { status, body } = await post(port, INTERNAL_SLACK_SEARCH, USER_ID, "scout", { query: "Nakato" });
  assert.equal(status, 200);
  const matches = (body as { matches: Array<{ text: string; channel: { id: string } }> }).matches;
  assert.equal(matches.length, 1);
  assert.equal(matches[0]!.channel.id, CHANNEL_ID);
  assert.ok(!matches.some((match) => match.text.includes("direct message")));
  assert.equal(seen[0]!.method, "search.messages");
  assert.equal(seen[0]!.token, "xoxp-user-a-token");
  assert.equal(seen[0]!.params.get("query"), "Nakato");
});

test("each person's call carries their own connection, never another's", async () => {
  const { port, seen } = await createFixture({ otherToken: "xoxp-user-b-token" });
  const mine = await post(port, INTERNAL_SLACK_SEARCH, USER_ID, "scout", { query: "deals" });
  const theirs = await post(port, INTERNAL_SLACK_SEARCH, OTHER_USER_ID, "scout", { query: "deals" });
  assert.equal(mine.status, 200);
  assert.equal(theirs.status, 200);
  assert.deepEqual(seen.map((call) => call.token), ["xoxp-user-a-token", "xoxp-user-b-token"]);
});

test("channel list keeps only addressable channels and reports the cursor", async () => {
  const { port } = await createFixture();
  const { status, body } = await post(port, INTERNAL_SLACK_CHANNELS, USER_ID, "curator", {});
  assert.equal(status, 200);
  const result = body as { channels: Array<{ id: string; isPrivate: boolean }>; nextCursor?: string };
  assert.deepEqual(result.channels.map((channel) => channel.id), [CHANNEL_ID]);
  assert.equal(result.channels[0]!.isPrivate, false);
  assert.equal(result.nextCursor, undefined);
});

test("history rejects a malformed channel before touching Slack", async () => {
  const { port, seen } = await createFixture();
  const { status } = await post(port, INTERNAL_SLACK_HISTORY, USER_ID, "scout", { channelId: "not-a-channel" });
  assert.equal(status, 400);
  assert.equal(seen.length, 0);
});

test("history and replies drop malformed timestamps and pass the cursor through", async () => {
  const { port, seen } = await createFixture();
  const history = await post(port, INTERNAL_SLACK_HISTORY, USER_ID, "scout", { channelId: CHANNEL_ID, limit: 25 });
  assert.equal(history.status, 200);
  const result = history.body as { messages: Array<{ ts: string }>; hasMore: boolean };
  assert.deepEqual(result.messages.map((message) => message.ts), [MESSAGE_TS]);
  assert.equal(result.hasMore, false);
  assert.equal(seen[0]!.params.get("channel"), CHANNEL_ID);
  assert.equal(seen[0]!.params.get("limit"), "25");

  const replies = await post(port, INTERNAL_SLACK_REPLIES, USER_ID, "scout", { channelId: CHANNEL_ID, ts: MESSAGE_TS });
  assert.equal(replies.status, 200);
  assert.equal(seen[1]!.method, "conversations.replies");
  assert.equal(seen[1]!.params.get("ts"), MESSAGE_TS);
});

test("only mercury may post, and the post lands in the named channel", async () => {
  const { port, seen } = await createFixture();
  const refused = await post(port, INTERNAL_SLACK_POST, USER_ID, "scout", { channelId: CHANNEL_ID, text: "hi" });
  assert.equal(refused.status, 403);
  assert.equal(seen.length, 0);

  const posted = await post(port, INTERNAL_SLACK_POST, USER_ID, "mercury", { channelId: CHANNEL_ID, text: "hi" });
  assert.equal(posted.status, 200);
  assert.deepEqual(posted.body, { channel: CHANNEL_ID, ts: "1763012400.000300" });
  assert.equal(seen[0]!.method, "chat.postMessage");
  assert.equal(seen[0]!.params.get("text"), "hi");
});

test("a person with no Slack connection gets 409 and no Slack call", async () => {
  const { port, seen } = await createFixture();
  const { status, body } = await post(port, INTERNAL_SLACK_SEARCH, OTHER_USER_ID, "scout", { query: "deals" });
  assert.equal(status, 409);
  assert.match(String((body as { error: string }).error), /not connected/);
  assert.equal(seen.length, 0);
});

test("a revoked Slack token surfaces as a reconnect message", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "relay-slack-internal-"));
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
  const connections = new SlackConnectionStore({ dataDir, encryptionKey: TOKEN_KEY });
  await connections.save({ userId: USER_ID, teamId: TEAM_ID, accessToken: "xoxp-revoked" });
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void handleInternalSlack(req, res, new URL(req.url ?? "/", "http://bff.test").pathname, {
      capability: CAPABILITY,
      actorSecret: ACTOR_SECRET,
      connections,
      fetcher: (async () => json(200, { ok: false, error: "token_revoked" })) as typeof fetch,
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  cleanups.push(() => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  }));

  const { status, body } = await post(port, INTERNAL_SLACK_SEARCH, USER_ID, "scout", { query: "deals" });
  assert.equal(status, 401);
  assert.match(String((body as { error: string }).error), /reconnect Slack/);
});
