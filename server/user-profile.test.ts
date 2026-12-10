import { describe, expect, it } from "vitest";

import { requiredScope } from "./request-auth.ts";
import { profileOwnerForRequest, resolveProfileOwner, userProfileOwner } from "./user-profile.ts";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const botA = { id: "bot-a", ownerUserId: A };
const botB = { id: "bot-b", ownerUserId: B };
const group = { memberIds: ["bot-a", "bot-b"], ownerUserId: A };

function lookup(overrides: Partial<Parameters<typeof resolveProfileOwner>[1]> = {}) {
  return {
    bot: (id: string) => [botA, botB].find((bot) => bot.id === id),
    botByThread: (threadId: string) => (threadId === "thread-a" ? botA : threadId === "thread-b" ? botB : undefined),
    groupByThread: (threadId: string) => (threadId === "room" ? group : undefined),
    group: (id: string) => (id === "room" ? group : undefined),
    ...overrides,
  };
}

describe("profile owner resolution", () => {
  it("keeps the persisted thread owner when a different bot is supplied", () => {
    expect(resolveProfileOwner({ threadId: "thread-a", botId: "bot-b" }, lookup(), true)).toEqual({ kind: "user", userId: A });
  });

  it("resolves each room member's own owner, never the room owner", () => {
    expect(resolveProfileOwner({ threadId: "room", botId: "bot-b" }, lookup(), true)).toEqual({ kind: "user", userId: B });
    expect(resolveProfileOwner({ threadId: "room", botId: "bot-a" }, lookup(), true)).toEqual({ kind: "user", userId: A });
  });

  it("uses the room owner only for a room-level operation", () => {
    expect(resolveProfileOwner({ threadId: "room" }, lookup(), true)).toEqual({ kind: "user", userId: A });
  });

  it("refuses a non-member bot and an unknown thread in a hosted workspace", () => {
    const missingMember = lookup({ bot: () => ({ id: "bot-c", ownerUserId: B }) });
    expect(resolveProfileOwner({ threadId: "room", botId: "bot-c" }, missingMember, true)).toBeNull();
    expect(resolveProfileOwner({ threadId: "missing", botId: "bot-a" }, lookup(), true)).toBeNull();
  });

  it("fails closed on missing or malformed persisted owners", () => {
    const malformed = lookup({
      botByThread: () => ({ id: "bot-a", ownerUserId: "not-a-uuid" }),
      bot: () => ({ id: "bot-a" }),
    });
    expect(resolveProfileOwner({ threadId: "thread-a" }, malformed, true)).toBeNull();
    expect(resolveProfileOwner({ botId: "bot-a" }, malformed, true)).toBeNull();
    expect(resolveProfileOwner({ botId: "missing" }, lookup(), true)).toBeNull();
  });

  it("uses the local profile only for ownerless desktop contexts", () => {
    expect(resolveProfileOwner({}, lookup(), false)).toEqual({ kind: "local" });
    expect(resolveProfileOwner({ threadId: "missing" }, lookup(), false)).toEqual({ kind: "local" });
    expect(resolveProfileOwner({}, lookup(), true)).toBeNull();
  });

  it("binds API requests to the signed-in account, not a bot or thread", () => {
    expect(profileOwnerForRequest({ kind: "session", session: { userId: B } }, true)).toEqual({ kind: "user", userId: B });
    expect(profileOwnerForRequest({ kind: "session", session: { userId: "bad" } }, true)).toBeNull();
    expect(profileOwnerForRequest({ kind: "loopback" }, true)).toBeNull();
    expect(profileOwnerForRequest({ kind: "loopback" }, false)).toEqual({ kind: "local" });
    expect(userProfileOwner(A.toUpperCase())).toEqual({ kind: "user", userId: A });
  });
});

describe("profile route scope", () => {
  it("allows only the caller's own profile paths to client sessions", () => {
    expect(requiredScope("GET", "/api/users/me/profile")).toBe("client");
    expect(requiredScope("PUT", "/api/users/me/profile")).toBe("client");
    expect(requiredScope("GET", "/api/users/me/profile/learned")).toBe("client");
    expect(requiredScope("POST", `/api/users/me/profile/learned/${"a".repeat(36)}/remove`)).toBe("client");
  });

  it("does not let a client reach another account or a near-miss path", () => {
    expect(requiredScope("GET", `/api/users/${A}/profile`)).toBe("admin");
    expect(requiredScope("GET", "/api/users/me/profile/extra")).toBe("admin");
    expect(requiredScope("GET", "/api/users/me/profile/")).toBe("admin");
    expect(requiredScope("DELETE", "/api/users/me/profile")).toBe("admin");
    expect(requiredScope("GET", "/api/profile/learned")).toBe("admin");
  });
});
