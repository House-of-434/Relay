import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AttachmentGallery, collectMessageFiles, isAudioAttachment, isVideoAttachment, MessageAttachmentGallery, splitMessageAttachments } from "./AttachmentGallery";
import { messageFileDownloadUrl, messageFileStreamUrl } from "./AttachmentPreview";
import { renderStatic } from "./test-render";

const message = { threadId: "thread/one", messageId: "message two" };
const file = { path: "/workspace/demo.mp4", name: "demo.mp4", linked: true };
const image = { path: "/store/123e4567-e89b-42d3-a456-426614174000.png", name: "Overview.png", private: true };
afterEach(() => vi.unstubAllGlobals());

describe("bot-attached files", () => {
  const attachments = [
    { kind: "image" as const, path: "/store/aaaa.png", mime: "image/png" },
    { kind: "file" as const, path: "/store/bbbb.mp3", mime: "audio/mpeg", name: "song.mp3" },
    { kind: "file" as const, path: "/store/cccc.pptx", mime: "application/vnd.openxmlformats-officedocument.presentationml.presentation", name: "deck.pptx" },
  ];

  it("splits a message's attachments into images and private files, keeping display names", () => {
    expect(splitMessageAttachments(attachments)).toEqual({
      images: ["/store/aaaa.png"],
      files: [
        { path: "/store/bbbb.mp3", name: "song.mp3", private: true },
        { path: "/store/cccc.pptx", name: "deck.pptx", private: true },
      ],
    });
    expect(splitMessageAttachments(undefined)).toEqual({ images: [], files: [] });
    // Voice notes have their own player; unknown future kinds aren't images.
    expect(splitMessageAttachments([
      ...attachments, { kind: "audio", path: "/store/voice.mp3" }, { kind: "future", path: "/store/unknown" },
    ])).toEqual(splitMessageAttachments(attachments));
  });

  it("shows an attached clip as a play button and a deck as a save chip, without repeating a linked one", () => {
    const render = (text: string) => renderStatic(
      createElement(MessageAttachmentGallery, { text, attachments, message }));
    const html = render("");
    expect(html).toContain("song.mp3");
    expect(html).toContain("deck.pptx");
    expect(html).toContain("Play song.mp3");
    // A link to a file that is already attached adds no second card.
    expect(render("Done: [the deck](/store/cccc.pptx)")).toBe(html);
  });

  it("does not turn an unattached audio path into a player", () => {
    const html = renderStatic(createElement(AttachmentGallery, { files: [{ path: "/store/x.mp3", name: "x.mp3" }], message }));
    expect(html).not.toContain("Play x.mp3");
  });
});

describe("audio attachments", () => {
  it("recognizes audio by suffix only", () => {
    for (const name of ["a.mp3", "a.M4A", "a.wav", "a.ogg", "a.opus", "a.flac", "a.aac"]) expect(isAudioAttachment(`/store/${name}`)).toBe(true);
    expect(isAudioAttachment("/store/a.mp3.exe")).toBe(false);
    expect(isAudioAttachment("/store/a.mp4")).toBe(false);
  });

  
  
  });

describe("message gallery", () => {
  it("collects only rendered local file links, including references, with generated files deduplicated", () => {
    const text = [
      "I wrote [report](./report.pdf) and [again](./report.pdf).",
      "[video][clip]",
      "",
      "[clip]: ./demo.mp4",
      "",
      "![image](./image.png)",
      "[![linked image](./image.png)](./full.png)",
      "[generated](file:///store/123e4567-e89b-42d3-a456-426614174000.png)",
      "[web](https://example.com/file.pdf) [network](//example.com/file.pdf) [anchor](#section)",
      "`[code](./secret.txt)`",
      "```md\n[example](./secret.txt)\n```",
      "Plain prose /workspace/private.txt",
    ].join("\n");
    expect(collectMessageFiles(text, [image.path])).toEqual([
      { path: "./report.pdf", name: "report.pdf", linked: true },
      { path: "./demo.mp4", name: "demo.mp4", linked: true },
    ]);
  });

  it("handles Windows and encoded paths while keeping a safe filename", () => {
    expect(collectMessageFiles("[release](file:///C:/work/release%20notes.pdf) [video](./demo.MP4#section)"))
      .toEqual([
        { path: "file:///C:/work/release%20notes.pdf", name: "release notes.pdf", linked: true },
        { path: "./demo.MP4#section", name: "demo.MP4", linked: true },
      ]);
    expect(isVideoAttachment("./demo.MP4#section")).toBe(true);
    expect(isVideoAttachment("./movie.mp4.html")).toBe(false);
  });

  it("sends a Windows path with its backslash before punctuation intact", () => {
    expect(collectMessageFiles("[report](C:\\Users\\Maus\\.relay\\workspaces\\bot\\report.md)")).toEqual([
      { path: "C:\\Users\\Maus\\.relay\\workspaces\\bot\\report.md", name: "report.md", linked: true },
    ]);
  });

  it("does not decode file URLs twice or mistake filename characters for URL suffixes", () => {
    expect(collectMessageFiles("[video](file:///work/demo%23one.mp4) [percent](file:///work/r%2520.pdf) [space](file:///work/r%20.pdf)"))
      .toEqual([
        { path: "file:///work/demo%23one.mp4", name: "demo#one.mp4", linked: true },
        { path: "file:///work/r%2520.pdf", name: "r%20.pdf", linked: true },
        { path: "file:///work/r%20.pdf", name: "r .pdf", linked: true },
      ]);
    expect(isVideoAttachment("file:///work/demo%23one.mp4")).toBe(true);
  });

  it("shows one compact collection, keeps file actions explicit, and never eagerly loads videos", () => {
    const markup = renderStatic(createElement(AttachmentGallery, {
      images: [image], files: [file, { path: "/workspace/report.pdf", name: "report.pdf", linked: true }], message,
    }));
    expect(markup).toContain("3 attachments");
    expect(markup).toContain("Overview.png");
    expect(markup).toContain("Load video");
    expect(markup).toContain("Save a copy of demo.mp4");
    expect(markup).toContain("Save a copy of report.pdf");
    expect(markup).toContain("divide-y");
    expect(markup).not.toContain("Open file");
    expect(markup).toContain("loading=\"lazy\"");
    expect(markup).not.toContain("<video");
    expect(markup).not.toContain("src=\"/workspace/");
  });

  it("groups previewable files into one divided container", () => {
    const markup = renderStatic(createElement(AttachmentGallery, {
      files: [
        { path: "/workspace/report.md", name: "report.md", linked: true },
        { path: "/workspace/run.py", name: "run.py", linked: true },
      ],
      message,
    }));
    expect(markup).toContain("2 attachments");
    expect(markup).toContain("divide-y");
    expect(markup).toContain("Markdown");
    expect(markup).toContain("Python");
    expect(markup).toContain("Preview");
  });

  it("collapses large collections and deduplicates paths", () => {
    const markup = renderStatic(createElement(AttachmentGallery, {
      images: [image, image],
      files: Array.from({ length: 5 }, (_, index) => ({ path: `./file${index}.pdf`, name: `file${index}.pdf`, linked: true })),
      message,
    }));
    expect(markup).toContain("6 attachments");
    expect(markup).toContain("Show 2 more");
    expect(markup).toContain("aria-expanded=\"false\"");
    expect(markup).not.toContain("file3.pdf");
    expect(markup).not.toContain("file4.pdf");
  });

  it("keeps legacy attachments visible but inert and does not expose a video preview without message context", () => {
    const markup = renderStatic(createElement(AttachmentGallery, { images: [{ path: "/old/image.png", name: "Old.png" }], files: [file] }));
    expect(markup).toContain("Old.png");
    expect(markup).toContain("demo.mp4");
    expect(markup).toContain("Unavailable");
    expect(markup).not.toContain("Load video");
    expect(markup).not.toContain("<button");
    expect(markup).not.toContain("<img");
  });
});

describe("media streaming", () => {
  it("streams video and audio from the message-scoped GET instead of buffering bytes", () => {
    expect(messageFileStreamUrl(file.path, message)).toBe(
      "/api/threads/thread%2Fone/messages/message%20two/file?path=%2Fworkspace%2Fdemo.mp4",
    );
    expect(messageFileDownloadUrl(file.path, message)).toBe(
      "/api/threads/thread%2Fone/messages/message%20two/file?path=%2Fworkspace%2Fdemo.mp4&download=1",
    );
  });
});
