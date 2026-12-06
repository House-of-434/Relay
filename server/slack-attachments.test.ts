import { existsSync, readdirSync, rmSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { ATTACHMENTS_DIR, __resetAttachmentAccountingForTests } from "./attachments.ts";
import { DATA_DIR } from "./config.ts";
import {
  downloadSlackAttachments,
  slackAttachmentTags,
  SlackAttachmentError,
} from "./slack-attachments.ts";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);
const TEXT = Buffer.from("hello world\n");

function apiFor(files: Record<string, { name: string; mime: string; bytes: Buffer }>) {
  return {
    filesInfo: async (id: string) => {
      const file = files[id];
      if (!file) throw new Error("missing fixture");
      return {
        ok: true as const,
        file: {
          id,
          name: file.name,
          mimetype: file.mime,
          size: file.bytes.byteLength,
          url_private: `https://files.slack.com/files-pri/T1-${id}/${file.name}`,
        },
      };
    },
    downloadFile: async (url: string) => {
      const id = url.match(/T1-([^/]+)/)?.[1];
      const file = id ? files[id] : undefined;
      if (!file) throw new Error("missing fixture");
      return file.bytes;
    },
    downloadFileStream: async function* (url: string) {
      const id = url.match(/T1-([^/]+)/)?.[1];
      const file = id ? files[id] : undefined;
      if (!file) throw new Error("missing fixture");
      yield file.bytes;
    },
  };
}

describe("Slack attachment transport", () => {
  it("saves valid files and removes a partial set when one attachment fails", async () => {
    const api = apiFor({
      F1: { name: "shot.png", mime: "image/png", bytes: PNG },
      F2: { name: "notes.txt", mime: "text/plain", bytes: TEXT },
    });
    const saved = await downloadSlackAttachments({
      api,
      files: [{ id: "F1" }, { id: "F2" }],
    });
    expect(saved.map((attachment) => attachment.kind)).toEqual(["image", "file"]);
    expect(saved[0]?.path.startsWith(ATTACHMENTS_DIR)).toBe(true);

    rmSync(DATA_DIR, { recursive: true, force: true });
    __resetAttachmentAccountingForTests();
    const failing = apiFor({
      F1: { name: "shot.png", mime: "image/png", bytes: PNG },
      F2: { name: "fake.pdf", mime: "application/pdf", bytes: Buffer.from("<html>") },
    });
    await expect(downloadSlackAttachments({
      api: failing,
      files: [{ id: "F1" }, { id: "F2" }],
    })).rejects.toThrow(SlackAttachmentError);
    expect(existsSync(ATTACHMENTS_DIR) ? readdirSync(ATTACHMENTS_DIR) : []).toEqual([]);
  });

  it("emits the composer's attachment tags with escaped names", () => {
    const tags = slackAttachmentTags([
      { kind: "image", path: "/tmp/a.png", name: 'shot & "one".png', mime: "image/png", bytes: 1 },
      { kind: "file", path: "/tmp/b.pdf", name: "plan.pdf", mime: "application/pdf", bytes: 1 },
    ]);
    expect(tags).toContain('<attached-image path="/tmp/a.png" name="shot &amp; &quot;one&quot;.png" />');
    expect(tags).toContain('<attached-file path="/tmp/b.pdf" name="plan.pdf" />');
  });
});
