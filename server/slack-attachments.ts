import { createHash } from "node:crypto";
import { posix } from "node:path";

import {
  deleteAttachment,
  extensionForFileMime,
  extensionForMime,
  saveFile,
  saveImage,
} from "./attachments.ts";
import { SLACK_FILE_MAX_BYTES, type SlackApi } from "./slack-client.ts";
import type { SlackFileRef } from "./slack-events.ts";

export const SLACK_INPUT_MAX_FILES = 10;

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

const BLOCKED_MIMES = new Set([
  "text/html",
  "application/xhtml+xml",
  "image/svg+xml",
  "application/javascript",
  "text/javascript",
  "application/x-javascript",
  "application/x-sh",
  "application/x-csh",
  "application/x-executable",
  "application/x-msdownload",
  "application/x-msdos-program",
  "application/zip",
  "application/x-zip-compressed",
  "application/x-7z-compressed",
  "application/x-rar-compressed",
  "application/gzip",
  "application/x-tar",
]);

function normalizedMime(mime: string | undefined): string {
  return (mime ?? "").split(";")[0]!.trim().toLowerCase();
}

function startsWith(bytes: Buffer, signature: string | readonly number[]): boolean {
  if (typeof signature === "string") {
    return bytes.subarray(0, signature.length).toString("binary") === signature;
  }
  if (bytes.length < signature.length) return false;
  for (let index = 0; index < signature.length; index += 1) {
    if (bytes[index] !== signature[index]) return false;
  }
  return true;
}

function looksLikeMarkup(bytes: Buffer): boolean {
  const head = bytes.subarray(0, 512).toString("utf8").trimStart().toLowerCase();
  return head.startsWith("<!doctype html") ||
    head.startsWith("<html") ||
    head.startsWith("<svg") ||
    head.startsWith("<?xml") ||
    /<(?:script|iframe|object|embed)\b/.test(head);
}

function assertNotExecutable(bytes: Buffer): void {
  if (
    startsWith(bytes, "MZ") ||
    startsWith(bytes, [0x7f, 0x45, 0x4c, 0x46]) ||
    startsWith(bytes, [0xfe, 0xed, 0xfa, 0xce]) ||
    startsWith(bytes, [0xfe, 0xed, 0xfa, 0xcf]) ||
    startsWith(bytes, [0xcf, 0xfa, 0xed, 0xfe]) ||
    startsWith(bytes, [0xca, 0xfe, 0xba, 0xbe]) ||
    startsWith(bytes, "#!")
  ) {
    throw new SlackAttachmentError("executables and scripts are not supported");
  }
}

function assertZipDocument(bytes: Buffer): void {
  if (!startsWith(bytes, [0x50, 0x4b, 0x03, 0x04])) {
    throw new SlackAttachmentError("file content does not match its declared type");
  }
}

function assertOleDocument(bytes: Buffer): void {
  if (!startsWith(bytes, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) {
    throw new SlackAttachmentError("file content does not match its declared type");
  }
}

function assertText(bytes: Buffer): void {
  if (bytes.includes(0)) throw new SlackAttachmentError("binary content is not a text document");
  if (looksLikeMarkup(bytes)) throw new SlackAttachmentError("HTML, SVG, and markup files are not supported");
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new SlackAttachmentError("text document is not valid UTF-8");
  }
}

/** Verify the bytes themselves, not just Slack's declared MIME. The save path
 * already has a MIME allowlist; this closes the "declared text/plain, actual
 * HTML" and "declared PDF, actual executable" gaps before anything is stored. */
export function validateSlackAttachmentContent(input: {
  name: string;
  mime: string | undefined;
  bytes: Buffer;
}): string {
  const mime = normalizedMime(input.mime);
  if (!mime) throw new SlackAttachmentError("attachment has no content type");
  if (BLOCKED_MIMES.has(mime)) throw new SlackAttachmentError(`${mime} files are not supported`);
  const image = extensionForMime(mime);
  const file = extensionForFileMime(mime);
  if (!image && !file) throw new SlackAttachmentError(`${mime} files are not supported`);
  if (input.bytes.byteLength === 0) throw new SlackAttachmentError("attachment is empty");
  if (input.bytes.byteLength > SLACK_FILE_MAX_BYTES) {
    throw new SlackAttachmentError(`attachment exceeds ${SLACK_FILE_MAX_BYTES} bytes`);
  }

  assertNotExecutable(input.bytes);

  if (mime === "image/png" && !startsWith(input.bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    throw new SlackAttachmentError("file content does not match its declared image type");
  }
  if (mime === "image/jpeg" && !startsWith(input.bytes, [0xff, 0xd8, 0xff])) {
    throw new SlackAttachmentError("file content does not match its declared image type");
  }
  if (mime === "image/gif" && !startsWith(input.bytes, "GIF87a") && !startsWith(input.bytes, "GIF89a")) {
    throw new SlackAttachmentError("file content does not match its declared image type");
  }
  if (mime === "image/webp" && !(startsWith(input.bytes, "RIFF") && startsWith(input.bytes.subarray(8), "WEBP"))) {
    throw new SlackAttachmentError("file content does not match its declared image type");
  }
  if (mime === "application/pdf" && !startsWith(input.bytes, "%PDF-")) {
    throw new SlackAttachmentError("file content does not match its declared type");
  }
  if ((mime === "application/rtf" || mime === "text/rtf") && !startsWith(input.bytes, "{\\rtf")) {
    throw new SlackAttachmentError("file content does not match its declared type");
  }
  if (
    mime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" ||
    mime === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" ||
    mime === "application/vnd.openxmlformats-officedocument.presentationml.presentation" ||
    mime === "application/vnd.oasis.opendocument.text" ||
    mime === "application/vnd.oasis.opendocument.spreadsheet" ||
    mime === "application/vnd.oasis.opendocument.presentation"
  ) {
    assertZipDocument(input.bytes);
  }
  if (mime === "application/msword" || mime === "application/vnd.ms-excel" || mime === "application/vnd.ms-powerpoint") {
    assertOleDocument(input.bytes);
  }
  if (mime === "application/json") {
    try {
      JSON.parse(input.bytes.toString("utf8"));
    } catch {
      throw new SlackAttachmentError("JSON attachment is not valid JSON");
    }
  }
  if (mime.startsWith("text/") || mime === "application/json") assertText(input.bytes);
  if (mime === "video/webm" || mime === "audio/webm") {
    if (!startsWith(input.bytes, [0x1a, 0x45, 0xdf, 0xa3])) {
      throw new SlackAttachmentError("file content does not match its declared media type");
    }
  }
  if (mime === "video/mp4" || mime === "video/quicktime" || mime === "audio/mp4" || mime === "audio/x-m4a" || mime === "audio/aac") {
    if (!startsWith(input.bytes.subarray(4), "ftyp")) {
      throw new SlackAttachmentError("file content does not match its declared media type");
    }
  }
  if (mime === "audio/ogg" || mime === "audio/opus") {
    if (!startsWith(input.bytes, "OggS")) throw new SlackAttachmentError("file content does not match its declared media type");
  }
  if (mime === "audio/flac" || mime === "audio/x-flac") {
    if (!startsWith(input.bytes, "fLaC")) throw new SlackAttachmentError("file content does not match its declared media type");
  }
  if (mime === "audio/wav" || mime === "audio/x-wav" || mime === "audio/wave") {
    if (!(startsWith(input.bytes, "RIFF") && startsWith(input.bytes.subarray(8), "WAVE"))) {
      throw new SlackAttachmentError("file content does not match its declared media type");
    }
  }
  if (mime === "audio/mpeg") {
    const mp3Frame = input.bytes.length >= 2 && input.bytes[0] === 0xff && ((input.bytes[1] ?? 0) & 0xe0) === 0xe0;
    if (!startsWith(input.bytes, "ID3") && !mp3Frame) {
      throw new SlackAttachmentError("file content does not match its declared media type");
    }
  }
  return mime;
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

async function* oneChunk(bytes: Buffer): AsyncGenerator<Buffer> {
  yield bytes;
}

/** Download, validate, and persist every file in one Slack message. Any
 * failure rejects the whole set and removes files this attempt created, so a
 * partial attachment set never reaches a Relay turn. */
export async function downloadSlackAttachments(input: {
  api: Pick<SlackApi, "filesInfo" | "downloadFile">;
  files: SlackFileRef[];
}): Promise<SlackInputAttachment[]> {
  if (input.files.length === 0) return [];
  if (input.files.length > SLACK_INPUT_MAX_FILES) {
    throw new SlackAttachmentError(`attach no more than ${SLACK_INPUT_MAX_FILES} files to one message`);
  }

  const saved: SlackInputAttachment[] = [];
  try {
    for (const ref of input.files) {
      if (!ref.id) throw new SlackAttachmentError("Slack attachment has no file id");
      const info = await input.api.filesInfo(ref.id);
      if (info.file.size !== undefined && info.file.size > SLACK_FILE_MAX_BYTES) {
        throw new SlackAttachmentError(`attachment exceeds ${SLACK_FILE_MAX_BYTES} bytes`);
      }
      const url = info.file.url_private_download ?? info.file.url_private;
      if (!url) throw new SlackAttachmentError("Slack did not provide a downloadable file");
      const bytes = await input.api.downloadFile(url, SLACK_FILE_MAX_BYTES);
      const mime = validateSlackAttachmentContent({
        name: info.file.name ?? ref.name ?? "attachment",
        mime: info.file.mimetype ?? ref.mimetype,
        bytes,
      });
      const name = displayName(info.file.name ?? info.file.title ?? ref.name, "attachment");
      const uploadId = attachmentUploadId(ref.id);

      if (extensionForMime(mime)) {
        const stored = saveImage(bytes, mime, uploadId);
        saved.push({ kind: "image", path: stored.path, name, mime: stored.mime, bytes: stored.bytes });
        continue;
      }
      const stored = await saveFile(oneChunk(bytes), name, mime, {
        uploadId,
        expectedBytes: bytes.byteLength,
      });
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
