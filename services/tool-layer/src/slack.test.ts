import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { authorizeSlack, SLACK_PERMISSIONS } from "./domain/permissions.js";
import { NO_CONNECTORS, parseConnectorState } from "./infra/connector-state.js";
import type { RelaySlackClient } from "./infra/slack.js";
import { registerSlackTools } from "./mcp/slack-server.js";

test("slack capabilities follow the agent matrix: reads shared, posting mercury-only", () => {
  assert.deepEqual([...SLACK_PERMISSIONS.scout], ["read"]);
  assert.deepEqual([...SLACK_PERMISSIONS.mercury], ["read", "post"]);
  assert.deepEqual([...SLACK_PERMISSIONS.curator], ["read"]);
  assert.doesNotThrow(() => authorizeSlack("scout", "read"));
  assert.throws(() => authorizeSlack("scout", "post"), /slack post access denied/);
  assert.doesNotThrow(() => authorizeSlack("mercury", "post"));
  assert.throws(() => authorizeSlack("curator", "post"), /slack post access denied/);
});

test("connector state carries slack alongside github and notion and fails closed", () => {
  assert.deepEqual(NO_CONNECTORS.slack, { connected: false });
  assert.deepEqual(parseConnectorState({ slack: { connected: true } }), {
    github: { connected: false },
    notion: { connected: false },
    slack: { connected: true },
    gmail: { connected: false },
    calendar: { connected: false },
  });
  assert.deepEqual(parseConnectorState({}), NO_CONNECTORS);
});

const fakeClient = {
  async search() {
    return { matches: [{ channel: { id: "C01234567", isPrivate: false }, ts: "1763012345.000100", text: "Nakato" }], total: 1 };
  },
  async listChannels() {
    return { channels: [{ id: "C01234567", name: "deals", isPrivate: false, isMember: true }] };
  },
  async history() {
    return { messages: [], hasMore: false };
  },
  async replies() {
    return { messages: [], hasMore: false };
  },
  async postMessage() {
    return { channel: "C01234567", ts: "1763012400.000300" };
  },
} as unknown as RelaySlackClient;

const READ_TOOLS = [
  "slack_channel_history",
  "slack_list_channels",
  "slack_search",
  "slack_thread_replies",
];

async function toolNames(agent: "scout" | "mercury" | "curator"): Promise<string[]> {
  const server = new McpServer({ name: "slack-test", version: "0.1.0" });
  registerSlackTools(server, agent, { client: fakeClient, actorAssertion: "assertion" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "slack-test-client", version: "0.1.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const { tools } = await client.listTools();
    return tools.map((tool) => tool.name).sort();
  } finally {
    await client.close();
    await server.close();
  }
}

test("mercury sees the reads and the post-as-person tool", async () => {
  assert.deepEqual(await toolNames("mercury"), [...READ_TOOLS, "slack_post_as_me"].sort());
});

test("scout and curator see only the slack reads", async () => {
  assert.deepEqual(await toolNames("scout"), READ_TOOLS);
  assert.deepEqual(await toolNames("curator"), READ_TOOLS);
});

test("a scout post attempt fails closed at the tool", async () => {
  const server = new McpServer({ name: "slack-test", version: "0.1.0" });
  registerSlackTools(server, "scout", { client: fakeClient, actorAssertion: "assertion" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "slack-test-client", version: "0.1.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: "slack_post_as_me",
      arguments: { channelId: "C01234567", text: "posting as someone" },
    });
    assert.equal(result.isError, true);
  } finally {
    await client.close();
    await server.close();
  }
});

test("a read returns the connector's result as text", async () => {
  const server = new McpServer({ name: "slack-test", version: "0.1.0" });
  registerSlackTools(server, "curator", { client: fakeClient, actorAssertion: "assertion" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "slack-test-client", version: "0.1.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({ name: "slack_search", arguments: { query: "Nakato" } });
    assert.notEqual(result.isError, true);
    const content = result.content as Array<{ type: string; text?: string }>;
    assert.match(content[0]!.text ?? "", /Nakato/);
  } finally {
    await client.close();
    await server.close();
  }
});
