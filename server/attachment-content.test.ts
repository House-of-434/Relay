import { describe, expect, it } from "vitest";

import { AttachmentContentError, validateAttachmentContent, validateAttachmentHeader } from "./attachment-content.ts";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);
const PDF = Buffer.from("%PDF-1.7\nfixture\n");
const TEXT = Buffer.from("hello world\n");

describe("attachment content policy", () => {
  it("accepts a real image, document, and text file", () => {
    expect(validateAttachmentContent({ mime: "image/png", bytes: PNG })).toMatchObject({ kind: "image", mime: "image/png" });
    expect(validateAttachmentContent({ mime: "application/pdf", bytes: PDF })).toMatchObject({ kind: "file", mime: "application/pdf" });
    expect(validateAttachmentContent({ mime: "text/plain", bytes: TEXT })).toMatchObject({ kind: "file", mime: "text/plain" });
  });

  it("rejects a declared MIME that does not match the bytes", () => {
    expect(() => validateAttachmentContent({ mime: "image/png", bytes: PDF })).toThrow(AttachmentContentError);
    expect(() => validateAttachmentContent({ mime: "application/pdf", bytes: TEXT })).toThrow(AttachmentContentError);
  });

  it("rejects HTML, SVG, archives, scripts, and executables", () => {
    expect(() => validateAttachmentContent({ mime: "text/plain", bytes: Buffer.from("<!doctype html><html>") }))
      .toThrow(AttachmentContentError);
    expect(() => validateAttachmentContent({ mime: "image/svg+xml", bytes: Buffer.from("<svg/>") }))
      .toThrow(AttachmentContentError);
    expect(() => validateAttachmentContent({ mime: "application/zip", bytes: Buffer.from("PK\u0003\u0004") }))
      .toThrow(AttachmentContentError);
    expect(() => validateAttachmentContent({ mime: "text/plain", bytes: Buffer.from("#!/bin/sh\n") }))
      .toThrow(AttachmentContentError);
    expect(() => validateAttachmentContent({ mime: "application/pdf", bytes: Buffer.from("MZ\u0000\u0000") }))
      .toThrow(AttachmentContentError);
  });

  it("validates a header without requiring the full file", () => {
    expect(validateAttachmentHeader({ mime: "application/pdf", bytes: Buffer.from("%PDF-1.7") }))
      .toEqual({ kind: "file", mime: "application/pdf" });
    expect(() => validateAttachmentHeader({ mime: "application/pdf", bytes: Buffer.from("<html>") }))
      .toThrow(AttachmentContentError);
  });
});
