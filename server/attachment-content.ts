import {
  IMAGE_MAX_BYTES,
  extensionForFileMime,
  extensionForMime,
  maxBytesForMime,
} from "./attachments.ts";

export class AttachmentContentError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = "AttachmentContentError";
    this.status = status;
  }
}

export type AttachmentContentKind = "image" | "file";

export interface ValidatedAttachmentContent {
  kind: AttachmentContentKind;
  mime: string;
  maxBytes: number;
}

function normalizedMime(mime: string | undefined): string {
  return (mime ?? "").split(";")[0]!.trim().toLowerCase();
}

function attachmentKind(mime: string): AttachmentContentKind | undefined {
  if (extensionForMime(mime)) return "image";
  if (extensionForFileMime(mime)) return "file";
  return undefined;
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
    throw new AttachmentContentError("executables and scripts are not supported");
  }
}

function assertZipDocument(bytes: Buffer): void {
  if (!startsWith(bytes, [0x50, 0x4b, 0x03, 0x04])) {
    throw new AttachmentContentError("file content does not match its declared type");
  }
}

function assertOleDocument(bytes: Buffer): void {
  if (!startsWith(bytes, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) {
    throw new AttachmentContentError("file content does not match its declared type");
  }
}

function assertText(bytes: Buffer): void {
  if (bytes.includes(0)) throw new AttachmentContentError("binary content is not a text document");
  if (looksLikeMarkup(bytes)) throw new AttachmentContentError("HTML, SVG, and markup files are not supported");
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new AttachmentContentError("text document is not valid UTF-8");
  }
}

/** Verify a prefix before a streamed upload commits. It catches declared-MIME
 * lies that the first bytes already disprove without buffering the file. */
export function validateAttachmentHeader(input: {
  mime: string | undefined;
  bytes: Buffer;
}): { kind: AttachmentContentKind; mime: string } {
  const mime = normalizedMime(input.mime);
  if (!mime) throw new AttachmentContentError("attachment has no content type", 415);
  const kind = attachmentKind(mime);
  if (!kind) throw new AttachmentContentError(`${mime} files are not supported`, 415);
  if (input.bytes.byteLength === 0) throw new AttachmentContentError("attachment is empty");

  assertNotExecutable(input.bytes);

  if (kind === "image") {
    if (mime === "image/png" && !startsWith(input.bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
      throw new AttachmentContentError("file content does not match its declared image type");
    }
    if (mime === "image/jpeg" && !startsWith(input.bytes, [0xff, 0xd8, 0xff])) {
      throw new AttachmentContentError("file content does not match its declared image type");
    }
    if (mime === "image/gif" && !startsWith(input.bytes, "GIF87a") && !startsWith(input.bytes, "GIF89a")) {
      throw new AttachmentContentError("file content does not match its declared image type");
    }
    if (mime === "image/webp" && !(startsWith(input.bytes, "RIFF") && startsWith(input.bytes.subarray(8), "WEBP"))) {
      throw new AttachmentContentError("file content does not match its declared image type");
    }
    return { kind, mime };
  }

  if (mime === "application/pdf" && !startsWith(input.bytes, "%PDF-")) {
    throw new AttachmentContentError("file content does not match its declared type");
  }
  if ((mime === "application/rtf" || mime === "text/rtf") && !startsWith(input.bytes, "{\\rtf")) {
    throw new AttachmentContentError("file content does not match its declared type");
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
  if (mime === "video/webm" || mime === "audio/webm") {
    if (!startsWith(input.bytes, [0x1a, 0x45, 0xdf, 0xa3])) {
      throw new AttachmentContentError("file content does not match its declared media type");
    }
  }
  if (mime === "video/mp4" || mime === "video/quicktime" || mime === "audio/mp4" || mime === "audio/x-m4a" || mime === "audio/aac") {
    if (!startsWith(input.bytes.subarray(4), "ftyp")) {
      throw new AttachmentContentError("file content does not match its declared media type");
    }
  }
  if (mime === "audio/ogg" || mime === "audio/opus") {
    if (!startsWith(input.bytes, "OggS")) throw new AttachmentContentError("file content does not match its declared media type");
  }
  if (mime === "audio/flac" || mime === "audio/x-flac") {
    if (!startsWith(input.bytes, "fLaC")) throw new AttachmentContentError("file content does not match its declared media type");
  }
  if (mime === "audio/wav" || mime === "audio/x-wav" || mime === "audio/wave") {
    if (!(startsWith(input.bytes, "RIFF") && startsWith(input.bytes.subarray(8), "WAVE"))) {
      throw new AttachmentContentError("file content does not match its declared media type");
    }
  }
  if (mime === "audio/mpeg") {
    const mp3Frame = input.bytes.length >= 2 && input.bytes[0] === 0xff && ((input.bytes[1] ?? 0) & 0xe0) === 0xe0;
    if (!startsWith(input.bytes, "ID3") && !mp3Frame) {
      throw new AttachmentContentError("file content does not match its declared media type");
    }
  }
  if (mime.startsWith("text/") && looksLikeMarkup(input.bytes)) {
    throw new AttachmentContentError("HTML, SVG, and markup files are not supported");
  }
  return { kind, mime };
}

/** Verify buffered bytes before storing them. The allowlist comes from the
 * same attachment policy the composer uses, so Slack and web uploads cannot
 * drift on accepted types or limits. */
export function validateAttachmentContent(input: {
  mime: string | undefined;
  bytes: Buffer;
}): ValidatedAttachmentContent {
  const header = validateAttachmentHeader(input);
  const maxBytes = header.kind === "image" ? IMAGE_MAX_BYTES : maxBytesForMime(header.mime);
  if (input.bytes.byteLength > maxBytes) {
    throw new AttachmentContentError(`attachment exceeds ${maxBytes} bytes`, 413);
  }
  if (header.mime === "application/json") {
    try {
      JSON.parse(input.bytes.toString("utf8"));
    } catch {
      throw new AttachmentContentError("JSON attachment is not valid JSON");
    }
  }
  if (header.mime.startsWith("text/") || header.mime === "application/json") {
    assertText(input.bytes);
  }
  return { kind: header.kind, mime: header.mime, maxBytes };
}

/** Validate the prefix of a streamed upload before any chunk is committed.
 * Holds at most one head buffer, then yields the original chunks unchanged. */
export async function* validateAttachmentStream(
  chunks: AsyncIterable<Buffer>,
  mime: string | undefined,
): AsyncGenerator<Buffer> {
  const head: Buffer[] = [];
  let headBytes = 0;
  let validated = false;
  for await (const chunk of chunks) {
    if (validated) {
      yield chunk;
      continue;
    }
    head.push(chunk);
    headBytes += chunk.byteLength;
    if (headBytes < 512) continue;
    validateAttachmentHeader({ mime, bytes: Buffer.concat(head, headBytes) });
    validated = true;
    for (const buffered of head) yield buffered;
    head.length = 0;
  }
  if (!validated) {
    validateAttachmentHeader({ mime, bytes: Buffer.concat(head, headBytes) });
    for (const buffered of head) yield buffered;
  }
}
