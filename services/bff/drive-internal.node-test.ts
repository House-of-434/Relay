import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, test } from "node:test";

import type { GoogleApiGateway } from "./google-api.ts";
import { DriveUploadStore } from "./drive-uploads.ts";
import {
  handleInternalDrive,
  INTERNAL_DRIVE_PATHS,
  isInternalDrivePath,
} from "./drive-internal.ts";

const CAPABILITY = "drive-bff-capability-fixture-value-000000000000000000";
const ACTOR_SECRET = "drive-actor-secret-fixture-value-00000000000000000000";
const USER_ID = "1457cb2a-7543-4b48-8854-a63cd160241f";
const OTHER_USER_ID = "f7cd9c1b-5f39-4892-b37e-baf8ae27c0c5";
const BOT_ID = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";
const THREAD_ID = "9c858901-8a57-4791-81fe-4c455b099bc9";
const DRIVE_ACCOUNT = { service: "google-drive" as const, id: "drive-account", email: "one@example.com" };

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

function assertion(agent: "mercury" | "scout" | "curator" = "mercury", userId = USER_ID): string {
  const issuedAt = Math.floor(Date.now() / 1000);
  const signature = createHmac("sha256", ACTOR_SECRET)
    .update(JSON.stringify(["relay-actor", userId, issuedAt, BOT_ID, THREAD_ID, agent]))
    .digest("base64url");
  return JSON.stringify({ userId, issuedAt, botId: BOT_ID, threadId: THREAD_ID, agent, signature });
}

interface DriveCalls {
  list: Array<Record<string, unknown>>;
  create: Array<Record<string, unknown>>;
  uploads: Array<{ method: string; url: string; headers: Record<string, string> }>;
  exports: string[];
}

function fakeGateway(calls: DriveCalls, files: Array<Record<string, unknown>> = []): GoogleApiGateway {
  const client = {
    files: {
      list: async (params: Record<string, unknown>) => {
        calls.list.push(params);
        if (String(params.q ?? "").includes("appProperties")) {
          const recovered = files.find((file) => file.recovered === true);
          return { data: { files: recovered ? [recovered] : [] } };
        }
        return { data: { files, incompleteSearch: true } };
      },
      get: async (params: Record<string, unknown>) => {
        if (params.alt === "media") {
          return { data: Readable.from([Buffer.from("hello")]), headers: { "content-length": "5" } };
        }
        return {
          data: {
            id: params.fileId,
            name: params.fileId === "doc-1" ? "Brief" : "clip.mp4",
            mimeType: params.fileId === "doc-1" ? "application/vnd.google-apps.document" : "video/mp4",
            size: "5",
            trashed: false,
            capabilities: { canEdit: true },
          },
        };
      },
      export: async (params: Record<string, unknown>, options?: { responseType?: string }) => {
        calls.exports.push(String(params.mimeType));
        return options?.responseType === "stream"
          ? { data: Readable.from([Buffer.from("hello")]), headers: { "content-length": "5" } }
          : { data: Buffer.from("hello"), headers: { "content-length": "5" } };
      },
      create: async (params: Record<string, unknown>) => {
        calls.create.push(params);
        return { data: { id: "folder-1", name: "Event", mimeType: "application/vnd.google-apps.folder" } };
      },
    },
    drives: {
      list: async () => ({ data: { drives: [{ id: "drive-1", name: "Company" }] } }),
    },
  };
  return {
    withClient: async (_userId: string, _service: unknown, _account: unknown, _scopes: unknown, operation: (value: unknown) => unknown) =>
      operation(client),
    withAccessToken: async (_userId: string, _service: unknown, _account: unknown, _scopes: unknown, operation: (value: string) => unknown) =>
      operation("access-token"),
  } as unknown as GoogleApiGateway;
}

async function start(calls: DriveCalls, files: Array<Record<string, unknown>> = []) {
  const dataDir = await mkdtemp(join(tmpdir(), "relay-drive-"));
  const uploads = new DriveUploadStore({ dataDir });
  const requests: Array<{ url: string; init: RequestInit }> = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    requests.push({ url, init: init ?? {} });
    if (url.includes("/upload/drive/v3/files")) {
      return new Response(null, { status: 200, headers: { location: "https://upload.example/session/1" } });
    }
    if (url.includes("upload.example/session")) {
      const body = init?.body as AsyncIterable<unknown> | undefined;
      if (body && typeof body !== "string") {
        for await (const _ of body) { /* consume the request stream */ }
      }
      return Response.json({
        id: "file-1",
        name: "clip.mp4",
        mimeType: "video/mp4",
        size: "5",
        webViewLink: "https://drive.example/file-1",
        md5Checksum: "abc",
      });
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (!isInternalDrivePath(pathname)) {
      res.statusCode = 404;
      res.end();
      return;
    }
    void handleInternalDrive(req, res, pathname, {
      googleApi: fakeGateway(calls, files),
      listAccounts: async (userId) => userId === USER_ID ? [DRIVE_ACCOUNT] : [],
      capability: CAPABILITY,
      actorSecret: ACTOR_SECRET,
      uploads,
      fetcher,
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  cleanups.push(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dataDir, { recursive: true, force: true });
  });
  return {
    uploads,
    requests,
    url: `http://127.0.0.1:${port}`,
    call: (path: string, body: unknown, agent?: "mercury" | "scout") =>
      fetch(`http://127.0.0.1:${port}${path}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${CAPABILITY}`,
          "x-relay-actor-user": assertion(agent, agent === "scout" ? OTHER_USER_ID : USER_ID),
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      }),
  };
}

test("search uses allDrives deliberately and surfaces incompleteSearch", async () => {
  const calls: DriveCalls = { list: [], create: [], uploads: [], exports: [] };
  const fixture = await start(calls);
  const response = await fixture.call(INTERNAL_DRIVE_PATHS.search, { query: "event", scope: "all" });
  assert.equal(response.status, 200);
  const body = await response.json() as { incompleteSearch?: boolean; files: unknown[] };
  assert.equal(body.incompleteSearch, true);
  assert.deepEqual(calls.list[0]?.corpora, "allDrives");
  assert.equal(calls.list[0]?.includeItemsFromAllDrives, true);
  assert.equal(calls.list[0]?.supportsAllDrives, true);
});

test("Google-native documents export to the format the extractor understands", async () => {
  const calls: DriveCalls = { list: [], create: [], uploads: [], exports: [] };
  const fixture = await start(calls);
  const response = await fixture.call(INTERNAL_DRIVE_PATHS.readDocument, { fileId: "doc-1" });
  assert.equal(response.status, 200);
  const body = await response.json() as { exportedMimeType?: string; file?: { name?: string } };
  assert.equal(body.exportedMimeType, "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  assert.equal(body.file?.name, "Brief");
  assert.deepEqual(calls.exports, ["application/vnd.openxmlformats-officedocument.wordprocessingml.document"]);
});

test("five concurrent downloads all stream without a shared buffer", async () => {
  const calls: DriveCalls = { list: [], create: [], uploads: [], exports: [] };
  const fixture = await start(calls);
  const responses = await Promise.all(Array.from({ length: 5 }, () =>
    fixture.call(INTERNAL_DRIVE_PATHS.download, { fileId: "file-1" })));
  for (const response of responses) {
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "hello");
  }
});

test("Drive routes refuse a non-Mercury actor at the BFF boundary", async () => {
  const calls: DriveCalls = { list: [], create: [], uploads: [], exports: [] };
  const fixture = await start(calls);
  const response = await fixture.call(INTERNAL_DRIVE_PATHS.search, {}, "scout");
  assert.equal(response.status, 403);
  assert.equal(calls.list.length, 0);
});

test("a completed upload replays without contacting Drive again", async () => {
  const calls: DriveCalls = { list: [], create: [], uploads: [], exports: [] };
  const fixture = await start(calls);
  const params = { key: "a".repeat(43), name: "clip.mp4", mimeType: "video/mp4", size: 5, mode: "create" };
  const first = await fixture.call(INTERNAL_DRIVE_PATHS.uploadPrepare, params);
  assert.equal(first.status, 200);
  assert.equal((await first.json() as { action: string }).action, "upload");

  await fixture.uploads.markCompleted(USER_ID, params.key, { fileId: "file-1", size: 5 });
  const replay = await fixture.call(INTERNAL_DRIVE_PATHS.uploadPrepare, params);
  assert.equal(replay.status, 200);
  const body = await replay.json() as { action: string; result: { fileId: string } };
  assert.equal(body.action, "replay");
  assert.equal(body.result.fileId, "file-1");
});

test("the same idempotency key with different bytes is a conflict", async () => {
  const calls: DriveCalls = { list: [], create: [], uploads: [], exports: [] };
  const fixture = await start(calls);
  const params = { key: "b".repeat(43), name: "clip.mp4", mimeType: "video/mp4", size: 5, mode: "create" };
  assert.equal((await fixture.call(INTERNAL_DRIVE_PATHS.uploadPrepare, params)).status, 200);
  const conflict = await fixture.call(INTERNAL_DRIVE_PATHS.uploadPrepare, { ...params, size: 6 });
  assert.equal(conflict.status, 409);
});

test("crash recovery finds the finalized file by its Drive marker", async () => {
  const calls: DriveCalls = { list: [], create: [], uploads: [], exports: [] };
  const fixture = await start(calls, [{
    recovered: true,
    id: "recovered-file",
    name: "clip.mp4",
    mimeType: "video/mp4",
    size: "5",
    webViewLink: "https://drive.example/recovered",
  }]);
  const params = { key: "c".repeat(43), name: "clip.mp4", mimeType: "video/mp4", size: 5, mode: "create" };
  assert.equal((await fixture.call(INTERNAL_DRIVE_PATHS.uploadPrepare, params)).status, 200);
  await fixture.uploads.markFailed(USER_ID, params.key, "simulated crash after finalize", { keepSession: true });
  const recovered = await fixture.call(INTERNAL_DRIVE_PATHS.uploadPrepare, params);
  assert.equal(recovered.status, 200);
  const body = await recovered.json() as { action: string; result: { fileId: string } };
  assert.equal(body.action, "replay");
  assert.equal(body.result.fileId, "recovered-file");
});

test("upload streams through a resumable session and records the result", async () => {
  const calls: DriveCalls = { list: [], create: [], uploads: [], exports: [] };
  const fixture = await start(calls);
  const key = "d".repeat(43);
  const prepared = await fixture.call(INTERNAL_DRIVE_PATHS.uploadPrepare, {
    key, name: "clip.mp4", mimeType: "video/mp4", size: 5, mode: "create",
  });
  assert.equal((await prepared.json() as { action: string }).action, "upload");

  const response = await fetch(`${fixture.url}${INTERNAL_DRIVE_PATHS.upload}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${CAPABILITY}`,
      "x-relay-actor-user": assertion(),
      "content-type": "application/octet-stream",
      "content-length": "5",
      "x-relay-drive-key": key,
      "x-relay-drive-name": "clip.mp4",
      "x-relay-drive-mime": "video/mp4",
      "x-relay-drive-size": "5",
      "x-relay-drive-mode": "create",
    },
    body: "hello",
  });
  assert.equal(response.status, 200);
  const body = await response.json() as { result: { fileId: string; webViewLink: string } };
  assert.equal(body.result.fileId, "file-1");
  assert.equal(body.result.webViewLink, "https://drive.example/file-1");
  const initiation = fixture.requests.find((request) => request.url.includes("/upload/drive/v3/files"));
  assert.ok(initiation);
  const metadata = JSON.parse(String(initiation.init.body)) as { appProperties: Record<string, string> };
  assert.equal(metadata.appProperties.relayUploadKey, `relay:${USER_ID}:${key}`);
  const record = await fixture.uploads.get(USER_ID, key);
  assert.equal(record?.state, "completed");
});

test("download streams the file with its declared length", async () => {
  const calls: DriveCalls = { list: [], create: [], uploads: [], exports: [] };
  const fixture = await start(calls);
  const response = await fixture.call(INTERNAL_DRIVE_PATHS.download, { fileId: "file-1" });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-length"), "5");
  assert.equal(await response.text(), "hello");
});

test("only the listed Drive paths reach the handler", () => {
  for (const path of Object.values(INTERNAL_DRIVE_PATHS)) assert.equal(isInternalDrivePath(path), true);
  assert.equal(isInternalDrivePath("/api/internal/drive-delete"), false);
});
