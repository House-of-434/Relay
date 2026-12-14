// Pure path and naming rules for the Drive tools. Kept out of server/index.ts
// so containment, collision handling and key stability can be tested without a
// live harness.
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { extname, join, sep } from "node:path";

export function insideFolder(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root.endsWith(sep) ? root : root + sep);
}

export function safeDriveName(value: string): string {
  const forbidden = '<>:"/\\|?*';
  let cleaned = "";
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    cleaned += code < 32 || code === 127 || forbidden.includes(character) ? "-" : character;
  }
  cleaned = cleaned.replace(/^\.+/, "").trim();
  return cleaned.slice(0, 200) || "drive-file";
}

/** Never overwrite an existing entry, including a dangling symlink: lstat is
 * deliberately not exists(). */
export function uniqueDestination(root: string, preferred: string): string {
  const extension = extname(preferred);
  const stem = preferred.slice(0, preferred.length - extension.length);
  const occupied = (path: string): boolean => {
    try {
      lstatSync(path);
      return true;
    } catch {
      return false;
    }
  };
  let candidate = join(root, preferred);
  for (let index = 1; occupied(candidate); index += 1) {
    candidate = join(root, `${stem} (${index})${extension}`);
  }
  return candidate;
}

export function driveMimeForFile(path: string): string {
  const extension = extname(path).toLowerCase();
  const map: Record<string, string> = {
    ".mp4": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm", ".m4v": "video/x-m4v",
    ".mp3": "audio/mpeg", ".wav": "audio/wav", ".aiff": "audio/aiff", ".m4a": "audio/mp4",
    ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp",
    ".pdf": "application/pdf", ".srt": "application/x-subrip", ".vtt": "text/vtt",
    ".csv": "text/csv", ".json": "application/json", ".md": "text/markdown", ".txt": "text/plain",
  };
  return map[extension] ?? "application/octet-stream";
}

/** Deliberately stable across turns: a lost response must not create a
 * duplicate when the model retries. A new render changes size or mtime and
 * therefore gets a new key; an intentional duplicate of unchanged bytes can
 * pass an explicit idempotencyKey. */
export function deriveDriveUploadKey(input: {
  threadId: string;
  path: string;
  size: number;
  mtimeMs: number;
  folderId?: string;
  name: string;
  mode: string;
  fileId?: string;
}): string {
  return createHash("sha256").update(JSON.stringify(input)).digest("base64url");
}
