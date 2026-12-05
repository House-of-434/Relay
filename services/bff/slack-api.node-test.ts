import assert from "node:assert/strict";
import { test } from "node:test";

import {
  exchangeSlackCode,
  SLACK_USER_SCOPES,
  slackApiError,
  slackAuthorizeUrl,
  slackRequest,
} from "./slack-api.ts";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

test("the authorize URL asks for user scopes only", () => {
  const url = new URL(slackAuthorizeUrl({
    clientId: "1234.5678",
    redirectUri: "https://relay.example.com/api/slack/callback",
    state: "state-fixture",
  }));
  assert.equal(url.origin, "https://slack.com");
  assert.equal(url.pathname, "/oauth/v2/authorize");
  assert.equal(url.searchParams.get("client_id"), "1234.5678");
  assert.equal(url.searchParams.get("redirect_uri"), "https://relay.example.com/api/slack/callback");
  assert.equal(url.searchParams.get("state"), "state-fixture");
  assert.equal(url.searchParams.get("user_scope"), SLACK_USER_SCOPES.join(","));
  // No bot install: Relay's bot identity is configured on the harness.
  assert.equal(url.searchParams.has("scope"), false);
});

test("the exchange stores the user token and ignores the bot token", async () => {
  const seen: string[] = [];
  const exchanged = await exchangeSlackCode({
    code: "code-fixture",
    redirectUri: "https://relay.example.com/api/slack/callback",
    clientId: "1234.5678",
    clientSecret: "secret-fixture",
    fetcher: (async (url: URL, init?: RequestInit) => {
      seen.push(`${init?.method} ${url.pathname}`);
      const body = new URLSearchParams(String(init?.body ?? ""));
      assert.equal(body.get("code"), "code-fixture");
      assert.equal(body.get("client_id"), "1234.5678");
      assert.equal(body.get("client_secret"), "secret-fixture");
      return json(200, {
        ok: true,
        access_token: "xoxb-bot-token",
        team: { id: "T01234567", name: "House of 434" },
        authed_user: { id: "U01234567", access_token: "xoxp-user-token", scope: "channels:history chat:write" },
      });
    }) as typeof fetch,
  });
  assert.deepEqual(seen, ["POST /api/oauth.v2.access"]);
  assert.equal(exchanged.accessToken, "xoxp-user-token");
  assert.equal(exchanged.teamId, "T01234567");
  assert.equal(exchanged.teamName, "House of 434");
  assert.equal(exchanged.slackUserId, "U01234567");
  assert.equal(exchanged.scopes, "channels:history chat:write");
});

test("an exchange without a user authorization fails instead of storing a bot token", async () => {
  await assert.rejects(() => exchangeSlackCode({
    code: "code-fixture",
    redirectUri: "https://relay.example.com/api/slack/callback",
    clientId: "1234.5678",
    clientSecret: "secret-fixture",
    fetcher: (async () => json(200, {
      ok: true,
      access_token: "xoxb-bot-token",
      team: { id: "T01234567" },
    })) as typeof fetch,
  }), /no user authorization/);
});

test("reads go out as a GET query and posts as a form body, always with the bearer token", async () => {
  const seen: Array<{ method: string; token: string; query: string; body: string }> = [];
  const fetcher = (async (url: URL, init?: RequestInit) => {
    seen.push({
      method: init?.method ?? "GET",
      token: new Headers(init?.headers).get("authorization") ?? "",
      query: url.search,
      body: typeof init?.body === "string" ? init.body : "",
    });
    return json(200, { ok: true, messages: [] });
  }) as typeof fetch;

  await slackRequest({
    accessToken: "xoxp-user-token",
    method: "conversations.history",
    query: { channel: "C01234567", limit: 25 },
    fetcher,
  });
  await slackRequest({
    accessToken: "xoxp-user-token",
    method: "chat.postMessage",
    body: { channel: "C01234567", text: "hello" },
    fetcher,
  });

  assert.equal(seen[0]!.method, "GET");
  assert.equal(seen[0]!.query, "?channel=C01234567&limit=25");
  assert.equal(seen[0]!.token, "Bearer xoxp-user-token");
  assert.equal(seen[1]!.method, "POST");
  assert.equal(seen[1]!.body, "channel=C01234567&text=hello");
});

test("a Slack ok:false becomes an actionable error, never a silent success", async () => {
  await assert.rejects(() => slackRequest({
    accessToken: "xoxp-user-token",
    method: "conversations.list",
    fetcher: (async () => json(200, { ok: false, error: "missing_scope" })) as typeof fetch,
  }), /has not granted this connection the scope/);

  const revoked = slackApiError("token_revoked", 200);
  assert.equal(revoked.status, 401);
  assert.match(revoked.message, /reconnect Slack/);
  assert.equal(slackApiError("ratelimited", 200).status, 429);
  assert.equal(slackApiError("channel_not_found", 200).status, 404);
  assert.equal(slackApiError("mystery_error", 200).status, 502);

  // Nothing this module throws may echo the token it was given.
  await assert.rejects(async () => slackRequest({
    accessToken: "xoxp-must-not-leak",
    method: "conversations.list",
    fetcher: (async () => json(500, { ok: false, error: "fatal_error" })) as typeof fetch,
  }), (error: Error) => !error.message.includes("xoxp-must-not-leak"));
});

test("a non-token string never reaches Slack", async () => {
  let called = false;
  await assert.rejects(() => slackRequest({
    accessToken: "not-a-token",
    method: "conversations.list",
    fetcher: (async () => {
      called = true;
      return json(200, { ok: true });
    }) as typeof fetch,
  }), /no usable user token/);
  assert.equal(called, false);
});
