// Image attachments: pasted/dropped images become files under
// ~/.relay/attachments so every CLI engine can open them by path —
// the app never ships image bytes through the prompt itself.
import { createHash, randomUUID } from "node:crypto";
import {
  createReadStream,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { link, open, unlink } from "node:fs/promises";
import { join, extname } from "node:path";
import { DATA_DIR } from "./config.ts";

export const ATTACHMENTS_DIR = join(DATA_DIR, "attachments");

/** The spec's ceiling: a screenshot bigger than this is rejected before it
 * is ever buffered, matching the composer's existing size discipline. */
export const IMAGE_MAX_BYTES = 10 * 1024 * 1024;

/** One message or turn may carry at most this many attachments. Shared by the
 * composer, Slack input, and bot attach_file paths. */
export const MAX_ATTACHMENT_FILES = 10;

/** Shared documents are deliberately smaller than Cloudflare's transport
 * ceiling. This is a local inbox, not unbounded remote storage. */
export const FILE_MAX_BYTES = 25 * 1024 * 1024;

/** Audio and video get their own cap. A screen recording of a real demo is
 * routinely hundreds of megabytes, and 25 MB is a document policy, not a
 * media one. Configurable: RELAY_MEDIA_MAX_BYTES. */
export const MEDIA_MAX_BYTES = positiveEnvBytes("RELAY_MEDIA_MAX_BYTES") ?? 1024 * 1024 * 1024;

/** Days a committed audio/video attachment survives (RELAY_MEDIA_TTL_DAYS).
 * Derived thread artifacts are ordinary workspace files and are not touched. */
export const MEDIA_RETENTION_DAYS = nonNegativeEnvNumber("RELAY_MEDIA_TTL_DAYS") ?? 30;

/** Attachments are durable because prompts refer to their paths. Never
 * silently evict them: once this ceiling is reached, a new upload gets an
 * explicit 507 and the person can decide what to remove. The default leaves
 * room for one maximum-size video beside the document allowance, and the
 * media TTL is what keeps that from being a slow leak. */
export const ATTACHMENTS_MAX_BYTES = positiveEnvBytes("RELAY_ATTACHMENTS_MAX_BYTES")
  ?? Math.max(512 * 1024 * 1024, MEDIA_MAX_BYTES + 512 * 1024 * 1024);

/** Mimes that take the media cap. FILE_MIMES decides the stored extension;
 * this set only decides which limit applies. */
export const MEDIA_MIMES: ReadonlySet<string> = new Set([
  "video/mp4", "video/webm", "video/quicktime",
  "audio/opus", "audio/ogg", "audio/mpeg", "audio/mp4", "audio/x-m4a", "audio/aac",
  "audio/wav", "audio/x-wav", "audio/wave", "audio/flac", "audio/x-flac", "audio/webm",
]);

/** Media extensions, for retention: the extension a save wrote is the mime it
 * claimed, and nothing ever rewrites a committed attachment in place. */
export const MEDIA_EXTENSIONS: ReadonlySet<string> = new Set([
  ".mp4", ".webm", ".mov", ".m4v",
  ".opus", ".ogg", ".mp3", ".m4a", ".aac", ".wav", ".flac",
]);

function normalizedMimeValue(mime: string | undefined): string {
  return (mime ?? "").split(";")[0]!.trim().toLowerCase();
}

/** The per-file ceiling for one claimed type: media is large, everything else
 * keeps the document policy. */
export function maxBytesForMime(mime: string | undefined): number {
  return MEDIA_MIMES.has(normalizedMimeValue(mime)) ? MEDIA_MAX_BYTES : FILE_MAX_BYTES;
}

/** Whether a stored attachment name is audio or video, by the extension the
 * save path chose. Used only by retention. */
export function isMediaFileName(name: string): boolean {
  return MEDIA_EXTENSIONS.has(extname(name).toLowerCase());
}

function positiveEnvBytes(name: string): number | undefined {
  const raw = process.env[name]?.trim();
  if (!raw) return undefined;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function nonNegativeEnvNumber(name: string): number | undefined {
  const raw = process.env[name]?.trim();
  if (!raw) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** Interrupted streamed uploads use private partial files. A crash can leave
 * one behind, so future uploads remove only our stale partials — never a
 * committed attachment that a transcript may still reference. */
export const ATTACHMENT_PARTIAL_MAX_AGE_MS = 60 * 60 * 1000;

const PARTIAL_NAME = /^\.relay-upload-[0-9a-f-]+-[0-9a-f-]+\.partial$/i;
const UPLOAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const activePartials = new Set<string>();
const uploadLocks = new Map<string, Promise<void>>();
let reservedAttachmentBytes = 0;
const STREAM_RESERVATION_INCREMENT_BYTES = 1024 * 1024;

/** Cached total of on-disk bytes that count against the quota: committed
 * attachments plus any partial file this process did not itself write (a
 * crash leftover, until it is cleaned up). `null` means a fresh scan is needed
 * after cold start or a cleanup failure. Every normal commit
 * and delete after that updates it in place instead of rescanning, which is
 * what makes reservation growth O(1) rather than O(directory size).
 *
 * This is single-process, in-memory state: it does not see files another
 * process adds or removes in ATTACHMENTS_DIR. That is an accepted limit
 * (the app runs one server per data dir; uploadLocks already assumes the
 * same), not a design gap this fix covers. */
let committedAttachmentBytes: number | null = null;
// An async link can finish while another upload invalidates or refreshes the
// cache. Its bytes must not be added again if a scan may already include it.
let attachmentAccountingVersion = 0;

/** Force a fresh disk total and invalidate any in-flight commit's snapshot. */
function invalidateAttachmentAccounting(): void {
  committedAttachmentBytes = null;
  attachmentAccountingVersion += 1;
}

/** Mimes the endpoint accepts, mapped to the extension stored on disk.
 * Sniffing is not attempted — a lie here only changes the filename. */
export const IMAGE_MIMES: Readonly<Record<string, string>> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
};

/** Useful document, audio, and video formats accepted by the upload endpoint.
 * Generic archives, binaries, HTML, SVG, and executable/script mimes stay
 * out. Office/OpenDocument packages are allowed because they are documents,
 * despite using ZIP internally. The claimed mime determines the extension;
 * an attacker-controlled filename never does. */
export const FILE_MIMES: Readonly<Record<string, string>> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "video/quicktime": ".mov",
  "audio/opus": ".opus",
  "audio/ogg": ".ogg",
  "audio/mpeg": ".mp3",
  "audio/mp4": ".m4a",
  "audio/x-m4a": ".m4a",
  "audio/aac": ".aac",
  "audio/wav": ".wav",
  "audio/x-wav": ".wav",
  "audio/wave": ".wav",
  "audio/flac": ".flac",
  "audio/x-flac": ".flac",
  "audio/webm": ".webm",
  "text/plain": ".txt",
  "text/markdown": ".md",
  "text/csv": ".csv",
  "text/tab-separated-values": ".tsv",
  "application/json": ".json",
  "application/pdf": ".pdf",
  "application/rtf": ".rtf",
  "text/rtf": ".rtf",
  "application/msword": ".doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
  "application/vnd.ms-excel": ".xls",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
  "application/vnd.ms-powerpoint": ".ppt",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
  "application/vnd.oasis.opendocument.text": ".odt",
  "application/vnd.oasis.opendocument.spreadsheet": ".ods",
  "application/vnd.oasis.opendocument.presentation": ".odp",
};

export function imageExtensionForMime(mime: string | undefined): string | null {
  if (!mime) return null;
  return IMAGE_MIMES[mime.split(";")[0]!.trim().toLowerCase()] ?? null;
}

export function ensureAttachmentsDir(): void {
  mkdirSync(ATTACHMENTS_DIR, { recursive: true, mode: 0o700 });
}

export function validateAttachmentUploadId(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim().toLowerCase();
  if (!UPLOAD_ID.test(normalized)) {
    throw statusError(400, "uploadId must be a UUID");
  }
  return normalized;
}

/** The one full directory walk. Run from cold or invalidated accounting,
 * or from an explicit cleanup sweep — never
 * from the per-reservation hot path, which is what made PERF-03 quadratic. */
function scanAttachmentUsageAndCleanup(now = Date.now()): { bytes: number; removed: number } {
  ensureAttachmentsDir();
  let bytes = 0;
  let removed = 0;
  for (const entry of readdirSync(ATTACHMENTS_DIR, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(ATTACHMENTS_DIR, entry.name);
    // A live partial is represented by its in-memory reservation. A fresh
    // orphan from a crashed process still occupies disk and therefore counts
    // until this same scan is allowed to remove it.
    if (PARTIAL_NAME.test(entry.name) && activePartials.has(path)) continue;
    try {
      const stat = statSync(path);
      if (PARTIAL_NAME.test(entry.name) && now - stat.mtimeMs >= ATTACHMENT_PARTIAL_MAX_AGE_MS) {
        unlinkSync(path);
        removed += 1;
      } else {
        bytes += stat.size;
      }
    } catch {
      // A concurrent cleanup or manual removal made this entry consume zero.
    }
  }
  return { bytes, removed };
}

/** Return cached usage, initializing it from disk after cold start or
 * invalidation. Reservations must use this rather than trusting a cold cache. */
function committedBytes(): number {
  if (committedAttachmentBytes === null) {
    committedAttachmentBytes = scanAttachmentUsageAndCleanup().bytes;
    attachmentAccountingVersion += 1;
  }
  return committedAttachmentBytes;
}

/** A newly committed file (saveFile/saveImage success path only — never the
 * idempotent-retry branches, which reuse bytes already counted) adds to the
 * cache. If accounting changed during an async link, a scan may already have
 * counted that file. Let the next reservation rescan instead of adding twice. */
function addCommittedBytes(delta: number, version = attachmentAccountingVersion): void {
  if (version !== attachmentAccountingVersion || committedAttachmentBytes === null) {
    invalidateAttachmentAccounting();
    return;
  }
  committedAttachmentBytes += delta;
}

/** Remove only abandoned temporary uploads, and refresh the cached usage
 * total from the same fresh scan. Outside accounting recovery, this is the
 * only full directory walk after start-up; nothing on the upload path calls it
 * per byte or per chunk anymore, so callers that want stale partials
 * reclaimed promptly should invoke it on their own schedule. */
export function cleanupStaleAttachmentPartials(now = Date.now()): number {
  const { bytes, removed } = scanAttachmentUsageAndCleanup(now);
  committedAttachmentBytes = bytes;
  attachmentAccountingVersion += 1;
  return removed;
}

/** Delete a committed attachment (e.g. a generated image whose owning
 * message/turn was retired) and keep the quota cache in sync. Every caller
 * outside this module that removes a file saveImage/saveFile created must
 * route through here instead of a raw unlink, or the cache will overcount
 * forever and eventually reject uploads that should fit. */
export function deleteAttachment(path: string): void {
  try {
    // Only bother sizing it if the cache is already warm — if it isn't, the
    // eventual first scan just won't see this file, which is correct.
    const size = committedAttachmentBytes !== null ? statSync(path).size : 0;
    unlinkSync(path);
    if (committedAttachmentBytes !== null) {
      committedAttachmentBytes = Math.max(0, committedAttachmentBytes - size);
    }
  } catch {
    // Already gone, or never existed — nothing to reconcile.
  }
}

/** Remove committed audio/video past the retention window. Documents and
 * images are never eligible. The age comes from the file's own mtime: a
 * committed attachment is written once by an atomic link and never rewritten
 * in place, so mtime is its upload time — no database row is needed.
 *
 * Processing is safe against this: the window is measured in days while a
 * skill run lasts minutes, and on POSIX an unlink does not disturb a process
 * that already has the file open. */
export function sweepExpiredMedia(options: { now?: number; retentionDays?: number } = {}): { removed: number; bytes: number } {
  const days = options.retentionDays ?? MEDIA_RETENTION_DAYS;
  if (!(days > 0)) return { removed: 0, bytes: 0 };
  const now = options.now ?? Date.now();
  const cutoff = now - days * 24 * 60 * 60 * 1000;
  ensureAttachmentsDir();
  let removed = 0;
  let bytes = 0;
  for (const entry of readdirSync(ATTACHMENTS_DIR, { withFileTypes: true })) {
    if (!entry.isFile() || !isMediaFileName(entry.name) || PARTIAL_NAME.test(entry.name)) continue;
    const path = join(ATTACHMENTS_DIR, entry.name);
    // A file still being written by this process is accounted as a partial
    // reservation; committed files are never opened for writing again.
    if (activePartials.has(path)) continue;
    try {
      const stat = statSync(path);
      if (stat.mtimeMs > cutoff) continue;
      deleteAttachment(path);
      removed += 1;
      bytes += stat.size;
    } catch {
      // Vanished between listing and stat: already gone.
    }
  }
  return { removed, bytes };
}

/** Test-only: force the next quota check to rescan the directory instead of
 * trusting the cache. Needed because tests mutate ATTACHMENTS_DIR directly
 * (truncateSync, rmSync, writeFileSync) to simulate quota states, which the
 * cache can't observe. */
export function __resetAttachmentAccountingForTests(): void {
  invalidateAttachmentAccounting();
}

/** A retry owns the same UUID namespace as the interrupted attempt. Once it
 * holds that UUID's in-process lock, any inactive partial with the prefix is
 * from a crashed/failed process and can be replaced immediately instead of
 * consuming quota for an hour. */
function cleanupAttachmentPartialsForUpload(uploadId: string): void {
  ensureAttachmentsDir();
  const prefix = `.relay-upload-${uploadId}-`;
  for (const entry of readdirSync(ATTACHMENTS_DIR, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.startsWith(prefix) || !PARTIAL_NAME.test(entry.name)) continue;
    const path = join(ATTACHMENTS_DIR, entry.name);
    if (activePartials.has(path)) continue;
    try {
      // Only bother sizing it if the cache is already warm — if it isn't,
      // the eventual first scan runs after this unlink and simply never
      // sees the file, so there is nothing to reconcile.
      const size = committedAttachmentBytes !== null ? statSync(path).size : 0;
      unlinkSync(path);
      if (committedAttachmentBytes !== null) {
        committedAttachmentBytes = Math.max(0, committedAttachmentBytes - size);
      }
    } catch {
      // A concurrent cleanup already removed the abandoned attempt.
    }
  }
}

class AttachmentReservation {
  private held = 0;
  private released = false;

  reserve(bytes: number): void {
    if (this.released || bytes <= 0) return;
    this.reserveAtLeast(bytes, bytes);
  }

  private reserveAtLeast(required: number, preferred: number): void {
    const used = committedBytes();
    const available = ATTACHMENTS_MAX_BYTES - used - reservedAttachmentBytes;
    if (available < required) {
      throw statusError(
        507,
        `attachments storage is full (limit ${ATTACHMENTS_MAX_BYTES} bytes)`,
      );
    }
    // Unknown-length HTTP bodies reserve in bounded chunks. Taking whatever
    // remains below the preferred increment avoids falsely rejecting a small
    // final upload near the quota while still bounding directory scans.
    const granted = Math.min(preferred, available);
    reservedAttachmentBytes += granted;
    this.held += granted;
  }

  ensure(bytes: number, perFileMax = FILE_MAX_BYTES): void {
    if (bytes <= this.held) return;
    const required = bytes - this.held;
    const remainingPerFileCapacity = perFileMax - this.held;
    const preferred = Math.min(
      Math.max(required, STREAM_RESERVATION_INCREMENT_BYTES),
      remainingPerFileCapacity,
    );
    this.reserveAtLeast(required, preferred);
  }

  release(): void {
    if (this.released) return;
    this.released = true;
    reservedAttachmentBytes -= this.held;
    this.held = 0;
  }
}

async function withUploadLock<T>(uploadId: string | undefined, operation: () => Promise<T>): Promise<T> {
  if (!uploadId) return operation();
  const previous = uploadLocks.get(uploadId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  uploadLocks.set(uploadId, current);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (uploadLocks.get(uploadId) === current) uploadLocks.delete(uploadId);
  }
}

/** Every committed attachment name is `${uuid}${extension}` for one of these
 * fixed extensions — saveFile/saveImage never write any other suffix — so
 * whether a given upload ID is already committed, and under which content
 * type, can be answered with a handful of direct stats instead of a scan
 * over every file in the directory. */
const KNOWN_ATTACHMENT_EXTENSIONS = Array.from(
  new Set([...Object.values(IMAGE_MIMES), ...Object.values(FILE_MIMES)]),
);

/** Missing or unreadable candidates count as absent here; the atomic link
 * still detects a collision if a file exists when an upload commits. */
function statSizeIfFile(path: string): number | null {
  try {
    const stat = statSync(path);
    return stat.isFile() ? stat.size : null;
  } catch {
    return null;
  }
}

/** Find an idempotent retry without listing the directory, rejecting an ID
 * already committed under a different accepted content type. */
function committedPathForUpload(uploadId: string, extension: string): string | null {
  ensureAttachmentsDir();
  const exactPath = join(ATTACHMENTS_DIR, `${uploadId}${extension}`);
  if (statSizeIfFile(exactPath) !== null) return exactPath;
  for (const other of KNOWN_ATTACHMENT_EXTENSIONS) {
    if (other === extension) continue;
    if (statSizeIfFile(join(ATTACHMENTS_DIR, `${uploadId}${other}`)) !== null) {
      throw statusError(409, "uploadId was already used for another content type");
    }
  }
  return null;
}

async function digestFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

export interface SavedAttachment {
  path: string;
  mime: string;
  bytes: number;
}

export interface SavedFile extends SavedAttachment {
  /** Safe display name derived from the shared filename. The on-disk name is
   * always the UUID at the end of `path`. */
  name: string;
}

function statusError(status: number, message: string): Error & { status: number } {
  return Object.assign(new Error(message), { status });
}

function normalizedMime(mime: string | undefined): string | null {
  const value = mime?.split(";")[0]?.trim().toLowerCase();
  return value || null;
}

export function extensionForFileMime(mime: string | undefined): string | null {
  const value = normalizedMime(mime);
  return value ? FILE_MIMES[value] ?? null : null;
}

/** Strip platform-reserved characters and replace any sender-provided
 * extension with the canonical one for the accepted mime. Separators and
 * encoded separators are rejected rather than massaged so traversal attempts
 * remain visible as bad requests. */
export function sanitizeSharedFileName(name: string, mime: string): string {
  const extension = extensionForFileMime(mime);
  if (!extension) throw statusError(400, "content-type must be a supported document, audio, or video type");

  const normalized = name.normalize("NFKC").trim();
  if (!normalized) throw statusError(400, "name is required");
  if (normalized.length > 512) throw statusError(400, "name is too long");
  if (/[\\/]/.test(normalized) || /%(?:00|2f|5c)/i.test(normalized)) {
    throw statusError(400, "name must be a filename, not a path");
  }

  const dot = normalized.lastIndexOf(".");
  const withoutExtension = dot > 0 ? normalized.slice(0, dot) : normalized;
  const safeCharacters = Array.from(withoutExtension, (character) => {
    const code = character.charCodeAt(0);
    return code <= 31 || code === 127 || "<>:\"|?*".includes(character) ? "_" : character;
  }).join("");
  const stem = safeCharacters
    .replace(/^\.+/, "")
    .replace(/[.\s]+$/, "")
    .replace(/\s+/g, " ")
    .trim();
  const boundedStem = Array.from(stem).slice(0, 180).join("");
  if (!boundedStem) throw statusError(400, "name must contain visible characters");
  return `${boundedStem}${extension}`;
}

/** Stream one shared document to a generated file without ever collecting
 * the request in memory. A failed, empty, or oversized upload leaves no
 * partial file behind. */
export async function saveFile(
  chunks: AsyncIterable<Uint8Array>,
  originalName: string,
  mime: string,
  options: { uploadId?: string; expectedBytes?: number } = {},
): Promise<SavedFile> {
  const normalized = normalizedMime(mime);
  if (!normalized || !extensionForFileMime(normalized)) {
    throw statusError(400, "content-type must be a supported document, audio, or video type");
  }
  const maxBytes = maxBytesForMime(normalized);
  const name = sanitizeSharedFileName(originalName, normalized);
  const extension = extensionForFileMime(normalized)!;
  const uploadId = validateAttachmentUploadId(options.uploadId);
  const expectedBytes = options.expectedBytes;
  if (expectedBytes !== undefined && (!Number.isSafeInteger(expectedBytes) || expectedBytes < 0)) {
    throw statusError(400, "content-length must be a non-negative integer");
  }
  if (expectedBytes !== undefined && expectedBytes > maxBytes) {
    throw statusError(413, `file exceeds ${maxBytes} bytes`);
  }

  return withUploadLock(uploadId, async () => {
    ensureAttachmentsDir();
    if (uploadId) cleanupAttachmentPartialsForUpload(uploadId);
    const existing = uploadId ? committedPathForUpload(uploadId, extension) : null;
    if (existing) {
      const incomingHash = createHash("sha256");
      let bytes = 0;
      for await (const value of chunks) {
        const chunk = Buffer.isBuffer(value)
          ? value
          : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        if (chunk.byteLength === 0) continue;
        if (bytes + chunk.byteLength > maxBytes) {
          throw statusError(413, `file exceeds ${maxBytes} bytes`);
        }
        incomingHash.update(chunk);
        bytes += chunk.byteLength;
      }
      if (bytes === 0) throw statusError(400, "empty file");
      if (statSync(existing).size !== bytes || await digestFile(existing) !== incomingHash.digest("hex")) {
        throw statusError(409, "uploadId was already used for different file bytes");
      }
      return { path: existing, name, mime: normalized, bytes };
    }

    const id = uploadId ?? randomUUID();
    const path = join(ATTACHMENTS_DIR, `${id}${extension}`);
    const partialPath = join(ATTACHMENTS_DIR, `.relay-upload-${id}-${randomUUID()}.partial`);
    const reservation = new AttachmentReservation();
    if (expectedBytes) reservation.reserve(expectedBytes);
    activePartials.add(partialPath);
    let file: Awaited<ReturnType<typeof open>> | undefined;
    let bytes = 0;
    let closed = false;
    let partialCleanupFailed = false;

    try {
      file = await open(partialPath, "wx", 0o600);
      for await (const value of chunks) {
        const chunk = Buffer.isBuffer(value)
          ? value
          : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        if (chunk.byteLength === 0) continue;
        if (bytes + chunk.byteLength > maxBytes) {
          throw statusError(413, `file exceeds ${maxBytes} bytes`);
        }
        reservation.ensure(bytes + chunk.byteLength, maxBytes);
        let offset = 0;
        while (offset < chunk.byteLength) {
          const result = await file.write(chunk, offset, chunk.byteLength - offset, null);
          if (result.bytesWritten === 0) throw new Error("file write made no progress");
          offset += result.bytesWritten;
        }
        bytes += chunk.byteLength;
      }
      if (bytes === 0) throw statusError(400, "empty file");
      await file.close();
      closed = true;
      try {
        const accountingVersion = attachmentAccountingVersion;
        await link(partialPath, path);
        addCommittedBytes(bytes, accountingVersion);
        await unlink(partialPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if (statSync(path).size !== bytes || await digestFile(path) !== await digestFile(partialPath)) {
          throw statusError(409, "uploadId was already used for different file bytes");
        }
        await unlink(partialPath);
      }
      return { path, name, mime: normalized, bytes };
    } catch (error) {
      if (file && !closed) await file.close().catch(() => undefined);
      await unlink(partialPath).catch(() => { partialCleanupFailed = true; });
      throw error;
    } finally {
      activePartials.delete(partialPath);
      // A leftover partial was excluded from the cache while active. Rescan
      // after releasing it so a retry cannot subtract bytes never counted.
      if (partialCleanupFailed) invalidateAttachmentAccounting();
      reservation.release();
    }
  });
}

/** Persist one image and return its path. The UUID filename means the name
 * is never attacker-controlled and never collides; the extension preserves
 * the format the sender claimed. */
export function saveImage(bytes: Buffer, mime: string, requestedUploadId?: string): SavedAttachment {
  const ext = imageExtensionForMime(mime);
  if (!ext) throw Object.assign(new Error("unsupported image type"), { status: 400 });
  if (bytes.byteLength === 0) throw Object.assign(new Error("empty image"), { status: 400 });
  if (bytes.byteLength > IMAGE_MAX_BYTES) {
    throw Object.assign(new Error(`image exceeds ${IMAGE_MAX_BYTES} bytes`), { status: 413 });
  }
  const uploadId = validateAttachmentUploadId(requestedUploadId);
  ensureAttachmentsDir();
  const existing = uploadId ? committedPathForUpload(uploadId, ext) : null;
  if (existing) {
    const saved = readFileSync(existing);
    if (!saved.equals(bytes)) {
      throw statusError(409, "uploadId was already used for different image bytes");
    }
    return { path: existing, mime: mime.split(";")[0]!.trim().toLowerCase(), bytes: bytes.byteLength };
  }

  const reservation = new AttachmentReservation();
  reservation.reserve(bytes.byteLength);
  const id = uploadId ?? randomUUID();
  const name = `${id}${ext}`;
  const path = join(ATTACHMENTS_DIR, name);
  const partialPath = join(ATTACHMENTS_DIR, `.relay-upload-${id}-${randomUUID()}.partial`);
  activePartials.add(partialPath);
  let partialCleanupFailed = false;
  try {
    writeFileSync(partialPath, bytes, { mode: 0o600, flag: "wx" });
    try {
      linkSync(partialPath, path);
      addCommittedBytes(bytes.byteLength);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const saved = readFileSync(path);
      if (!saved.equals(bytes)) {
        throw statusError(409, "uploadId was already used for different image bytes");
      }
    }
    unlinkSync(partialPath);
    return { path, mime: mime.split(";")[0]!.trim().toLowerCase(), bytes: bytes.byteLength };
  } catch (error) {
    try {
      unlinkSync(partialPath);
    } catch {
      partialCleanupFailed = true;
    }
    throw error;
  } finally {
    activePartials.delete(partialPath);
    if (partialCleanupFailed) invalidateAttachmentAccounting();
    reservation.release();
  }
}

/** Persist one synthesized audio note. Providers return audio/mpeg buffers;
 * the same atomic-write and quota discipline as saveImage applies, with a
 * fixed .mp3 extension because the accepted mime determines it exactly. */
export function saveAudio(bytes: Buffer, mime: string): SavedAttachment {
  const normalized = mime.split(";")[0]!.trim().toLowerCase();
  if (normalized !== "audio/mpeg") {
    throw Object.assign(new Error("unsupported audio type"), { status: 400 });
  }
  if (bytes.byteLength === 0) throw Object.assign(new Error("empty audio"), { status: 400 });
  if (bytes.byteLength > FILE_MAX_BYTES) {
    throw Object.assign(new Error(`audio exceeds ${FILE_MAX_BYTES} bytes`), { status: 413 });
  }
  ensureAttachmentsDir();
  const reservation = new AttachmentReservation();
  reservation.reserve(bytes.byteLength);
  const id = randomUUID();
  const name = `${id}.mp3`;
  const path = join(ATTACHMENTS_DIR, name);
  const partialPath = join(ATTACHMENTS_DIR, `.relay-upload-${id}-${randomUUID()}.partial`);
  activePartials.add(partialPath);
  let partialCleanupFailed = false;
  try {
    writeFileSync(partialPath, bytes, { mode: 0o600, flag: "wx" });
    try {
      linkSync(partialPath, path);
      addCommittedBytes(bytes.byteLength);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const saved = readFileSync(path);
      if (!saved.equals(bytes)) {
        throw Object.assign(new Error("audio destination already exists with different bytes"), { status: 409 });
      }
    }
    unlinkSync(partialPath);
    return { path, mime: normalized, bytes: bytes.byteLength };
  } catch (error) {
    try {
      unlinkSync(partialPath);
    } catch {
      partialCleanupFailed = true;
    }
    throw error;
  } finally {
    activePartials.delete(partialPath);
    if (partialCleanupFailed) invalidateAttachmentAccounting();
    reservation.release();
  }
}

/** HTTP uploads take the same per-ID lock as streamed files. saveImage stays
 * synchronous for generated avatars, while this wrapper prevents an image
 * and a document using the same caller-supplied UUID from committing with
 * different extensions at the same time. */
export async function saveImageUpload(
  bytes: Buffer,
  mime: string,
  requestedUploadId?: string,
): Promise<SavedAttachment> {
  const uploadId = validateAttachmentUploadId(requestedUploadId);
  return withUploadLock(uploadId, async () => {
    if (uploadId) cleanupAttachmentPartialsForUpload(uploadId);
    return saveImage(bytes, mime, uploadId);
  });
}

/** Existence check with the same name discipline as readAttachment, without
 * reading up to 10MB of pixels just to learn the file is there. */
export function attachmentExists(name: string): boolean {
  if (!/^[A-Za-z0-9-]+\.(png|jpg|gif|webp)$/.test(name)) return false;
  try {
    return statSync(join(ATTACHMENTS_DIR, name)).isFile();
  } catch {
    return false;
  }
}

/** Read an attachment back for serving. Only names that are exactly a bare
 * filename (no separators, no dotfiles) inside ATTACHMENTS_DIR resolve —
 * the route must never become a general file server for the data dir. */
export function readAttachment(name: string): { bytes: Buffer; mime: string } | null {
  if (!/^[A-Za-z0-9-]+\.(png|jpg|jpeg|gif|webp|mp3)$/.test(name)) return null;
  const path = join(ATTACHMENTS_DIR, name);
  if (extname(path) === ".jpeg") return null; // saved as .jpg; .jpeg is not a name we write
  try {
    return { bytes: readFileSync(path), mime: mimeForExt(extname(path)) };
  } catch {
    return null;
  }
}

function mimeForExt(ext: string): string {
  switch (ext) {
    case ".png":
      return "image/png";
    case ".jpg":
      return "image/jpeg";
    case ".gif":
      return "image/gif";
    case ".webp":
      return "image/webp";
    case ".mp3":
      return "audio/mpeg";
    default:
      return "application/octet-stream";
  }
}

/** Verdict on a `Range` header for audio serving (#1745). `none` means
 * "answer as if the header was absent" — the pre-Range full 200 that
 * images and documents keep forever — and covers absent, malformed,
 * non-bytes, and multi-range headers alike. `unsatisfiable` is the one
 * malformed-but-meaningful case (a start at or past EOF) that must answer
 * 416 rather than silently degrade, so players learn the truth about the
 * file they are seeking inside. */
export type AudioRange =
  | { kind: "none" }
  | { kind: "unsatisfiable" }
  | { kind: "range"; start: number; end: number };

/** Parse a single `bytes=` range against a stored audio file. Only the
 * canonical shapes a player sends are honored: `a-b`, `a-`, and `-n`
 * (the last-n-bytes suffix). Anything else — commas, letters, reversed
 * bounds, internal spaces — reads as "not understood" and the caller sends
 * the whole file, which is always a correct answer to a GET. */
export function parseAudioRange(header: string | undefined, size: number): AudioRange {
  const raw = header?.trim();
  if (!raw) return { kind: "none" };
  const m = raw.match(/^bytes=(\d*)-(\d*)$/);
  if (!m) return { kind: "none" };
  const [, rawStart, rawEnd] = m;
  if (rawStart === "") {
    // `bytes=-` carries no bounds at all: malformed input, not a suffix
    // range, so the caller answers with the whole file. A real zero-length
    // suffix (`bytes=-0`) stays unsatisfiable below, per RFC 9110.
    if (rawEnd === "") return { kind: "none" };
    // suffix range: the final n bytes; zero is unsatisfiable by definition
    const suffix = Number(rawEnd);
    if (!suffix) return { kind: "unsatisfiable" };
    if (size === 0) return { kind: "unsatisfiable" };
    return { kind: "range", start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(rawStart);
  if (start >= size) return { kind: "unsatisfiable" };
  if (rawEnd === "") return { kind: "range", start, end: size - 1 };
  const end = Number(rawEnd);
  if (end < start) return { kind: "none" };
  return { kind: "range", start, end: Math.min(end, size - 1) };
}
