import { createHash } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ATTACHMENTS_DIR } from "./attachments.ts";
import { DATA_DIR } from "./config.ts";
import { closeMessageDb } from "./message-db.ts";
import {
  claimSlackOutbox,
  drainSlackOutbox,
  enqueueSlackOutbox,
  listSlackOutbox,
  readSlackOutbox,
  settleSlackOutboundAttachments,
  SLACK_OUTBOX_LEASE_MS,
  type SlackOutboxAttachment,
} from "./slack-outbox.ts";

const PDF = Buffer.from("%PDF-1.7\nfixture\n");
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);
const AUDIO = Buffer.from("ID3\u0004\u0000\u0000\u0000\u0000\u0000\u0000", "binary");

function writeFixture(name: string, bytes: Buffer): string {
  mkdirSync(ATTACHMENTS_DIR, { recursive: true });
  const path = join(ATTACHMENTS_DIR, name);
  writeFileSync(path, bytes);
  return path;
}

function attachmentFixture(name = "report.pdf"): SlackOutboxAttachment {
  mkdirSync(ATTACHMENTS_DIR, { recursive: true });
  const path = join(ATTACHMENTS_DIR, "fixture.pdf");
  writeFileSync(path, PDF);
  return {
    path,
    name,
    mime: "application/pdf",
    hash: createHash("sha256").update(PDF).digest("hex"),
    bytes: PDF.byteLength,
  };
}

function enqueue(overrides: {
  dedupeKey?: string;
  kind?: "reply" | "notice" | "attachment";
  channelId?: string;
  rootTs?: string;
  text?: string;
  blocks?: Record<string, unknown>[];
  attachment?: SlackOutboxAttachment;
} = {}) {
  return enqueueSlackOutbox({
    kind: overrides.kind ?? "reply",
    dedupeKey: overrides.dedupeKey ?? "turn-1",
    teamId: "T1",
    channelId: overrides.channelId ?? "C1",
    rootTs: overrides.rootTs ?? "100.1",
    text: overrides.text ?? "hello",
    ...(overrides.blocks ? { blocks: overrides.blocks } : {}),
    ...(overrides.attachment ? { attachment: overrides.attachment } : {}),
    metadata: { event_type: "relay", event_payload: { turnId: overrides.dedupeKey ?? "turn-1" } },
  });
}

describe("Slack outbox", () => {
  beforeEach(() => {
    closeMessageDb();
    rmSync(DATA_DIR, { recursive: true, force: true });
    mkdirSync(DATA_DIR, { recursive: true });
  });

  it("enqueues once per dedupe key", () => {
    enqueue();
    enqueue();
    expect(listSlackOutbox()).toHaveLength(1);
  });

  it("posts into the originating thread with metadata", async () => {
    enqueue();
    const postMessage = vi.fn(async () => ({ ok: true as const, ts: "200.1" }));
    await drainSlackOutbox({ api: { postMessage }, log: () => {} });

    expect(postMessage).toHaveBeenCalledWith({
      channel: "C1",
      text: "hello",
      threadTs: "100.1",
      metadata: { event_type: "relay", event_payload: { turnId: "turn-1" } },
    });
    expect(readSlackOutbox("reply", "turn-1")).toMatchObject({ state: "sent", sentTs: "200.1" });
  });

  it("omits thread_ts for a DM whose root is the channel", async () => {
    enqueue({ channelId: "D1", rootTs: "D1" });
    const postMessage = vi.fn(async () => ({ ok: true as const, ts: "200.1" }));
    await drainSlackOutbox({ api: { postMessage }, log: () => {} });

    expect(postMessage).toHaveBeenCalledWith({
      channel: "D1",
      text: "hello",
      metadata: { event_type: "relay", event_payload: { turnId: "turn-1" } },
    });
  });

  it("posts Block Kit blocks with the text fallback", async () => {
    const blocks = [{ type: "section", text: { type: "mrkdwn", text: "*hi*" } }];
    enqueue({ blocks });
    const postMessage = vi.fn(async () => ({ ok: true as const, ts: "200.1" }));
    await drainSlackOutbox({ api: { postMessage }, log: () => {} });

    expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ blocks }));
  });

  it("retries without blocks when Slack rejects them", async () => {
    const blocks = [{ type: "section", text: { type: "mrkdwn", text: "*hi*" } }];
    enqueue({ blocks });
    const postMessage = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error("invalid_blocks"), { status: 400, slackError: "invalid_blocks" }))
      .mockResolvedValueOnce({ ok: true as const, ts: "200.2" });

    await drainSlackOutbox({ api: { postMessage }, log: () => {} });

    expect(postMessage).toHaveBeenCalledTimes(2);
    expect(postMessage.mock.calls[1]?.[0]).not.toHaveProperty("blocks");
    expect(readSlackOutbox("reply", "turn-1")).toMatchObject({ state: "sent", sentTs: "200.2" });
  });

  it("claims only the earliest row per thread", () => {
    enqueue({ dedupeKey: "turn-2", text: "second" });
    enqueue({ dedupeKey: "turn-1", text: "first" });

    const first = claimSlackOutbox(1_000);
    expect(first?.dedupeKey).toMatch(/^turn-[12]$/);
    expect(claimSlackOutbox(1_001)).toBeUndefined();
  });

  it("retries a failed post after backoff", async () => {
    enqueue();
    const postMessage = vi.fn(async () => {
      throw Object.assign(new Error("rate limited"), { status: 429 });
    });
    await drainSlackOutbox({ api: { postMessage }, log: () => {}, now: () => 1_000 });
    expect(readSlackOutbox("reply", "turn-1")?.state).toBe("failed");
    expect(claimSlackOutbox(1_001)).toBeUndefined();
    expect(claimSlackOutbox(61_000)?.dedupeKey).toBe("turn-1");
  });

  it("delivers text and each attachment as independent rows", async () => {
    const attachment = attachmentFixture();
    enqueue({ dedupeKey: "turn-1", text: "here is the report" });
    enqueue({ dedupeKey: "turn-1:a0000", kind: "attachment", text: "", attachment });
    const postMessage = vi.fn(async () => ({ ok: true as const, ts: "200.1" }));
    const uploadFile = vi.fn(async () => ({ fileId: "F-OUT" }));

    await drainSlackOutbox({ api: { postMessage, uploadFile }, log: () => {} });

    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(uploadFile).toHaveBeenCalledWith(expect.objectContaining({
      channel: "C1",
      threadTs: "100.1",
      filename: "report.pdf",
      title: "report.pdf",
    }));
    expect(readSlackOutbox("reply", "turn-1")?.state).toBe("sent");
    expect(readSlackOutbox("attachment", "turn-1:a0000")).toMatchObject({ state: "sent", fileId: "F-OUT" });
  });

  it("retries only the text when the text fails but the file uploads", async () => {
    const attachment = attachmentFixture();
    enqueue({ dedupeKey: "turn-1", text: "here is the report" });
    enqueue({ dedupeKey: "turn-1:a0000", kind: "attachment", text: "", attachment });
    const postMessage = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error("rate limited"), { status: 429 }))
      .mockResolvedValue({ ok: true as const, ts: "200.1" });
    const uploadFile = vi.fn(async () => ({ fileId: "F-OUT" }));

    await drainSlackOutbox({ api: { postMessage, uploadFile }, log: () => {}, now: () => 1_000 });
    expect(readSlackOutbox("reply", "turn-1")?.state).toBe("failed");
    expect(readSlackOutbox("attachment", "turn-1:a0000")).toMatchObject({ state: "sent", fileId: "F-OUT" });

    await drainSlackOutbox({ api: { postMessage, uploadFile }, log: () => {}, now: () => 61_001 });
    expect(readSlackOutbox("reply", "turn-1")?.state).toBe("sent");
    expect(uploadFile).toHaveBeenCalledTimes(1);
  });

  it("retries only the file when text succeeded but the upload failed", async () => {
    const attachment = attachmentFixture();
    enqueue({ dedupeKey: "turn-1", text: "here is the report" });
    enqueue({ dedupeKey: "turn-1:a0000", kind: "attachment", text: "", attachment });
    const postMessage = vi.fn(async () => ({ ok: true as const, ts: "200.1" }));
    const uploadFile = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error("rate limited"), { status: 429 }))
      .mockResolvedValue({ fileId: "F-OUT" });

    await drainSlackOutbox({ api: { postMessage, uploadFile }, log: () => {}, now: () => 1_000 });
    expect(readSlackOutbox("reply", "turn-1")?.state).toBe("sent");
    expect(readSlackOutbox("attachment", "turn-1:a0000")?.state).toBe("failed");

    await drainSlackOutbox({ api: { postMessage, uploadFile }, log: () => {}, now: () => 61_001 });
    expect(readSlackOutbox("attachment", "turn-1:a0000")).toMatchObject({ state: "sent", fileId: "F-OUT" });
    expect(postMessage).toHaveBeenCalledTimes(1);
  });

  it("reconciles a crash after Slack accepted the upload", async () => {
    const attachment = attachmentFixture();
    enqueue({ dedupeKey: "turn-1:a0000", kind: "attachment", text: "", attachment });
    const claimed = claimSlackOutbox(1_000);
    expect(claimed?.state).toBe("sending");

    const postMessage = vi.fn(async () => ({ ok: true as const, ts: "200.1" }));
    const uploadFile = vi.fn(async () => ({ fileId: "F-DUPLICATE" }));
    const replies = vi.fn(async () => ({
      ok: true as const,
      messages: [{ ts: "101.1", files: [{ id: "F-FOUND", name: "report.pdf", size: PDF.byteLength }] }],
    }));

    await drainSlackOutbox({
      api: { postMessage, uploadFile, replies },
      log: () => {},
      now: () => 1_000 + SLACK_OUTBOX_LEASE_MS,
    });

    expect(uploadFile).not.toHaveBeenCalled();
    expect(readSlackOutbox("attachment", "turn-1:a0000")).toMatchObject({ state: "sent", fileId: "F-FOUND" });
  });

  it("rejects an attachment whose bytes changed after settlement", async () => {
    const attachment = attachmentFixture();
    writeFileSync(attachment.path, "%PDF-1.7\nchanged\n");
    enqueue({ dedupeKey: "turn-1:a0000", kind: "attachment", text: "", attachment });
    const postMessage = vi.fn(async () => ({ ok: true as const, ts: "200.1" }));
    const uploadFile = vi.fn(async () => ({ fileId: "F-OUT" }));

    await drainSlackOutbox({ api: { postMessage, uploadFile }, log: () => {}, now: () => 1_000 });

    expect(uploadFile).not.toHaveBeenCalled();
    expect(readSlackOutbox("attachment", "turn-1:a0000")?.state).toBe("dead");
  });

  it("merges parent and delegated artifacts, dedupes, and keeps provenance", () => {
    const report = writeFixture("report.pdf", PDF);
    const copy = writeFixture("copy.pdf", PDF);
    const image = writeFixture("chart.png", PNG);
    const audio = writeFixture("note.mp3", AUDIO);

    const settled = settleSlackOutboundAttachments([
      {
        turnId: "turn-1",
        attachments: [{ kind: "file", path: report, name: "report.pdf", mime: "application/pdf", source: { kind: "parent" } }],
      },
      {
        turnId: "turn-1",
        attachments: [
          { kind: "file", path: report, name: "report.pdf", mime: "application/pdf", source: { kind: "delegation", delegationId: "task-1", botName: "Scout" } },
          { kind: "file", path: copy, name: "copy.pdf", mime: "application/pdf", source: { kind: "delegation", delegationId: "task-1", botName: "Scout" } },
          { kind: "image", path: image, name: "chart.png", mime: "image/png", source: { kind: "delegation", delegationId: "task-2", botName: "Scout" } },
          { kind: "audio", path: audio, name: "note.mp3", mime: "audio/mpeg", source: { kind: "delegation", delegationId: "task-3", botName: "Scout" } },
        ],
      },
    ], "turn-1", ATTACHMENTS_DIR);

    expect(settled.attachments.map((entry) => entry.name)).toEqual(["report.pdf", "chart.png", "note.mp3"]);
    expect(settled.attachments[0]?.source).toEqual({ kind: "parent" });
    expect(settled.attachments[1]?.source).toMatchObject({ kind: "delegation", delegationId: "task-2" });
    expect(settled.duplicates.map((entry) => entry.name)).toEqual(["report.pdf", "copy.pdf"]);
  });

  it("applies the 10-file limit across parent and delegated artifacts together", () => {
    const parent = Array.from({ length: 6 }, (_value, index) =>
      writeFixture(`parent-${index}.pdf`, Buffer.from(`%PDF-1.7\nparent ${index}\n`)));
    const delegated = Array.from({ length: 5 }, (_value, index) =>
      writeFixture(`delegated-${index}.pdf`, Buffer.from(`%PDF-1.7\ndelegated ${index}\n`)));

    const settled = settleSlackOutboundAttachments([
      {
        turnId: "turn-1",
        attachments: parent.map((path, index) => ({
          kind: "file", path, name: `parent-${index}.pdf`, mime: "application/pdf", source: { kind: "parent" as const },
        })),
      },
      {
        turnId: "turn-1",
        attachments: delegated.map((path, index) => ({
          kind: "file", path, name: `delegated-${index}.pdf`, mime: "application/pdf",
          source: { kind: "delegation" as const, delegationId: `task-${index}`, botName: "Scout" },
        })),
      },
    ], "turn-1", ATTACHMENTS_DIR);

    expect(settled.attachments).toHaveLength(10);
    expect(settled.omitted).toEqual(["delegated-4.pdf"]);
  });

  it("settles only supported files inside the attachment store", () => {
    const attachment = attachmentFixture();
    const settled = settleSlackOutboundAttachments([{
      turnId: "turn-1",
      attachments: [
        { kind: "file", path: attachment.path, name: "report.pdf", mime: "application/pdf" },
        { kind: "file", path: "/etc/passwd", name: "passwd", mime: "text/plain" },
        { kind: "file", path: join(ATTACHMENTS_DIR, "bad.html"), name: "bad.html", mime: "text/html" },
      ],
    }], "turn-1", ATTACHMENTS_DIR);

    expect(settled.attachments.map((entry) => entry.name)).toEqual(["report.pdf"]);
    expect(settled.omitted).toEqual(["passwd", "bad.html"]);
  });
});
