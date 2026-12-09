import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";

import { GOOGLE_API_SCOPE_CATALOG, MissingGoogleApiScopesError, type GoogleApiGateway } from "./google-api.ts";
import { GoogleConnectionStore } from "./google-connections.ts";
import {
  handleInternalCalendar,
  INTERNAL_CALENDAR_EVENTS_CREATE,
  INTERNAL_CALENDAR_EVENTS_DELETE,
  INTERNAL_CALENDAR_EVENTS_LIST,
  INTERNAL_CALENDAR_EVENTS_LIST_JOIN,
  INTERNAL_CALENDAR_EVENTS_UPDATE,
  isInternalCalendarPath,
} from "./calendar-internal.ts";

const CAPABILITY = "internal-bff-capability-fixture-value-0000000000000000";
const ACTOR_SECRET = "internal-actor-secret-fixture-value-0000000000000000";
const WRONG_SECRET = "internal-actor-secret-WRONG-0000000000000000000000";
const TOKEN_KEY = "a".repeat(64);
const USER_ID = "1457cb2a-7543-4b48-8854-a63cd160241f";
const OTHER_USER_ID = "f7cd9c1b-5f39-4892-b37e-baf8ae27c0c5";
const USER_EMAIL = "one@example.com";
const RANGE = { timeMin: "2026-01-01T00:00:00Z", timeMax: "2026-01-08T00:00:00Z" };

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const BOT_ID = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";
const THREAD_ID = "9c858901-8a57-4791-81fe-4c455b099bc9";

function actorAssertion(userId: string, _email?: string, issuedAt = Math.floor(Date.now() / 1000)): string {
  const signature = createHmac("sha256", ACTOR_SECRET)
    .update(JSON.stringify(["relay-actor", userId, issuedAt, BOT_ID, THREAD_ID, "mercury"]))
    .digest("base64url");
  return JSON.stringify({ userId, issuedAt, botId: BOT_ID, threadId: THREAD_ID, agent: "mercury", signature });
}

interface CalendarCall { userId: string; accountId: string; operation: string; params: Record<string, unknown> }

interface SeededEvent {
  id?: string;
  summary?: string;
  organizer?: { email?: string; self?: boolean };
  attendees?: Array<Record<string, unknown>>;
}

function calendarGateway(
  calls: CalendarCall[],
  behaviour: "ok" | "fail" = "ok",
  seeded: SeededEvent = {},
): GoogleApiGateway {
  const existing = {
    id: seeded.id ?? "event-1",
    summary: seeded.summary ?? "Design review",
    organizer: seeded.organizer ?? { email: "one@example.com", self: true },
    attendees: seeded.attendees ?? [
      { email: "one@example.com", responseStatus: "accepted", self: true, organizer: true },
      { email: "friend@example.test", responseStatus: "needsAction" },
    ],
    start: { dateTime: "2026-01-05T09:00:00Z" },
    end: { dateTime: "2026-01-05T09:30:00Z" },
  };
  const client = {
    events: {
      list: async (params: Record<string, unknown>) => {
        calls.push({ userId: "", accountId: "", operation: "events.list", params });
        if (behaviour === "fail") throw new Error("provider exploded with a secret token in it");
        return { data: { items: [{ id: "event-1", summary: "Standup", start: { dateTime: "2026-01-05T09:00:00Z" }, end: { dateTime: "2026-01-05T09:30:00Z" } }] } };
      },
      get: async (params: Record<string, unknown>) => {
        calls.push({ userId: "", accountId: "", operation: "events.get", params });
        if (behaviour === "fail") throw new Error("provider exploded with a secret token in it");
        return { data: existing };
      },
      insert: async (params: Record<string, unknown>) => {
        calls.push({ userId: "", accountId: "", operation: "events.insert", params });
        if (behaviour === "fail") throw new Error("provider exploded with a secret token in it");
        return { data: {
          id: "created-1",
          summary: "New",
          start: { dateTime: "2026-01-06T09:00:00Z" },
          end: { dateTime: "2026-01-06T10:00:00Z" },
          hangoutLink: "https://meet.google.com/abc-defg-hij",
        } };
      },
      update: async (params: Record<string, unknown>) => {
        calls.push({ userId: "", accountId: "", operation: "events.update", params });
        if (behaviour === "fail") throw new Error("provider exploded with a secret token in it");
        return { data: { ...existing, ...(params.requestBody as Record<string, unknown> | undefined), id: String(params.eventId) } };
      },
      delete: async (params: Record<string, unknown>) => {
        calls.push({ userId: "", accountId: "", operation: "events.delete", params });
        if (behaviour === "fail") throw new Error("provider exploded with a secret token in it");
        return { data: {} };
      },
    },
  };
  return {
    withClient: async (
      userId: string,
      _service: string,
      _accountId: string,
      scopes: readonly string[],
      operation: (client: unknown) => unknown,
    ) => {
      calls.push({ userId, accountId: _accountId, operation: `withClient:${scopes.join("+")}`, params: {} });
      return operation(client);
    },
  } as unknown as GoogleApiGateway;
}

interface SeededAccount { userId: string; service: "gmail" | "google-calendar"; googleSub: string; email: string }

function readOnlyCalendarGateway(): GoogleApiGateway {
  return {
    withClient: async (
      _userId: string,
      _service: string,
      _accountId: string,
      scopes: readonly string[],
      _operation: (client: unknown) => unknown,
    ) => {
      if (!scopes.includes(GOOGLE_API_SCOPE_CATALOG["google-calendar"].read)) {
        throw new MissingGoogleApiScopesError([GOOGLE_API_SCOPE_CATALOG["google-calendar"].read]);
      }
      if (scopes.length === 1) return [];
      throw new MissingGoogleApiScopesError([GOOGLE_API_SCOPE_CATALOG["google-calendar"].eventsWrite as never]);
    },
  } as unknown as GoogleApiGateway;
}

async function createFixture(options: { gateway?: GoogleApiGateway; accounts?: SeededAccount[]; seeded?: SeededEvent } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "relay-calendar-internal-"));
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
  const store = new GoogleConnectionStore({ dataDir, encryptionKey: TOKEN_KEY });
  for (const account of options.accounts ?? []) {
    await store.save({ ...account, refreshToken: `refresh-token-for-${account.googleSub}` });
  }

  const calls: CalendarCall[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void handleInternalCalendar(req, res, new URL(req.url ?? "/", "http://bff.test").pathname, {
      googleApi: options.gateway ?? calendarGateway(calls, "ok", options.seeded),
      listAccounts: (userId) => store.list(userId),
      capability: CAPABILITY,
      actorSecret: ACTOR_SECRET,
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  cleanups.push(() => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  }));

  const call = (path: string, init: RequestInit = {}) => fetch(new URL(path, `http://127.0.0.1:${port}`), init);
  const post = (path: string, body: unknown, assertion: string, capability = CAPABILITY) =>
    call(path, {
      method: "POST",
      headers: {
        authorization: `Bearer ${capability}`,
        "x-relay-actor-user": assertion,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  const list = (assertion = actorAssertion(USER_ID, USER_EMAIL)) => post(INTERNAL_CALENDAR_EVENTS_LIST, RANGE, assertion);
  const listJoin = (body: unknown = RANGE, assertion = actorAssertion(USER_ID, USER_EMAIL)) =>
    post(INTERNAL_CALENDAR_EVENTS_LIST_JOIN, body, assertion);

  return { call, post, list, listJoin, calls };
}

test("the BFF derives the calendar from the verified actor and refuses one named in the request", async () => {
  const { list, calls } = await createFixture({
    accounts: [{ userId: USER_ID, service: "google-calendar", googleSub: "cal-sub", email: "one@example.com" }],
  });

  const injected = await list();
  assert.equal(injected.status, 200);
  assert.equal((await injected.json() as { calendar: { email: string } }).calendar.email, "one@example.com");

  const named = await createFixture({
    accounts: [{ userId: USER_ID, service: "google-calendar", googleSub: "cal-sub", email: "one@example.com" }],
  });
  const refused = await named.post(
    INTERNAL_CALENDAR_EVENTS_LIST,
    { ...RANGE, calendarId: "someone-elses-calendar", userId: OTHER_USER_ID },
    actorAssertion(USER_ID, USER_EMAIL),
  );
  assert.equal(refused.status, 400);
  assert.equal(calls.every((call) => call.userId === "" || call.userId === USER_ID), true);
});

const RICH_ITEM = {
  id: "instance-abc123",
  summary: "QBR",
  start: { dateTime: "2026-01-05T09:00:00Z" },
  end: { dateTime: "2026-01-05T09:30:00Z" },
  hangoutLink: "https://meet.google.com/abc-defg-hij",
  conferenceData: {
    entryPoints: [
      { entryPointType: "video", uri: "https://meet.google.com/abc-defg-hij", label: "Meet" },
      { entryPointType: "phone", uri: "tel:+1-555-0100", label: "Phone", passcode: "123 456 789" },
      { uri: "x".repeat(5000) },
      "not-an-entry",
    ],
  },
  recurringEventId: "series-1",
  originalStartTime: { dateTime: "2026-01-05T09:00:00Z" },
};

/** A gateway whose events.list returns the given item and optional extra data. */
function itemGateway(item: Record<string, unknown>, extra: Record<string, unknown> = {}): GoogleApiGateway {
  return {
    withClient: async (
      _userId: string,
      _service: string,
      _accountId: string,
      _scopes: readonly string[],
      operation: (client: unknown) => unknown,
    ) => operation({ events: { list: async () => ({ data: { items: [item], ...extra } }) } }),
  } as unknown as GoogleApiGateway;
}

test("the monitor join route carries the join surface the capture pipeline needs, bounded", async () => {
  const { listJoin } = await createFixture({
    gateway: itemGateway(RICH_ITEM),
    accounts: [{ userId: USER_ID, service: "google-calendar", googleSub: "cal-sub", email: "one@example.com" }],
  });
  const response = await listJoin();
  assert.equal(response.status, 200);
  const [event] = (await response.json() as { events: Array<Record<string, unknown>> }).events;
  assert.equal(event!.hangoutLink, "https://meet.google.com/abc-defg-hij");
  assert.equal(event!.recurringEventId, "series-1");
  assert.equal(event!.originalStartTime, "2026-01-05T09:00:00Z");
  const entryPoints = (event!.conferenceData as { entryPoints: Array<Record<string, unknown>> }).entryPoints;
  assert.equal(entryPoints.length, 3);
  assert.equal(entryPoints[1]!.passcode, "123 456 789");
  assert.equal((entryPoints[2]!.uri as string).length, 2048);
});

test("the agent calendar route never leaks the join surface (deploy-blocking)", async () => {
  const { list } = await createFixture({
    gateway: itemGateway(RICH_ITEM),
    accounts: [{ userId: USER_ID, service: "google-calendar", googleSub: "cal-sub", email: "one@example.com" }],
  });
  const response = await list();
  assert.equal(response.status, 200);
  const body = await response.json() as { events: Array<Record<string, unknown>> };
  const [event] = body.events;
  for (const field of ["hangoutLink", "conferenceData", "recurringEventId", "originalStartTime"]) {
    assert.equal(field in event!, false, `${field} must not reach an agent tool result`);
  }
  // Stronger than a projection pin: the serialized tool result must not carry a
  // provider URL anywhere, or a hostile invite could steer an agent into a join.
  const serialized = JSON.stringify(body);
  for (const host of ["meet.google.com", "zoom.us", "teams.microsoft.com", "teams.live.com"]) {
    assert.equal(serialized.includes(host), false, `${host} must not appear in the agent result`);
  }
});

test("the monitor join route passes skeletal cancelled events through; the agent route drops them", async () => {
  const cancelled = { id: "instance-abc123", status: "cancelled" };
  const join = await createFixture({
    gateway: itemGateway(cancelled),
    accounts: [{ userId: USER_ID, service: "google-calendar", googleSub: "cal-sub", email: "one@example.com" }],
  });
  const joinResponse = await join.listJoin();
  assert.equal(joinResponse.status, 200);
  const [event] = (await joinResponse.json() as { events: Array<Record<string, unknown>> }).events;
  assert.equal(event!.id, "instance-abc123");
  assert.equal(event!.status, "cancelled");

  const agent = await createFixture({
    gateway: itemGateway(cancelled),
    accounts: [{ userId: USER_ID, service: "google-calendar", googleSub: "cal-sub", email: "one@example.com" }],
  });
  const agentEvents = (await (await agent.list()).json() as { events: unknown[] }).events;
  assert.equal(agentEvents.length, 0);
});

test("sync and page tokens pass through on the join route and are refused on the agent route", async () => {
  const calls: Array<Record<string, unknown>> = [];
  const gateway = {
    withClient: async (
      _userId: string,
      _service: string,
      _accountId: string,
      _scopes: readonly string[],
      operation: (client: unknown) => unknown,
    ) => operation({
      events: {
        list: async (params: Record<string, unknown>) => {
          calls.push(params);
          return { data: { items: [], nextPageToken: "page-2", nextSyncToken: "sync-2" } };
        },
      },
    }),
  } as unknown as GoogleApiGateway;
  const { listJoin, post } = await createFixture({
    gateway,
    accounts: [{ userId: USER_ID, service: "google-calendar", googleSub: "cal-sub", email: "one@example.com" }],
  });

  const page = await listJoin({ ...RANGE, pageToken: "page-1" });
  assert.equal(page.status, 200);
  const pageBody = await page.json() as { nextPageToken?: string; nextSyncToken?: string };
  assert.equal(pageBody.nextPageToken, "page-2");
  assert.equal(pageBody.nextSyncToken, "sync-2");
  assert.equal(calls[0]!.pageToken, "page-1");

  const sync = await listJoin({ syncToken: "sync-1" });
  assert.equal(sync.status, 200);
  assert.equal(calls[1]!.syncToken, "sync-1");
  assert.equal("timeMin" in calls[1]!, false);

  // A sync token is never accepted on the agent route.
  const refused = await post(INTERNAL_CALENDAR_EVENTS_LIST, { syncToken: "sync-1" }, actorAssertion(USER_ID, USER_EMAIL));
  assert.equal(refused.status, 400);
});

test("an expired sync token is answered 410 so the monitor re-lists; a range error stays 502", async () => {
  const gone = () => {
    const error = new Error("Sync token is no longer valid") as Error & { code?: number };
    error.code = 410;
    throw error;
  };
  const gateway = {
    withClient: async (
      _userId: string,
      _service: string,
      _accountId: string,
      _scopes: readonly string[],
      operation: (client: unknown) => unknown,
    ) => operation({ events: { list: async () => gone() } }),
  } as unknown as GoogleApiGateway;
  const { listJoin, list } = await createFixture({
    gateway,
    accounts: [{ userId: USER_ID, service: "google-calendar", googleSub: "cal-sub", email: "one@example.com" }],
  });

  assert.equal((await listJoin({ syncToken: "stale" })).status, 410);
  // A 410 on a range listing is a provider failure, not a token to drop.
  assert.equal((await list()).status, 502);
});

test("every calendar route is addressed to the owner's primary calendar only", async () => {  const { post, calls } = await createFixture({
    accounts: [{ userId: USER_ID, service: "google-calendar", googleSub: "cal-sub", email: "one@example.com" }],
  });
  const assertion = actorAssertion(USER_ID, USER_EMAIL);

  await post(INTERNAL_CALENDAR_EVENTS_CREATE, {
    summary: "Design review",
    start: { dateTime: "2026-01-06T09:00:00Z" },
    end: { dateTime: "2026-01-06T10:00:00Z" },
  }, assertion);
  await post(INTERNAL_CALENDAR_EVENTS_UPDATE, { eventId: "event-1", summary: "Design review v2" }, assertion);
  await post(INTERNAL_CALENDAR_EVENTS_DELETE, { eventId: "event-1" }, assertion);

  const addressed = calls.filter((call) => call.params.calendarId !== undefined);
  // create, the plain update's single write, and the delete's read plus write.
  assert.equal(addressed.length, 4);
  assert.equal(addressed.every((call) => call.params.calendarId === "primary"), true);
  // The actor's email is never forwarded to Google as an authority.
  const serialized = JSON.stringify(calls);
  assert.equal(serialized.includes(OTHER_USER_ID), false);
  assert.equal(serialized.includes("refresh-token-for-"), false);
});

test("createMeet asks Google for a Meet link and returns it; a plain invite does neither", async () => {
  const { post, calls } = await createFixture({
    accounts: [{ userId: USER_ID, service: "google-calendar", googleSub: "cal-sub", email: "one@example.com" }],
  });
  const assertion = actorAssertion(USER_ID, USER_EMAIL);
  const times = {
    start: { dateTime: "2026-01-06T09:00:00Z" },
    end: { dateTime: "2026-01-06T10:00:00Z" },
  };

  const withMeet = await post(INTERNAL_CALENDAR_EVENTS_CREATE, { summary: "Interview", ...times, createMeet: true }, assertion);
  assert.equal(withMeet.status, 200);
  assert.equal((await withMeet.json() as { meetLink?: string }).meetLink, "https://meet.google.com/abc-defg-hij");

  const meetInsert = calls.find((call) => call.operation === "events.insert");
  assert.equal(meetInsert?.params.conferenceDataVersion, 1);
  const meetBody = meetInsert?.params.requestBody as Record<string, any>;
  assert.equal(meetBody.conferenceData.createRequest.conferenceSolutionKey.type, "hangoutsMeet");
  assert.match(meetBody.conferenceData.createRequest.requestId, /^[0-9a-f-]{36}$/);

  calls.length = 0;
  const plain = await post(INTERNAL_CALENDAR_EVENTS_CREATE, { summary: "Interview", ...times }, assertion);
  assert.equal(plain.status, 200);
  assert.equal((await plain.json() as { meetLink?: string }).meetLink, undefined);

  const plainInsert = calls.find((call) => call.operation === "events.insert");
  assert.equal(plainInsert?.params.conferenceDataVersion, undefined);
  const plainBody = plainInsert?.params.requestBody as Record<string, any>;
  assert.equal(plainBody.conferenceData, undefined);
});

test("reads require the read scope and every write requires the events scope", async () => {
  const { post, calls } = await createFixture({
    accounts: [{ userId: USER_ID, service: "google-calendar", googleSub: "cal-sub", email: "one@example.com" }],
  });
  const assertion = actorAssertion(USER_ID, USER_EMAIL);

  await post(INTERNAL_CALENDAR_EVENTS_LIST, RANGE, assertion);
  await post(INTERNAL_CALENDAR_EVENTS_CREATE, {
    summary: "Design review",
    start: { dateTime: "2026-01-06T09:00:00Z" },
    end: { dateTime: "2026-01-06T10:00:00Z" },
  }, assertion);
  await post(INTERNAL_CALENDAR_EVENTS_UPDATE, { eventId: "event-1", summary: "v2" }, assertion);
  await post(INTERNAL_CALENDAR_EVENTS_DELETE, { eventId: "event-1" }, assertion);

  assert.deepEqual(
    calls.filter((call) => call.operation.startsWith("withClient:")).map((call) => call.operation),
    [
      `withClient:${GOOGLE_API_SCOPE_CATALOG["google-calendar"].read}`,
      `withClient:${GOOGLE_API_SCOPE_CATALOG["google-calendar"].eventsWrite}`,
      `withClient:${GOOGLE_API_SCOPE_CATALOG["google-calendar"].eventsWrite}`,
      `withClient:${GOOGLE_API_SCOPE_CATALOG["google-calendar"].eventsWrite}`,
    ],
  );
});

test("missing or invalid capability is rejected before any Google work", async () => {
  const { post, calls } = await createFixture({
    accounts: [{ userId: USER_ID, service: "google-calendar", googleSub: "cal-sub", email: "one@example.com" }],
  });
  const assertion = actorAssertion(USER_ID, USER_EMAIL);

  assert.equal((await post(INTERNAL_CALENDAR_EVENTS_LIST, RANGE, assertion, "wrong-capability-value-long-enough-here")).status, 401);
  assert.equal((await post(INTERNAL_CALENDAR_EVENTS_DELETE, { eventId: "e" }, assertion, "wrong-capability-value-long-enough-here")).status, 401);
  assert.equal(calls.length, 0);
});

test("an assertion signed with another secret is rejected", async () => {
  const { list } = await createFixture({
    accounts: [{ userId: USER_ID, service: "google-calendar", googleSub: "cal-sub", email: "one@example.com" }],
  });
  const issuedAt = Math.floor(Date.now() / 1000);
  const resigned = JSON.stringify({
    userId: OTHER_USER_ID,
    email: "other@houseof434.com",
    issuedAt,
    signature: createHmac("sha256", WRONG_SECRET)
      .update(JSON.stringify([OTHER_USER_ID, "other@houseof434.com", issuedAt]))
      .digest("base64url"),
  });
  assert.equal((await list(resigned)).status, 401);
});

test("an expired actor assertion is rejected", async () => {
  const { list } = await createFixture({
    accounts: [{ userId: USER_ID, service: "google-calendar", googleSub: "cal-sub", email: "one@example.com" }],
  });
  assert.equal((await list(actorAssertion(USER_ID, USER_EMAIL, Math.floor(Date.now() / 1000) - 3600))).status, 401);
});

test("calendar ranges are bounded and ordered", async () => {
  const { post } = await createFixture({
    accounts: [{ userId: USER_ID, service: "google-calendar", googleSub: "cal-sub", email: "one@example.com" }],
  });
  const assertion = actorAssertion(USER_ID, USER_EMAIL);

  assert.equal((await post(INTERNAL_CALENDAR_EVENTS_LIST, { timeMin: "2026-01-08T00:00:00Z", timeMax: "2026-01-01T00:00:00Z" }, assertion)).status, 400);
  assert.equal((await post(INTERNAL_CALENDAR_EVENTS_LIST, { timeMin: "2026-01-01T00:00:00Z", timeMax: "2028-01-01T00:00:00Z" }, assertion)).status, 400);
  assert.equal((await post(INTERNAL_CALENDAR_EVENTS_LIST, { timeMin: "not-a-date", timeMax: "2026-01-08T00:00:00Z" }, assertion)).status, 400);
  // A duplicated bound is never silently honoured.
  assert.equal((await post(INTERNAL_CALENDAR_EVENTS_LIST, [RANGE], assertion)).status, 400);
});

test("unconnected and ambiguous actors fail clearly instead of guessing a calendar", async () => {
  const unconnected = await createFixture({ accounts: [] });
  assert.equal((await unconnected.list()).status, 404);

  const ambiguous = await createFixture({
    accounts: [
      { userId: USER_ID, service: "google-calendar", googleSub: "first", email: "first@example.com" },
      { userId: USER_ID, service: "google-calendar", googleSub: "second", email: "second@example.com" },
    ],
  });
  assert.equal((await ambiguous.list()).status, 409);
});

test("no token or raw provider error escapes the BFF", async () => {
  const { post } = await createFixture({
    gateway: calendarGateway([], "fail"),
    accounts: [{ userId: USER_ID, service: "google-calendar", googleSub: "cal-sub", email: "one@example.com" }],
  });
  const assertion = actorAssertion(USER_ID, USER_EMAIL);

  for (const [path, body] of [
    [INTERNAL_CALENDAR_EVENTS_LIST, RANGE],
    [INTERNAL_CALENDAR_EVENTS_DELETE, { eventId: "event-1" }],
  ] as const) {
    const response = await post(path, body, assertion);
    assert.equal(response.status, 502);
    const text = await response.text();
    assert.equal(text.includes("refresh-token-for-"), false);
    assert.equal(text.includes("provider exploded"), false);
    assert.equal(text.includes("secret token"), false);
  }
});

test("only the five calendar routes are reachable", () => {
  for (const path of [
    INTERNAL_CALENDAR_EVENTS_LIST,
    INTERNAL_CALENDAR_EVENTS_LIST_JOIN,
    INTERNAL_CALENDAR_EVENTS_CREATE,
    INTERNAL_CALENDAR_EVENTS_UPDATE,
    INTERNAL_CALENDAR_EVENTS_DELETE,
    ]) {
    assert.equal(isInternalCalendarPath(path), true);
    assert.equal(path.startsWith("/api/internal/"), true);
  }
  for (const path of [
    "/api/internal/calendar/acl/update",
    "/api/internal/calendar/freebusy",
    "/api/internal/gmail/messages/list",
    "/api/google/calendar/events",
  ]) {
    assert.equal(isInternalCalendarPath(path), false);
  }
});

test("the BFF accepts exactly the shapes the MCP tool schema advertises", async () => {
  // A mismatch here rejects a call the model was told it could make, which is
  // how a swap of two meetings failed on a nested timeZone and sendUpdates.
  const { post } = await createFixture({
    accounts: [{ userId: USER_ID, service: "google-calendar", googleSub: "cal-sub", email: "one@example.com" }],
  });
  const assertion = actorAssertion(USER_ID, USER_EMAIL);

  const accepted: Array<[string, unknown]> = [
    [INTERNAL_CALENDAR_EVENTS_CREATE, {
      summary: "Design review",
      start: { dateTime: "2026-10-02T19:00:00Z", timeZone: "America/New_York" },
      end: { dateTime: "2026-10-02T20:00:00Z", timeZone: "America/New_York" },
    }],
    [INTERNAL_CALENDAR_EVENTS_CREATE, {
      summary: "All day",
      start: { date: "2026-10-03" },
      end: { date: "2026-10-04" },
    }],
    [INTERNAL_CALENDAR_EVENTS_CREATE, {
      summary: "With guests",
      start: { dateTime: "2026-10-02T19:00:00Z", timeZone: "America/New_York" },
      end: { dateTime: "2026-10-02T20:00:00Z", timeZone: "America/New_York" },
      attendees: ["friend@example.test"],
      notify: "yes",
    }],
    [INTERNAL_CALENDAR_EVENTS_UPDATE, { eventId: "event-1", summary: "Moved" }],
    [INTERNAL_CALENDAR_EVENTS_UPDATE, {
      eventId: "event-1",
      start: { dateTime: "2026-10-02T19:00:00Z", timeZone: "America/New_York" },
      end: { dateTime: "2026-10-02T20:00:00Z", timeZone: "America/New_York" },
      notify: "default",
    }],
    [INTERNAL_CALENDAR_EVENTS_UPDATE, {
      eventId: "event-1",
      attendees: [{ email: "one@example.com", responseStatus: "declined", comment: "Out sick" }],
    }],
    [INTERNAL_CALENDAR_EVENTS_UPDATE, { eventId: "event-1", notify: "no", summary: "Quietly renamed" }],
    [INTERNAL_CALENDAR_EVENTS_DELETE, { eventId: "event-1", notify: "no" }],
  ];

  for (const [path, body] of accepted) {
    const response = await post(path, body, assertion);
    assert.equal(response.status, 200, `${path} ${JSON.stringify(body)} -> ${await response.clone().text()}`);
  }

  // Genuinely unknown fields are still refused rather than silently dropped, so
  // Google's own vocabulary never becomes a way in.
  for (const raw of [
    { eventId: "event-1", calendarId: "other" },
    { eventId: "event-1", sendUpdates: "all" },
    { eventId: "event-1", attendeesOmitted: true },
    { eventId: "event-1", changes: { summary: "x" } },
  ]) {
    const unknown = await post(INTERNAL_CALENDAR_EVENTS_UPDATE, raw, assertion);
    assert.equal(unknown.status, 400, `expected ${JSON.stringify(raw)} to be refused`);
  }
});

test("a read-only grant is refused with a reconnect instruction, not an opaque failure", async () => {
  const { post } = await createFixture({
    gateway: readOnlyCalendarGateway(),
    accounts: [{ userId: USER_ID, service: "google-calendar", googleSub: "cal-sub", email: "one@example.com" }],
  });
  const assertion = actorAssertion(USER_ID, USER_EMAIL);

  const update = await post(INTERNAL_CALENDAR_EVENTS_UPDATE, { eventId: "event-1", summary: "Moved" }, assertion);
  assert.equal(update.status, 409);
  assert.match((await update.text()).toLowerCase(), /reconnect/);

  // Reads still work on a read-only grant.
  assert.equal((await post(INTERNAL_CALENDAR_EVENTS_LIST, RANGE, assertion)).status, 200);
});

test("an attendee may answer for themselves but never change the guest list", async () => {
  const { post, calls } = await createFixture({
    accounts: [{ userId: USER_ID, service: "google-calendar", googleSub: "cal-sub", email: "one@example.com" }],
    seeded: {
      organizer: { email: "boss@example.test", self: false },
      attendees: [
        { email: "boss@example.test", organizer: true, self: false, responseStatus: "accepted" },
        { email: "one@example.com", self: true, responseStatus: "needsAction" },
        { email: "friend@example.test", responseStatus: "needsAction" },
      ],
    },
  });
  const assertion = actorAssertion(USER_ID, USER_EMAIL);
  const updates = () => calls.filter((call) => call.operation === "events.update").length;

  // Answering keeps every other guest's seat and changes only this entry.
  const answered = await post(INTERNAL_CALENDAR_EVENTS_UPDATE, {
    eventId: "event-1",
    attendees: [{ email: "one@example.com", responseStatus: "declined", comment: "Out sick" }],
  }, assertion);
  assert.equal(answered.status, 200);
  const update = calls.find((call) => call.operation === "events.update")!;
  const sent = (update.params.requestBody as { attendees: Array<Record<string, unknown>> }).attendees;
  assert.deepEqual(sent.map((entry) => entry.email), ["boss@example.test", "one@example.com", "friend@example.test"]);
  assert.equal(sent[1]!.responseStatus, "declined");
  assert.equal(sent[1]!.comment, "Out sick");
  assert.equal(sent[2]!.responseStatus, "needsAction");
  assert.equal(update.params.sendUpdates, "all");
  assert.equal(updates(), 1);

  // Another guest's response is personal to them.
  const foreign = await post(INTERNAL_CALENDAR_EVENTS_UPDATE, {
    eventId: "event-1",
    attendees: [{ email: "friend@example.test", responseStatus: "declined" }],
  }, assertion);
  assert.equal(foreign.status, 409);
  assert.match((await foreign.text()).toLowerCase(), /only change your own response/);
  assert.equal(calls.length, 3, "a refused response must not reach Google");

  // Adding and removing guests is the organizer's job.
  const added = await post(INTERNAL_CALENDAR_EVENTS_UPDATE, {
    eventId: "event-1",
    attendees: [{ email: "newcomer@example.test" }],
  }, assertion);
  assert.equal(added.status, 409);
  assert.match((await added.text()).toLowerCase(), /only the organizer can change the guest list/);

  const removed = await post(INTERNAL_CALENDAR_EVENTS_UPDATE, {
    eventId: "event-1",
    removeAttendees: ["friend@example.test"],
  }, assertion);
  assert.equal(removed.status, 409);
  assert.match((await removed.text()).toLowerCase(), /only the organizer can change the guest list/);
  assert.equal(updates(), 1);
});

test("an organizer may patch the guest list but answer only for themselves", async () => {
  const { post, calls } = await createFixture({
    accounts: [{ userId: USER_ID, service: "google-calendar", googleSub: "cal-sub", email: "one@example.com" }],
    seeded: {
      organizer: { email: "one@example.com", self: true },
      attendees: [
        { email: "one@example.com", responseStatus: "accepted", self: true, organizer: true },
        { email: "friend@example.test", responseStatus: "needsAction" },
        { email: "newcomer@example.test", responseStatus: "needsAction" },
      ],
    },
  });
  const assertion = actorAssertion(USER_ID, USER_EMAIL);
  const updates = () => calls.filter((call) => call.operation === "events.update").length;
  const latestAttendees = () => {
    const update = calls.filter((call) => call.operation === "events.update").at(-1)!;
    return (update.params.requestBody as { attendees: Array<Record<string, unknown>> }).attendees;
  };

  // Patching one entry leaves every unmentioned guest in place.
  const answered = await post(INTERNAL_CALENDAR_EVENTS_UPDATE, {
    eventId: "event-1",
    attendees: [{ email: "one@example.com", responseStatus: "declined" }],
  }, assertion);
  assert.equal(answered.status, 200);
  assert.deepEqual(latestAttendees().map((entry) => entry.email), [
    "one@example.com",
    "friend@example.test",
    "newcomer@example.test",
  ]);
  assert.equal(latestAttendees()[0]!.responseStatus, "declined");

  // Adding a guest appends them without disturbing the others.
  const added = await post(INTERNAL_CALENDAR_EVENTS_UPDATE, {
    eventId: "event-1",
    attendees: [{ email: "later@example.test" }],
  }, assertion);
  assert.equal(added.status, 200);
  assert.deepEqual(latestAttendees().map((entry) => entry.email), [
    "one@example.com",
    "friend@example.test",
    "newcomer@example.test",
    "later@example.test",
  ]);

  // removeAttendees drops only the named guest.
  const removed = await post(INTERNAL_CALENDAR_EVENTS_UPDATE, {
    eventId: "event-1",
    removeAttendees: ["friend@example.test"],
  }, assertion);
  assert.equal(removed.status, 200);
  assert.deepEqual(latestAttendees().map((entry) => entry.email), ["one@example.com", "newcomer@example.test"]);

  // An empty attendees array is a no-op, not a clear.
  const noop = await post(INTERNAL_CALENDAR_EVENTS_UPDATE, { eventId: "event-1", attendees: [] }, assertion);
  assert.equal(noop.status, 200);
  assert.deepEqual(latestAttendees().map((entry) => entry.email), [
    "one@example.com",
    "friend@example.test",
    "newcomer@example.test",
  ]);
  assert.equal(updates(), 4);

  // Answering for another guest is still refused, without a Google call.
  const before = calls.length;
  const foreign = await post(INTERNAL_CALENDAR_EVENTS_UPDATE, {
    eventId: "event-1",
    attendees: [{ email: "friend@example.test", responseStatus: "declined" }],
  }, assertion);
  assert.equal(foreign.status, 409);
  assert.match((await foreign.text()).toLowerCase(), /only change your own response/);
  assert.equal(calls.length, before, "a refused response must not reach Google");
});

test("guests are told by default, because a silent reschedule is the bug", async () => {
  const { post, calls } = await createFixture({
    accounts: [{ userId: USER_ID, service: "google-calendar", googleSub: "cal-sub", email: "one@example.com" }],
  });
  const assertion = actorAssertion(USER_ID, USER_EMAIL);

  await post(INTERNAL_CALENDAR_EVENTS_UPDATE, {
    eventId: "event-1",
    start: { dateTime: "2026-10-02T19:00:00Z" },
    end: { dateTime: "2026-10-02T20:00:00Z" },
  }, assertion);
  const moved = calls.find((call) => call.operation === "events.update")!;
  assert.equal(moved.params.sendUpdates, "all");

  // Only an explicit request to stay quiet suppresses it.
  await post(INTERNAL_CALENDAR_EVENTS_UPDATE, { eventId: "event-1", summary: "Quietly renamed", notify: "no" }, assertion);
  const quiet = calls.filter((call) => call.operation === "events.update").at(-1)!;
  assert.equal(quiet.params.sendUpdates, "none");
});

test("creating an event with guests invites them, and notify:no holds that back", async () => {
  const { post, calls } = await createFixture({
    accounts: [{ userId: USER_ID, service: "google-calendar", googleSub: "cal-sub", email: "one@example.com" }],
  });
  const assertion = actorAssertion(USER_ID, USER_EMAIL);

  const created = await post(INTERNAL_CALENDAR_EVENTS_CREATE, {
    summary: "Coffee",
    start: { dateTime: "2026-10-02T15:00:00Z" },
    end: { dateTime: "2026-10-02T16:00:00Z" },
    attendees: ["friend@example.test"],
  }, assertion);
  assert.equal(created.status, 200);
  const body = await created.json() as { invited: string[]; notifications: string };
  assert.equal(body.notifications, "all");
  assert.deepEqual(body.invited, ["friend@example.test"]);

  const insert = calls.find((call) => call.operation === "events.insert")!;
  assert.equal(insert.params.sendUpdates, "all");
  assert.deepEqual((insert.params.requestBody as { attendees: unknown[] }).attendees, [{ email: "friend@example.test" }]);

  // The user's own calendar is nobody else's business.
  const solo = await post(INTERNAL_CALENDAR_EVENTS_CREATE, {
    summary: "Focus",
    start: { dateTime: "2026-10-02T17:00:00Z" },
    end: { dateTime: "2026-10-02T18:00:00Z" },
  }, assertion);
  assert.equal((await solo.json() as { notifications: string }).notifications, "none");

  const held = await post(INTERNAL_CALENDAR_EVENTS_CREATE, {
    summary: "Coffee later",
    start: { dateTime: "2026-10-03T15:00:00Z" },
    end: { dateTime: "2026-10-03T16:00:00Z" },
    attendees: ["friend@example.test"],
    notify: "no",
  }, assertion);
  assert.equal((await held.json() as { notifications: string }).notifications, "none");
});

test("cancelling tells the guests, but only the organizer may do it", async () => {
  const organizer = await createFixture({
    accounts: [{ userId: USER_ID, service: "google-calendar", googleSub: "cal-sub", email: "one@example.com" }],
  });
  const cancelled = await organizer.post(INTERNAL_CALENDAR_EVENTS_DELETE, { eventId: "event-1" }, actorAssertion(USER_ID, USER_EMAIL));
  assert.equal(cancelled.status, 200);
  const removal = organizer.calls.find((call) => call.operation === "events.delete")!;
  assert.equal(removal.params.sendUpdates, "all");

  const guest = await createFixture({
    accounts: [{ userId: USER_ID, service: "google-calendar", googleSub: "cal-sub", email: "one@example.com" }],
    seeded: {
      organizer: { email: "boss@example.test", self: false },
      attendees: [{ email: "boss@example.test", organizer: true, self: false }],
    },
  });
  const refused = await guest.post(INTERNAL_CALENDAR_EVENTS_DELETE, { eventId: "event-1" }, actorAssertion(USER_ID, USER_EMAIL));
  assert.equal(refused.status, 409);
  assert.equal(guest.calls.some((call) => call.operation === "events.delete"), false);

  // Leaving one's own copy is still allowed; it just claims nothing.
  const quiet = await guest.post(INTERNAL_CALENDAR_EVENTS_DELETE, { eventId: "event-1", notify: "no" }, actorAssertion(USER_ID, USER_EMAIL));
  assert.equal(quiet.status, 200);
  assert.equal(guest.calls.find((call) => call.operation === "events.delete")!.params.sendUpdates, "none");
});

test("the sanitized event says who owns it and who each guest is", async () => {
  const { post } = await createFixture({
    accounts: [{ userId: USER_ID, service: "google-calendar", googleSub: "cal-sub", email: "one@example.com" }],
  });
  const response = await post(INTERNAL_CALENDAR_EVENTS_UPDATE, {
    eventId: "event-1",
    attendees: [
      { email: "one@example.com", responseStatus: "tentative" },
      { email: "friend@example.test" },
    ],
  }, actorAssertion(USER_ID, USER_EMAIL));

  const { event } = await response.json() as { event: Record<string, unknown> };
  assert.deepEqual(event.organizer, { email: "one@example.com", self: true });
  const attendees = event.attendees as Array<Record<string, unknown>>;
  assert.equal(attendees[0]!.self, true);
  assert.equal(attendees[0]!.organizer, true);
  assert.equal(attendees[1]!.responseStatus, "needsAction");
});

test("a plain edit costs one request; only an attendee change needs a read", async () => {
  // The read exists to merge guests, not to decide whether to notify: telling
  // Google to notify an event with no guests sends nothing.
  const plain = await createFixture({
    accounts: [{ userId: USER_ID, service: "google-calendar", googleSub: "cal-sub", email: "one@example.com" }],
  });
  const moved = await plain.post(INTERNAL_CALENDAR_EVENTS_UPDATE, {
    eventId: "event-1",
    start: { dateTime: "2026-10-02T19:00:00Z" },
    end: { dateTime: "2026-10-02T20:00:00Z" },
  }, actorAssertion(USER_ID, USER_EMAIL));
  assert.equal(moved.status, 200);
  assert.equal(plain.calls.some((call) => call.operation === "events.get"), false);
  assert.equal(plain.calls.filter((call) => call.operation === "events.update").length, 1);
  assert.equal((await moved.json() as { notifications: string }).notifications, "all");

  const rsvp = await createFixture({
    accounts: [{ userId: USER_ID, service: "google-calendar", googleSub: "cal-sub", email: "one@example.com" }],
  });
  await rsvp.post(INTERNAL_CALENDAR_EVENTS_UPDATE, {
    eventId: "event-1",
    attendees: [{ email: "one@example.com", responseStatus: "declined" }],
  }, actorAssertion(USER_ID, USER_EMAIL));
  assert.equal(rsvp.calls.some((call) => call.operation === "events.get"), true);
  assert.equal(rsvp.calls.filter((call) => call.operation === "events.update").length, 1);
});

test("a non-address attendee is refused instead of creating a silently uninvited guest", async () => {
  const { post, calls } = await createFixture({
    accounts: [{ userId: USER_ID, service: "google-calendar", googleSub: "cal-sub", email: "one@example.com" }],
  });
  const response = await post(INTERNAL_CALENDAR_EVENTS_CREATE, {
    summary: "Coffee",
    start: { dateTime: "2026-10-02T15:00:00Z" },
    end: { dateTime: "2026-10-02T16:00:00Z" },
    attendees: ["my friend Sam"],
  }, actorAssertion(USER_ID, USER_EMAIL));

  assert.equal(response.status, 400);
  assert.equal(calls.some((call) => call.operation === "events.insert"), false);
});
