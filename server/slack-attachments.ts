import { createHash } from "node:crypto";
import { posix } from "node:path";

import {
  deleteAttachment,
  extensionForFileMime,
  extensionForMime,
  IMAGE_MAX_BYTES,
  MAX_ATTACHMENT_FILES,
  maxBytesForMime,
  saveFile,
  saveImage,
} from "./attachments.ts";
import { AttachmentContentError, validateAttachmentContent, validateAttachmentStream } from "./attachment-content.ts";
import type { SlackApi } from "./slack-client.ts";
import type { SlackFileRef } from "./slack-events.ts";

export interface SlackInputAttachment {
  kind: "image" | "file";
  path: string;
  name: string;
  mime: string;
  bytes: number;
}

export class SlackAttachmentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SlackAttachmentError";
  }
}

function displayName(name: string | undefined, fallback: string): string {
  const base = (name ?? "").replace(/\\/g, "/").split("/").pop() ?? "";
  const safe = Array.from(base, (character) => {
    const code = character.charCodeAt(0);
    return code <= 31 || code === 127 || "<>:\"|?*".includes(character) ? "_" : character;
  }).join("");
  const cleaned = safe
    .replace(/^\.+/, "")
    .replace(/\s+/g, " ")
    .trim();
  const bounded = Array.from(cleaned).slice(0, 180).join("");
  return bounded || fallback;
}

/** Stable upload id so a retry after a crash reuses the same committed file
 * instead of leaking a second copy. Shaped like a UUIDv5 for saveFile. */
function attachmentUploadId(fileId: string): string {
  const bytes = createHash("sha256").update(`relay-slack-input:${fileId}`).digest();
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** Download, validate, and persist every file in one Slack message. The
 * policy is shared with the composer; this file is only Slack's transport.
 * Documents and media both stream to disk — a 1 GB video must never be
 * buffered in the harness — while images stay buffered because the image
 * store takes bytes, and an image is at most 10 MB by policy. */
export async function downloadSlackAttachments(input: {
  api: Pick<SlackApi, "filesInfo" | "downloadFile" | "downloadFileStream">;
  files: SlackFileRef[];
}): Promise<SlackInputAttachment[]> {
  if (input.files.length === 0) return [];
  if (input.files.length > MAX_ATTACHMENT_FILES) {
    throw new SlackAttachmentError(`attach no more than ${MAX_ATTACHMENT_FILES} files to one message`);
  }

  const saved: SlackInputAttachment[] = [];
  try {
    for (const ref of input.files) {
      if (!ref.id) throw new SlackAttachmentError("Slack attachment has no file id");
      const info = await input.api.filesInfo(ref.id);
      const mime = (info.file.mimetype ?? ref.mimetype ?? "").split(";")[0]!.trim().toLowerCase();
      if (!mime) throw new SlackAttachmentError("attachment has no content type");
      const isImage = extensionForMime(mime) !== null;
      const supported = isImage || extensionForFileMime(mime) !== null;
      if (!supported) throw new SlackAttachmentError(`${mime} files are not supported`);
      const cap = isImage ? IMAGE_MAX_BYTES : maxBytesForMime(mime);
      if (info.file.size !== undefined && info.file.size > cap) {
        throw new SlackAttachmentError(`attachment exceeds ${cap} bytes`);
      }
      const url = info.file.url_private_download ?? info.file.url_private;
      if (!url) throw new SlackAttachmentError("Slack did not provide a downloadable file");
      const name = displayName(info.file.name ?? info.file.title ?? ref.name, "attachment");
      const uploadId = attachmentUploadId(ref.id);

      if (isImage) {
        const bytes = await input.api.downloadFile(url, cap);
        try {
          validateAttachmentContent({ mime, bytes });
        } catch (error) {
          if (error instanceof AttachmentContentError) throw new SlackAttachmentError(error.message);
          throw error;
        }
        const stored = saveImage(bytes, mime, uploadId);
        saved.push({ kind: "image", path: stored.path, name, mime: stored.mime, bytes: stored.bytes });
        continue;
      }
      // saveFile enforces the same per-type cap and cleans its own partial on
      // failure; the stream validator checks the first bytes match the claim.
      let stored;
      try {
        stored = await saveFile(
          validateAttachmentStream(input.api.downloadFileStream(url, cap), mime),
          name,
          mime,
          { uploadId, expectedBytes: info.file.size },
        );
      } catch (error) {
        if (error instanceof AttachmentContentError) throw new SlackAttachmentError(error.message);
        throw error;
      }
      saved.push({ kind: "file", path: stored.path, name: stored.name, mime: stored.mime, bytes: stored.bytes });
    }
  } catch (error) {
    for (const attachment of saved) deleteAttachment(attachment.path);
    throw error;
  }
  return saved;
}

function escapeAttribute(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** The same transport tags the Relay composer uses, with server-saved paths.
 * Slack file URLs and tokens never enter the prompt. */
export function slackAttachmentTags(attachments: ReadonlyArray<SlackInputAttachment>): string {
  return attachments.map((attachment) =>
    `<attached-${attachment.kind} path="${escapeAttribute(attachment.path)}" name="${escapeAttribute(posix.basename(attachment.name))}" />`
  ).join("\n");
}
