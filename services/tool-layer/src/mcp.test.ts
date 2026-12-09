import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { createRelayToolServer } from "./index.js";
import { signActorAssertion } from "./infra/actor-assertion.js";
import type { RelayDatabase } from "./infra/database.js";

const SECRET = "actor-secret-that-is-at-least-thirty-two-bytes";
const BOT_ID = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";
const THREAD_ID = "9c858901-8a57-4791-81fe-4c455b099bc9";
const BFF_CAPABILITY = "test-bff-capability-that-is-at-least-32-bytes";

/** Stand in for the BFF's connector-state route so the gate can be exercised
 * without a real BFF. Every MCP POST reads the state once. */
async function withConnectorState<T>(
  state: Record<string, { connected: boolean }>,
  run: (requests: string[]) => Promise<T>,
): Promise<T> {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    if (request.method === "POST" && request.url === "/api/internal/connectors/state") {
      assert.equal(request.headers.authorization, `Bearer ${BFF_CAPABILITY}`);
      requests.push(request.headers["x-relay-actor-user"] as string ?? "");
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(state));
      return;
    }
    response.statusCode = 404;
    response.end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const previousUrl = process.env.RELAY_BFF_INTERNAL_URL;
  const previousCapability = process.env.RELAY_BFF_CAPABILITY;
  process.env.RELAY_BFF_INTERNAL_URL = `http://127.0.0.1:${address.port}`;
  process.env.RELAY_BFF_CAPABILITY = BFF_CAPABILITY;
  try {
    return await run(requests);
  } finally {
    if (previousUrl === undefined) delete process.env.RELAY_BFF_INTERNAL_URL;
    else process.env.RELAY_BFF_INTERNAL_URL = previousUrl;
    if (previousCapability === undefined) delete process.env.RELAY_BFF_CAPABILITY;
    else process.env.RELAY_BFF_CAPABILITY = previousCapability;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const ALL_DISCONNECTED = {
  github: { connected: false },
  notion: { connected: false },
  slack: { connected: false },
  gmail: { connected: false },
  calendar: { connected: false },
};

test("HTTP MCP exposes agent-scoped tools and keeps agent permissions server-bound", async () => {
  const userId = "1457cb2a-7543-4b48-8854-a63cd160241f";
  const assertionFor = (agent: "scout" | "mercury" | "curator") =>
    signActorAssertion({ userId, botId: BOT_ID, threadId: THREAD_ID, agent }, SECRET);
  const assertion = assertionFor("scout");
  const calls: Array<{ method: string; args: unknown[] }> = [];
  let failRead = false;
  const database = {
    async verifyRelayProject() {},
    authenticateActorAssertion(value: string) {
      return JSON.parse(value) as { userId: string; botId: string; threadId: string; agent: string; issuedAt: number };
    },
    async read(...args: unknown[]) {
      calls.push({ method: "read", args });
      if (failRead) throw new Error("database unavailable");
      return [{ id: "company-1", name: "Acme", status: "active" }];
    },
    async write(...args: unknown[]) {
      calls.push({ method: "write", args });
      return { id: "company-1" };
    },
  } as unknown as RelayDatabase;

  const server = await createRelayToolServer(database, 0);
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const client = new Client({ name: "relay-tools-test", version: "0.1.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp/scout`), {
    requestInit: { headers: { "x-relay-actor-user": assertion } },
  });

  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name).sort(), ["arxiv_get", "arxiv_search", "browser_act", "browser_extract", "browser_open", "browser_read", "browser_request_human", "browser_upgrade_headful", "find_teammate", "get_meeting_transcript", "relay_read", "relay_write", "search_meetings", "web_fetch", "web_search"]);

    const read = await client.callTool({ name: "relay_read", arguments: { table: "app.companies", limit: 3 } });
    assert.equal(read.isError, undefined);
    assert.equal(calls[0]?.method, "read");
    assert.equal(calls[0]?.args[0], "relay");

    const applications = await client.callTool({
      name: "relay_read",
      arguments: { table: "public.applications", filters: { role: "founder" }, limit: 3 },
    });
    assert.equal(applications.isError, undefined);
    assert.equal(calls.at(-1)?.args[0], "relay");

    failRead = true;
    const readFailure = await client.callTool({ name: "relay_read", arguments: { table: "app.companies" } });
    assert.equal(readFailure.isError, true);
    failRead = false;

    const denied = await client.callTool({
      name: "relay_write",
      arguments: {
        table: "history.generated_docs",
        operation: "insert",
        data: { kind: "brief", body: "forged" },
        agent: "curator",
      },
    });
    assert.equal(denied.isError, true);
    assert.equal(calls.some((call) => call.method === "write"), false);

    const mercuryClient = new Client({ name: "relay-mercury-test", version: "0.1.0" });
    const mercuryTransport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp/mercury`), {
      requestInit: { headers: { "x-relay-actor-user": assertionFor("mercury") } },
    });
    try {
      await mercuryClient.connect(mercuryTransport);
      const safetyRead = await mercuryClient.callTool({
        name: "relay_read",
        arguments: { table: "public.email_unsubscribe_tokens", filters: { email: "recipient@example.com" } },
      });
      assert.equal(safetyRead.isError, true);
      assert.equal(calls.filter((call) => call.method === "read").length, 3);
    } finally {
      await mercuryClient.close();
    }
  } finally {
    await client.close();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("find_teammate resolves a name to an email and returns no invented match", async () => {
  const userId = "1457cb2a-7543-4b48-8854-a63cd160241f";
  const assertion = signActorAssertion({ userId, botId: BOT_ID, threadId: THREAD_ID, agent: "curator" }, SECRET);
  const calls: Array<{ candidate: string; maxRows: number }> = [];
  const database = {
    async verifyRelayProject() {},
    authenticateActorAssertion(value: string) {
      return JSON.parse(value) as { userId: string; botId: string; threadId: string; issuedAt: number };
    },
    async searchMembers(candidate: string, maxRows: number) {
      calls.push({ candidate, maxRows });
      return candidate.toLowerCase() === "jay"
        ? [{ email: "jay@houseof434.com", display_name: "Jay Patel" }]
        : [];
    },
  } as unknown as RelayDatabase;

  const server = await createRelayToolServer(database, 0);
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const client = new Client({ name: "relay-directory-test", version: "0.1.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp/curator`), {
    requestInit: { headers: { "x-relay-actor-user": assertion } },
  });

  const members = (result: Awaited<ReturnType<typeof client.callTool>>) =>
    JSON.parse((result.content as Array<{ type: "text"; text: string }>)[0]!.text) as {
      members: Array<{ email: string; display_name: string | null }>;
    };

  try {
    await client.connect(transport);

    const found = await client.callTool({ name: "find_teammate", arguments: { query: "Jay" } });
    assert.equal(found.isError, undefined);
    assert.deepEqual(members(found), { members: [{ email: "jay@houseof434.com", display_name: "Jay Patel" }] });
    assert.deepEqual(calls, [{ candidate: "Jay", maxRows: 20 }]);

    const missing = await client.callTool({ name: "find_teammate", arguments: { query: "Nobody" } });
    assert.equal(missing.isError, undefined);
    assert.deepEqual(members(missing), { members: [] });
  } finally {
    await client.close();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("transcript tables are readable but never writable through agent tools", async () => {
  const userId = "1457cb2a-7543-4b48-8854-a63cd160241f";
  const assertion = signActorAssertion({ userId, botId: BOT_ID, threadId: THREAD_ID, agent: "curator" }, SECRET);
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const database = {
    async verifyRelayProject() {},
    authenticateActorAssertion(value: string) {
      assert.equal(value, assertion);
      return JSON.parse(value) as { userId: string; botId: string; threadId: string; issuedAt: number };
    },
    async read(...args: unknown[]) {
      calls.push({ method: "read", args });
      return [{ id: "meeting-1", title: "Weekly sync", status: "completed" }];
    },
    async write(...args: unknown[]) {
      calls.push({ method: "write", args });
      return { id: "meeting-1" };
    },
    async getMeetingTranscript(...args: unknown[]) {
      calls.push({ method: "getMeetingTranscript", args });
      return { meeting: { id: "meeting-1" }, segments: [], total_length: 0, complete: true };
    },
    async searchMeetings(...args: unknown[]) {
      calls.push({ method: "search", args });
      return [];
    },
  } as unknown as RelayDatabase;

  const server = await createRelayToolServer(database, 0);
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const client = new Client({ name: "relay-transcripts-test", version: "0.1.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp/curator`), {
    requestInit: { headers: { "x-relay-actor-user": assertion } },
  });

  try {
    await client.connect(transport);

    const listed = await client.callTool({
      name: "relay_read",
      arguments: { table: "transcripts.meetings", filters: { status: "completed" }, limit: 10 },
    });
    assert.equal(listed.isError, undefined);
    assert.equal(calls.some((call) => call.method === "read"), true);

    for (const table of ["transcripts.meetings", "transcripts.meeting_segments"]) {
      const denied = await client.callTool({
        name: "relay_write",
        arguments: { table, operation: "insert", data: { title: "forged" } },
      });
      assert.equal(denied.isError, true, table);
    }
    assert.equal(calls.some((call) => call.method === "write"), false);

    const transcript = await client.callTool({
      name: "get_meeting_transcript",
      arguments: { meeting_id: "meeting-1" },
    });
    assert.equal(transcript.isError, undefined);
    assert.equal(calls.some((call) => call.method === "getMeetingTranscript"), true);

    const search = await client.callTool({
      name: "search_meetings",
      arguments: { query: "revenue" },
    });
    assert.equal(search.isError, undefined);
    assert.equal(calls.some((call) => call.method === "search"), true);
  } finally {
    await client.close();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("only an agent with the capability is offered Gmail or calendar tools", async () => {
  const userId = "1457cb2a-7543-4b48-8854-a63cd160241f";
  const database = {
    async verifyRelayProject() {},
    authenticateActorAssertion(value: string) {
      return JSON.parse(value);
    },
  } as unknown as RelayDatabase;

  const names = async (agent: "scout" | "mercury" | "curator") => {
    const assertion = signActorAssertion({ userId, botId: BOT_ID, threadId: THREAD_ID, agent }, SECRET);
    const server = await createRelayToolServer(database, 0);
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const client = new Client({ name: "visibility-test", version: "0.1.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp/${agent}`), {
      requestInit: { headers: { "x-relay-actor-user": assertion } },
    });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      return tools.map((tool) => tool.name).sort();
    } finally {
      await client.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };

  const mercury = await withConnectorState(
    { ...ALL_DISCONNECTED, gmail: { connected: true }, calendar: { connected: true } },
    async () => {
      const connected = await names("mercury");
      // Both Google services are connected, so both sets are advertised.
      assert.equal(connected.includes("gmail_search"), true);
      assert.equal(connected.includes("calendar_delete_event"), true);
      return connected;
    },
  );
  assert.equal(mercury.includes("gmail_search"), true);
  assert.equal(mercury.includes("calendar_delete_event"), true);

  // Scout and Curator hold no Gmail or calendar capability, so those tools must
  // not be advertised at all rather than offered and refused.
  // Scout additionally holds the research capabilities, visible only to an
  // authenticated caller; Curator holds none.
  assert.deepEqual(await withConnectorState(
    { ...ALL_DISCONNECTED, gmail: { connected: true }, calendar: { connected: true } },
    () => names("scout"),
  ), [
    "arxiv_get",
    "arxiv_search",
    "browser_act",
    "browser_extract",
    "browser_open",
    "browser_read",
    "browser_request_human", "browser_upgrade_headful",
    "find_teammate",
    "get_meeting_transcript",
    "relay_read",
    "relay_write",
    "search_meetings",
    "web_fetch",
    "web_search",
  ]);
  assert.deepEqual(await withConnectorState(
    { ...ALL_DISCONNECTED, gmail: { connected: true }, calendar: { connected: true } },
    () => names("curator"),
  ), ["find_teammate", "get_meeting_transcript", "relay_read", "relay_write", "search_meetings"], "curator");
});

test("a disconnected Gmail or Calendar account is offered neither tool set", async () => {
  const userId = "1457cb2a-7543-4b48-8854-a63cd160241f";
  const database = {
    async verifyRelayProject() {},
    authenticateActorAssertion(value: string) {
      return JSON.parse(value);
    },
  } as unknown as RelayDatabase;

  const assertion = signActorAssertion({ userId, botId: BOT_ID, threadId: THREAD_ID, agent: "mercury" }, SECRET);
  const names = await withConnectorState(ALL_DISCONNECTED, async () => {
    const server = await createRelayToolServer(database, 0);
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const client = new Client({ name: "connector-gate-test", version: "0.1.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp/mercury`), {
      requestInit: { headers: { "x-relay-actor-user": assertion } },
    });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      return tools.map((tool) => tool.name).sort();
    } finally {
      await client.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  assert.equal(names.some((name) => name.startsWith("gmail_")), false);
  assert.equal(names.some((name) => name.startsWith("calendar_")), false);
});

test("the Gmail send schema stays flat so engines cannot flatten it away", async () => {
  const userId = "1457cb2a-7543-4b48-8854-a63cd160241f";
  const database = {
    async verifyRelayProject() {},
    authenticateActorAssertion(value: string) {
      return JSON.parse(value);
    },
  } as unknown as RelayDatabase;

  const assertion = signActorAssertion({ userId, botId: BOT_ID, threadId: THREAD_ID, agent: "mercury" }, SECRET);
  await withConnectorState(
    { ...ALL_DISCONNECTED, gmail: { connected: true } },
    async () => {
      const server = await createRelayToolServer(database, 0);
      const address = server.address();
      assert.ok(address && typeof address === "object");
      const client = new Client({ name: "schema-shape-test", version: "0.1.0" });
      const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${(address as { port: number }).port}/mcp/mercury`), {
        requestInit: { headers: { "x-relay-actor-user": assertion } },
      });
      try {
        await client.connect(transport);
        const { tools } = await client.listTools();
        const send = tools.find((tool) => tool.name === "gmail_send_email");
        assert.ok(send?.inputSchema);
        const serialized = JSON.stringify(send.inputSchema);
        // Several engines drop or mangle composition keywords when converting MCP
        // schemas to function calls, so the attachment branch must stay one flat
        // object (source + optional fields).
        assert.doesNotMatch(serialized, /"(?:anyOf|oneOf|allOf|not)"/);
        const attachments = send.inputSchema.properties?.attachments as { items?: { properties?: Record<string, unknown> } } | undefined;
        assert.ok(attachments?.items?.properties);
        assert.deepEqual(Object.keys(attachments.items.properties).sort(), [
          "attachmentId", "filename", "messageId", "ref", "source",
        ]);
      } finally {
        await client.close();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );
});

test("unauthenticated MCP callers cannot reach relay data", async () => {
  const database = {
    async verifyRelayProject() {},
    async read() {
      throw new Error("must not reach database without an actor");
    },
    async write() {
      throw new Error("must not reach database without an actor");
    },
  } as unknown as RelayDatabase;

  const server = await createRelayToolServer(database, 0);
  const address = server.address();
  assert.ok(address && typeof address === "object");
  try {
    for (const agent of ["scout", "mercury", "curator"]) {
      const endpoint: string = `http://127.0.0.1:${(address as { port: number }).port}/mcp/${agent}`;
      const noAuth: Response = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      assert.equal(noAuth.status, 401, agent);
      await noAuth.text().catch(() => undefined);
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
