import { describe, expect, it } from "vitest";

import { callTool, type ToolCallContext } from "./agents-call.ts";
import { availableTools, catalogProfileFromEnv, DRIVE_TOOL_NAMES } from "./agents-catalog.ts";

function context(responses: Record<string, Record<string, unknown>>, calls: Array<{ path: string; body: unknown }>): ToolCallContext {
  return {
    botId: "bot-1",
    threadId: "thread-1",
    depth: 0,
    externalRuntime: false,
    coordinating: false,
    sharedComputers: false,
    client: {
      api: async (path, init) => {
        calls.push({ path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
        return responses[path] ?? {};
      },
      apiResponse: async (path, init) => {
        calls.push({ path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
        return { ok: true, status: 200, body: responses[path] ?? {} };
      },
    },
    turn: {
      createdThisTurn: 0,
      roomPostsThisTurn: 0,
      threadsOpenedThisTurn: 0,
      memoryRefusalsThisTurn: 0,
      delegationTaskIdsThisTurn: new Set(),
    },
  };
}

describe("Drive tools", () => {
  it("advertises the Drive catalogue only when the per-turn switch is on", () => {
    const off = availableTools(catalogProfileFromEnv({ RELAY_BOT_ID: "bot-1" })).map((tool) => tool.name);
    const on = availableTools(catalogProfileFromEnv({ RELAY_BOT_ID: "bot-1", RELAY_GOOGLE_DRIVE: "1" })).map((tool) => tool.name);
    for (const name of DRIVE_TOOL_NAMES) {
      expect(off).not.toContain(name);
      expect(on).toContain(name);
    }
  });

  it("passes a search scope and owned filters to the harness", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const result = await callTool("drive_search", {
      query: "offsite",
      scope: "shared-drive",
      driveId: "drive-1",
      maxResults: 25,
    }, context({
      "/api/internal/drive-search": { files: [{ id: "f1", name: "clip.mp4", mimeType: "video/mp4", size: 5 }], incompleteSearch: true },
    }, calls));
    expect(calls[0]?.path).toBe("/api/internal/drive-search");
    expect(calls[0]?.body).toMatchObject({ query: "offsite", scope: "shared-drive", driveId: "drive-1", maxResults: 25 });
    expect(result.text).toContain("clip.mp4");
    expect(result.text).toContain("incompleteSearch");
  });

  it("downloads through the harness and reports the local path", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const result = await callTool("drive_download", { fileId: "f1", path: "clip.mp4" }, context({
      "/api/internal/drive-download": { path: "clip.mp4", name: "clip.mp4", size: 5, mimeType: "video/mp4" },
    }, calls));
    expect(calls[0]?.body).toMatchObject({ fileId: "f1", path: "clip.mp4" });
    expect(result.text).toContain("clip.mp4");
    expect(result.isError).toBeUndefined();
  });

  it("uploads without putting file bytes in the tool arguments", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const result = await callTool("drive_upload", {
      path: "out/final.mp4",
      folderId: "folder-1",
      mode: "create",
      idempotencyKey: "a".repeat(43),
    }, context({
      "/api/internal/drive-upload": {
        replay: false,
        result: { fileId: "file-1", webViewLink: "https://drive.example/file-1", size: 700000000, mimeType: "video/mp4" },
      },
    }, calls));
    expect(calls[0]?.body).toMatchObject({ path: "out/final.mp4", folderId: "folder-1", mode: "create" });
    expect(result.text).toContain("file-1");
    expect(result.text).toContain("https://drive.example/file-1");
  });

  it("reads document text and marks truncation", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const result = await callTool("drive_read_document", { fileId: "doc-1" }, context({
      "/api/internal/drive-read-document": {
        file: { name: "Brief" },
        text: "Event brief",
        truncated: true,
        warnings: [],
      },
    }, calls));
    expect(calls[0]?.body).toMatchObject({ fileId: "doc-1" });
    expect(result.text).toContain("Truncated");
    expect(result.text).toContain("Event brief");
  });
});
