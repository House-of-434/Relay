import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";

import { SlackConnectionStore, parseSlackTokenEncryptionKey, slackConnectionId } from "./slack-connections.ts";

const TOKEN_KEY = Buffer.alloc(32, 0x53).toString("base64");
const USER_ID = "1457cb2a-7543-4b48-8854-a63cd160241f";
const OTHER_USER_ID = "f7cd9c1b-5f39-4892-b37e-baf8ae27c0c5";
const TEAM_ID = "T01234567";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

function store(): { store: SlackConnectionStore; dataDir: string } {
  const dataDir = mkdtempSync(join(tmpdir(), "relay-slack-connections-"));
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
  return { store: new SlackConnectionStore({ dataDir, encryptionKey: TOKEN_KEY }), dataDir };
}

test("a saved connection lists its metadata and returns the token only on demand", async () => {
  const { store: connections } = store();
  const saved = await connections.save({
    userId: USER_ID,
    teamId: TEAM_ID,
    teamName: "House of 434",
    slackUserId: "U01234567",
    scopes: "channels:history chat:write",
    accessToken: "xoxp-secret-token",
  });
  assert.equal(saved.id, slackConnectionId(USER_ID, TEAM_ID));

  const listed = await connections.list(USER_ID);
  assert.equal(listed.length, 1);
  assert.equal(listed[0]!.teamName, "House of 434");
  assert.ok(!Object.hasOwn(listed[0]!, "accessToken"));
  assert.ok(!JSON.stringify(listed).includes("xoxp-secret-token"));

  assert.equal(await connections.accessTokenForDefault(USER_ID), "xoxp-secret-token");
});

test("the stored file holds ciphertext, not the token", async () => {
  const { store: connections, dataDir } = store();
  await connections.save({ userId: USER_ID, teamId: TEAM_ID, accessToken: "xoxp-secret-token" });
  const raw = await readFile(join(dataDir, "slack-connections.json"), "utf8");
  assert.ok(!raw.includes("xoxp-secret-token"));
  assert.match(raw, /ciphertext/);
});

test("saving the same user and team replaces the token instead of adding a row", async () => {
  const { store: connections } = store();
  const first = await connections.save({ userId: USER_ID, teamId: TEAM_ID, accessToken: "xoxp-first" });
  const second = await connections.save({ userId: USER_ID, teamId: TEAM_ID, accessToken: "xoxp-second" });
  assert.equal(first.id, second.id);
  assert.equal((await connections.list(USER_ID)).length, 1);
  assert.equal(await connections.accessTokenForDefault(USER_ID), "xoxp-second");
});

test("connections are scoped to the person who saved them", async () => {
  const { store: connections } = store();
  const mine = await connections.save({ userId: USER_ID, teamId: TEAM_ID, accessToken: "xoxp-mine" });
  assert.deepEqual(await connections.list(OTHER_USER_ID), []);
  assert.equal(await connections.accessTokenForDefault(OTHER_USER_ID), undefined);
  assert.equal(await connections.delete(OTHER_USER_ID, mine.id), "not-found");
  assert.equal(await connections.delete(USER_ID, mine.id), "deleted");
  assert.deepEqual(await connections.list(USER_ID), []);
});

test("a tampered token cannot be decrypted", async () => {
  const { store: connections, dataDir } = store();
  await connections.save({ userId: USER_ID, teamId: TEAM_ID, accessToken: "xoxp-secret-token" });
  const file = join(dataDir, "slack-connections.json");
  const parsed = JSON.parse(await readFile(file, "utf8")) as {
    connections: Array<{ userId: string; accessToken: { ciphertext: string } }>;
  };
  // Move the ciphertext to another user: the AAD binds it to the original one.
  parsed.connections[0]!.userId = OTHER_USER_ID;
  await writeFile(file, JSON.stringify(parsed), "utf8");
  await assert.rejects(() => new SlackConnectionStore({ dataDir, encryptionKey: TOKEN_KEY }).accessTokenForDefault(OTHER_USER_ID));
});

test("an unusable key fails closed", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "relay-slack-connections-"));
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
  assert.throws(() => parseSlackTokenEncryptionKey(undefined), /unavailable/);
  assert.throws(() => parseSlackTokenEncryptionKey("not-a-key"), /invalid/);
  const connections = new SlackConnectionStore({ dataDir, encryptionKey: undefined });
  await assert.rejects(() => connections.save({ userId: USER_ID, teamId: TEAM_ID, accessToken: "xoxp-secret-token" }));
});
