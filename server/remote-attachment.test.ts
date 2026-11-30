import { rmSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";

import { ATTACHMENTS_DIR, __resetAttachmentAccountingForTests } from "./attachments.ts";
import { DATA_DIR } from "./config.ts";
import {
  assertSafeRemoteUrl,
  RemoteAttachmentError,
  saveRemoteAttachment,
  type RemoteDownload,
} from "./remote-attachment.ts";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);

function download(bytes: Buffer, mime: string, filename = "poster.png"): (url: URL) => Promise<RemoteDownload> {
  return async () => ({ bytes, mime, filename });
}

describe("remote attachments", () => {
  beforeEach(() => {
    rmSync(DATA_DIR, { recursive: true, force: true });
    __resetAttachmentAccountingForTests();
  });

  it("accepts public HTTP/HTTPS URLs and rejects private or credentialed ones", () => {
    expect(assertSafeRemoteUrl("https://example.com/poster.png").hostname).toBe("example.com");
    expect(assertSafeRemoteUrl("http://example.com/poster.png").hostname).toBe("example.com");
    for (const url of [
      "ftp://example.com/poster.png",
      "https://localhost/poster.png",
      "https://127.0.0.1/poster.png",
      "https://10.0.0.1/poster.png",
      "https://user:pass@example.com/poster.png",
      "https://example.com:8443/poster.png",
    ]) {
      expect(() => assertSafeRemoteUrl(url), url).toThrow(RemoteAttachmentError);
    }
  });

  it("saves a verified remote image into the attachment store", async () => {
    const saved = await saveRemoteAttachment({
      url: "https://example.com/poster.png",
      name: "dune-poster.png",
      download: download(PNG, "image/png"),
    });

    expect(saved.attachment).toMatchObject({ kind: "image", mime: "image/png", name: "dune-poster.png" });
    expect(saved.attachment.path.startsWith(ATTACHMENTS_DIR)).toBe(true);
    expect(saved.name).toBe("dune-poster.png");
  });

  it("rejects remote content whose bytes do not match a safe type", async () => {
    await expect(saveRemoteAttachment({
      url: "https://example.com/poster.png",
      download: download(Buffer.from("<!doctype html><html>"), "text/html"),
    })).rejects.toBeInstanceOf(RemoteAttachmentError);
    await expect(saveRemoteAttachment({
      url: "https://example.com/script.txt",
      download: download(Buffer.from("#!/bin/sh\nrm -rf /\n"), "text/plain", "script.txt"),
    })).rejects.toBeInstanceOf(RemoteAttachmentError);
    await expect(saveRemoteAttachment({
      url: "https://example.com/script.js",
      download: download(Buffer.from("alert(1)"), "application/javascript", "script.js"),
    })).rejects.toBeInstanceOf(RemoteAttachmentError);
  });

  it("rejects a private URL before attempting the download", async () => {
    let called = false;
    await expect(saveRemoteAttachment({
      url: "https://127.0.0.1/poster.png",
      download: async () => {
        called = true;
        return { bytes: PNG, mime: "image/png", filename: "poster.png" };
      },
    })).rejects.toBeInstanceOf(RemoteAttachmentError);
    expect(called).toBe(false);
  });
});
