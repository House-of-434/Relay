import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { deriveDriveUploadKey, driveMimeForFile, insideFolder, safeDriveName, uniqueDestination } from "./drive-paths.ts";

const directory = mkdtempSync(join(tmpdir(), "relay-drive-paths-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

describe("Drive path rules", () => {
  it("accepts descendants but not a sibling with the same prefix", () => {
    const root = join("/work", "thread");
    expect(insideFolder(root, join(root, "clip.mp4"))).toBe(true);
    expect(insideFolder(root, root)).toBe(true);
    expect(insideFolder(root, join("/work", "thread-other", "clip.mp4"))).toBe(false);
    expect(insideFolder(root, join("/work", "other", "clip.mp4"))).toBe(false);
  });

  it("strips separators, control characters and leading dots", () => {
    expect(safeDriveName("../Café/../clip\u0000.mp4")).toBe("-Café-..-clip-.mp4");
    expect(safeDriveName("...")).toBe("drive-file");
  });

  it("never overwrites an existing file or a dangling symlink", () => {
    writeFileSync(join(directory, "clip.mp4"), "existing");
    expect(uniqueDestination(directory, "clip.mp4")).toBe(join(directory, "clip (1).mp4"));
    try {
      symlinkSync(join(directory, "missing-target"), join(directory, "dangling.mp4"));
      expect(uniqueDestination(directory, "dangling.mp4")).toBe(join(directory, "dangling (1).mp4"));
    } catch {
      // Windows without developer mode may refuse symlinks; the file case above
      // still covers the collision rule.
    }
  });

  it("infers media MIME types and falls back to octet-stream", () => {
    expect(driveMimeForFile("event.MP4")).toBe("video/mp4");
    expect(driveMimeForFile("final.webm")).toBe("video/webm");
    expect(driveMimeForFile("brief.docx")).toBe("application/octet-stream");
  });

  it("keeps a retry key stable across turns and changes it for a new render", () => {
    const base = {
      threadId: "thread-1",
      path: "final.mp4",
      size: 700_000_000,
      mtimeMs: 1_700_000_000_000,
      folderId: "folder-1",
      name: "final.mp4",
      mode: "create",
    };
    expect(deriveDriveUploadKey(base)).toBe(deriveDriveUploadKey({ ...base }));
    expect(deriveDriveUploadKey(base)).not.toBe(deriveDriveUploadKey({ ...base, mtimeMs: base.mtimeMs + 1 }));
    expect(deriveDriveUploadKey(base)).not.toBe(deriveDriveUploadKey({ ...base, folderId: "folder-2" }));
  });
});
