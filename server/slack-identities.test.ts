import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { SlackIdentityStore, type SlackMemberLookup } from "./slack-identities.ts";

const dirs: string[] = [];

function makeStore(ttlMs = 300_000): { store: SlackIdentityStore; advance: (ms: number) => void; now: { value: number } } {
  const root = mkdtempSync(join(tmpdir(), "relay-slack-identities-"));
  dirs.push(root);
  const now = { value: 1_000_000 };
  const store = new SlackIdentityStore({
    file: join(root, "slack", "slack-identities.json"),
    ttlMs,
    now: () => now.value,
  });
  return { store, now, advance: (ms) => { now.value += ms; } };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Slack identity store", () => {
  it.skipIf(process.platform === "win32")("links a verified member and writes a private file", async () => {
    const { store } = makeStore();
    const identity = await store.link({
      teamId: "T1",
      userId: "U1",
      relayUserId: "22222222-2222-4222-8222-222222222222",
      email: "Ada@Example.test",
      source: "lookup",
    });

    expect(identity.email).toBe("ada@example.test");
    expect(store.get("T1", "U1")?.relayUserId).toBe(identity.relayUserId);
    expect(statSync(store.file).mode & 0o777).toBe(0o600);
    expect(statSync(join(store.file, "..")).mode & 0o777).toBe(0o700);
  });

  it("uses the cache inside the TTL and rechecks after it", async () => {
    const { store, advance } = makeStore(1_000);
    let lookups = 0;
    const lookup = async (): Promise<SlackMemberLookup> => {
      lookups += 1;
      return { kind: "member", userId: "22222222-2222-4222-8222-222222222222" };
    };

    const first = await store.authorize({ teamId: "T1", userId: "U1", email: "ada@example.test", lookup });
    expect(first.kind).toBe("member");
    if (first.kind !== "member") throw new Error("expected a member");
    expect(first.identity).toMatchObject({
      userId: "U1",
      relayUserId: "22222222-2222-4222-8222-222222222222",
      source: "lookup",
    });
    expect(lookups).toBe(1);

    const cached = await store.authorize({ teamId: "T1", userId: "U1", email: "ada@example.test", lookup });
    expect(cached.kind).toBe("member");
    expect(lookups).toBe(1);

    advance(1_001);
    const refreshed = await store.authorize({ teamId: "T1", userId: "U1", email: "ada@example.test", lookup });
    expect(refreshed.kind).toBe("member");
    expect(lookups).toBe(2);
  });

  it("revokes a mapping on a definitive not_member", async () => {
    const { store } = makeStore(0);
    await store.link({ teamId: "T1", userId: "U1", relayUserId: "u1", email: "ada@example.test", source: "lookup" });

    const outcome = await store.authorize({
      teamId: "T1",
      userId: "U1",
      email: "ada@example.test",
      lookup: async () => ({ kind: "not_member" }),
    });

    expect(outcome.kind).toBe("not_member");
    expect(store.get("T1", "U1")).toBeUndefined();
  });

  it("keeps the mapping on an unavailable lookup and fails closed", async () => {
    const { store } = makeStore(0);
    await store.link({ teamId: "T1", userId: "U1", relayUserId: "u1", email: "ada@example.test", source: "lookup" });

    const outcome = await store.authorize({
      teamId: "T1",
      userId: "U1",
      email: "ada@example.test",
      lookup: async () => ({ kind: "unavailable", reason: "timeout" }),
    });

    expect(outcome).toEqual({ kind: "unavailable", reason: "timeout" });
    expect(store.get("T1", "U1")).toBeDefined();
  });

  it("refuses to rebind an existing Slack user to a different Relay user", async () => {
    const { store } = makeStore(0);
    await store.link({ teamId: "T1", userId: "U1", relayUserId: "u1", email: "ada@example.test", source: "lookup" });

    const outcome = await store.authorize({
      teamId: "T1",
      userId: "U1",
      email: "ada@example.test",
      lookup: async () => ({ kind: "member", userId: "u2" }),
    });

    expect(outcome.kind).toBe("not_member");
    expect(store.get("T1", "U1")).toBeUndefined();
  });

  it("drops the removed single-user fallback records on load", () => {
    const root = mkdtempSync(join(tmpdir(), "relay-slack-identities-"));
    dirs.push(root);
    const file = join(root, "slack", "slack-identities.json");
    mkdirSync(join(root, "slack"), { recursive: true });
    writeFileSync(file, JSON.stringify({
      version: 1,
      identities: [{
        teamId: "T1",
        userId: "U1",
        relayUserId: "u1",
        email: "ada@example.test",
        verifiedAt: 1,
        lastAuthorizedAt: 1,
        source: "single-user",
      }],
    }));

    const store = new SlackIdentityStore({ file, ttlMs: 300_000 });
    expect(store.get("T1", "U1")).toBeUndefined();
  });

  it("serializes concurrent writes without losing a mapping", async () => {
    const { store } = makeStore();
    await Promise.all([
      store.link({ teamId: "T1", userId: "U1", relayUserId: "u1", email: "a@example.test", source: "lookup" }),
      store.link({ teamId: "T1", userId: "U2", relayUserId: "u2", email: "b@example.test", source: "lookup" }),
    ]);

    const reloaded = new SlackIdentityStore({ file: store.file, ttlMs: 300_000 });
    expect(reloaded.entries().map((entry) => entry.userId).sort()).toEqual(["U1", "U2"]);
  });
});
