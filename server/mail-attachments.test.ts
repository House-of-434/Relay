import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { artifactCandidatesForTurn, mailAttachmentCandidatesForTurn, mailAttachmentRefsForTurn, mergeMailAttachmentRefs } from "./mail-attachments.ts";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "relay-mail-attachments-"));
  mkdirSync(root, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("routed reply attachment refs", () => {
  it("reads a child turn's file even when the child thread is not routed", () => {
    const childFile = join(root, "child-report.md");
    writeFileSync(childFile, "# Report\n");
    const settled = mailAttachmentRefsForTurn([
      { turnId: "child-turn", attachments: [{ kind: "file", path: childFile, name: "report.md", mime: "text/markdown" }] },
    ], "child-turn", root);
    expect(settled.refs).toEqual([{ path: childFile, filename: "report.md", mimeType: "text/markdown" }]);
    expect(settled.omitted).toEqual([]);
  });

  it("ignores other turns, non-file attachments, and out-of-store paths", () => {
    const good = join(root, "good.txt");
    writeFileSync(good, "hello");
    const empty = join(root, "empty.txt");
    writeFileSync(empty, "");
    const outside = join(tmpdir(), "outside.txt");
    writeFileSync(outside, "outside");
    const settled = mailAttachmentRefsForTurn([
      { turnId: "other", attachments: [{ kind: "file", path: good, name: "good.txt", mime: "text/plain" }] },
      { turnId: "turn-1", attachments: [
        { kind: "image", path: good, name: "good.png", mime: "image/png" },
        { kind: "file", path: outside, name: "outside.txt", mime: "text/plain" },
        { kind: "file", path: empty, name: "empty.txt", mime: "text/plain" },
        { kind: "file", path: good, name: "good.txt", mime: "text/plain" },
      ] },
    ], "turn-1", root);
    expect(settled.refs).toEqual([
      { path: good, filename: "good.txt", mimeType: "text/plain" },
    ]);
    expect(settled.omitted).toEqual(["empty.txt"]);
  });

  it("omits dangling paths at settle instead of entering the row", () => {
    const settled = mailAttachmentRefsForTurn([
      { turnId: "turn-1", attachments: [{ kind: "file", path: join(root, "missing.pdf"), name: "missing.pdf", mime: "application/pdf" }] },
    ], "turn-1", root);
    expect(settled.refs).toEqual([]);
    expect(settled.omitted).toEqual(["missing.pdf"]);
  });

  it("cleans and truncates a filename to the BFF's limit", () => {
    const file = join(root, "long.txt");
    writeFileSync(file, "hello");
    const name = `${"x".repeat(300)}.txt`;
    const settled = mailAttachmentRefsForTurn([
      { turnId: "turn-1", attachments: [{ kind: "file", path: file, name: `evil\r\n${name}`, mime: "text/plain" }] },
    ], "turn-1", root);
    expect(settled.omitted).toEqual([]);
    expect(settled.refs[0]!.filename.length).toBe(255);
    expect(settled.refs[0]!.filename).not.toContain("\n");
    expect(settled.refs[0]!.filename).not.toContain("\r");
  });

  it("omits a malformed MIME at settle instead of dead-lettering at the BFF", () => {
    const file = join(root, "notes.txt");
    writeFileSync(file, "hello");
    const settled = mailAttachmentRefsForTurn([
      { turnId: "turn-1", attachments: [{ kind: "file", path: file, name: "notes.txt", mime: "text/plain; charset=utf-8" }] },
    ], "turn-1", root);
    expect(settled.refs).toEqual([]);
    expect(settled.omitted).toEqual(["notes.txt"]);
  });

  it("keeps delegation candidates ungated so the parent merge discloses drops once", () => {
    const childFile = join(root, "child-report.md");
    writeFileSync(childFile, "# Report\n");
    expect(mailAttachmentCandidatesForTurn([
      { turnId: "child-turn", attachments: [{ kind: "file", path: childFile, name: "report.md", mime: "text/markdown" }] },
    ], "child-turn", root)).toEqual([{ path: childFile, filename: "report.md", mimeType: "text/markdown" }]);
  });

  it("collects artifacts from any message in a turn, not only the terminal text", () => {
    const doc = join(root, "report.pdf");
    const image = join(root, "chart.png");
    writeFileSync(doc, "%PDF-1.7\n");
    writeFileSync(image, "image");
    expect(artifactCandidatesForTurn([
      { turnId: "turn-1", attachments: [{ kind: "file", path: doc, name: "report.pdf", mime: "application/pdf" }] },
      { turnId: "turn-1", attachments: [{ kind: "image", path: image, name: "chart.png", mime: "image/png" }] },
      { turnId: "turn-2", attachments: [{ kind: "file", path: doc, name: "other.pdf", mime: "application/pdf" }] },
    ], "turn-1", root).map((ref) => ref.filename)).toEqual(["report.pdf", "chart.png"]);
  });

  it("keeps email file-only while the all-artifact collector preserves kinds", () => {
    const image = join(root, "chart.png");
    const audio = join(root, "note.mp3");
    const doc = join(root, "report.pdf");
    writeFileSync(image, "image");
    writeFileSync(audio, "audio");
    writeFileSync(doc, "%PDF-1.7\n");
    const messages = [{
      turnId: "child-turn",
      attachments: [
        { kind: "image", path: image, name: "chart.png", mime: "image/png" },
        { kind: "audio", path: audio, name: "note.mp3", mime: "audio/mpeg" },
        { kind: "file", path: doc, name: "report.pdf", mime: "application/pdf" },
      ],
    }];
    expect(artifactCandidatesForTurn(messages, "child-turn", root).map((ref) => ref.kind))
      .toEqual(["image", "audio", "file"]);
    expect(mailAttachmentCandidatesForTurn(messages, "child-turn", root).map((ref) => ref.filename))
      .toEqual(["report.pdf"]);
  });

  it("drops delegated images and audio from the email merge", () => {
    const image = join(root, "chart.png");
    const doc = join(root, "report.pdf");
    writeFileSync(image, "image");
    writeFileSync(doc, "%PDF-1.7\n");
    expect(mergeMailAttachmentRefs([[
      { path: image, filename: "chart.png", mimeType: "image/png", kind: "image" },
      { path: doc, filename: "report.pdf", mimeType: "application/pdf", kind: "file" },
      { path: doc, filename: "legacy.pdf", mimeType: "application/pdf" },
    ]], root).refs.map((ref) => ref.filename)).toEqual(["report.pdf"]);
  });

  it("merges parent and child refs without duplicates", () => {
    const a = join(root, "a.md");
    const b = join(root, "b.md");
    writeFileSync(a, "a");
    writeFileSync(b, "b");
    expect(mergeMailAttachmentRefs([
      [{ path: a, filename: "a.md", mimeType: "text/markdown" }],
      [
        { path: b, filename: "b.md", mimeType: "text/markdown" },
        { path: a, filename: "a.md", mimeType: "text/markdown" },
      ],
    ], root)).toEqual({
      refs: [
        { path: a, filename: "a.md", mimeType: "text/markdown" },
        { path: b, filename: "b.md", mimeType: "text/markdown" },
      ],
      omitted: [],
    });
  });
});
