// Drive is a first-party Google connector, but this route is deliberately much
// narrower than the OAuth token: read, extract, download, upload and create a
// folder. There is no generic method pass-through and no delete/move/share
// handler. The BFF is the only process that ever holds a Drive credential.
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { z } from "zod";

import type { RelayActor } from "./actor-assertion.ts";
import { extractDocumentText } from "./document-text.ts";
import { GOOGLE_API_SCOPE_CATALOG, GoogleApiGateway, type GoogleApiClientFor } from "./google-api.ts";
import type { GoogleConnectionMetadata } from "./google-connections.ts";
import { verifyInternalHeaders, verifyInternalRequest, jsonResponse } from "./internal-request.ts";
import {
  DriveUploadConflictError,
  DriveUploadStore,
  driveUploadParamsHash,
  validDriveUploadKey,
} from "./drive-uploads.ts";

const DRIVE_SERVICE = "google-drive" as const;
const DRIVE_SCOPE = GOOGLE_API_SCOPE_CATALOG[DRIVE_SERVICE].full;
const DRIVE_UPLOAD_API = "https://www.googleapis.com/upload/drive/v3/files";
const MAX_PAGE_SIZE = 1_000;
const DEFAULT_PAGE_SIZE = 50;
const DEFAULT_MAX_FILE_BYTES = 1_073_741_824;
const DEFAULT_DOC_MAX_CHARS = 200_000;
const MAX_DOC_SOURCE_BYTES = 25 * 1024 * 1024;
const NATIVE_DOC = "application/vnd.google-apps.document";
const NATIVE_SHEET = "application/vnd.google-apps.spreadsheet";
const NATIVE_SLIDES = "application/vnd.google-apps.presentation";
const UPLOAD_MARKER_KEY = "relayUploadKey";
/** One in-flight stream per key. The BFF is a single instance; the durable
 * store covers crashes, this set covers two concurrent callers in one process. */
const activeUploads = new Set<string>();

export const INTERNAL_DRIVE_PATHS = {
  status: "/api/internal/drive/status",
  search: "/api/internal/drive/search",
  listFolder: "/api/internal/drive/list-folder",
  listDrives: "/api/internal/drive/list-drives",
  fileInfo: "/api/internal/drive/file-info",
  readDocument: "/api/internal/drive/read-document",
  download: "/api/internal/drive/download",
  uploadPrepare: "/api/internal/drive/upload/prepare",
  upload: "/api/internal/drive/upload",
  createFolder: "/api/internal/drive/create-folder",
} as const;

const INTERNAL_DRIVE_PATH_SET = new Set<string>(Object.values(INTERNAL_DRIVE_PATHS));

export interface InternalDriveOptions {
  googleApi: GoogleApiGateway;
  listAccounts: (userId: string) => Promise<GoogleConnectionMetadata[]>;
  capability: string;
  actorSecret: string | undefined;
  uploads: DriveUploadStore;
  now?: () => number;
  fetcher?: typeof fetch;
  maxFileBytes?: number;
  docMaxChars?: number;
  defaultUploadFolderId?: string;
  /** False when the OAuth client, redirect or token key is missing. */
  configured?: boolean;
}

export class DriveRequestError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "DriveRequestError";
    this.status = status;
  }
}

export function isInternalDrivePath(pathname: string): boolean {
  return INTERNAL_DRIVE_PATH_SET.has(pathname);
}

function json(res: ServerResponse, status: number, body: unknown): void {
  jsonResponse(res, status, body);
}

function fail(res: ServerResponse, error: unknown): void {
  if (res.headersSent) {
    if (!res.destroyed) res.destroy();
    return;
  }
  if (error instanceof DriveRequestError) {
    json(res, error.status, { error: error.message });
    return;
  }
  if (error instanceof DriveUploadConflictError) {
    json(res, 409, { error: error.message });
    return;
  }
  console.error("[drive] request failed", error);
  json(res, 502, { error: "Google Drive request failed" });
}

function bounded(value: unknown, max: number): string {
  return typeof value === "string" ? value.slice(0, max) : "";
}

/** Drive query literals need their single quotes escaped. */
function driveLiteral(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

/** Fail the transfer at the boundary rather than trusting a declared length. */
function limitBytes(maxBytes: number): Transform {
  let seen = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      seen += chunk.length;
      if (seen > maxBytes) {
        callback(new Error("Drive transfer exceeded its size limit"));
        return;
      }
      callback(null, chunk);
    },
  });
}

function driveId(value: unknown): string {
  const id = bounded(value, 512).trim();
  return id;
}

function sizeOf(value: unknown): number | undefined {
  const raw = typeof value === "string" ? Number(value) : typeof value === "number" ? value : undefined;
  return raw !== undefined && Number.isFinite(raw) && raw >= 0 ? raw : undefined;
}

function headerValue(headers: unknown, name: string): string | undefined {
  if (!headers) return undefined;
  if (typeof (headers as { get?: unknown }).get === "function") {
    const value = (headers as { get(key: string): unknown }).get(name);
    return typeof value === "string" ? value : undefined;
  }
  if (typeof headers === "object") {
    const value = (headers as Record<string, unknown>)[name];
    return typeof value === "string" ? value : undefined;
  }
  return undefined;
}

function boolOf(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

interface DriveFile {
  id?: string | null;
  name?: string | null;
  mimeType?: string | null;
  size?: string | number | null;
  modifiedTime?: string | null;
  parents?: string[] | null;
  webViewLink?: string | null;
  owners?: Array<{ emailAddress?: string | null; displayName?: string | null }> | null;
  capabilities?: { canEdit?: boolean | null; canModifyContent?: boolean | null } | null;
  trashed?: boolean | null;
  md5Checksum?: string | null;
}

function safeFile(file: DriveFile): Record<string, unknown> {
  return {
    id: bounded(file.id, 512),
    name: bounded(file.name, 1_024),
    mimeType: bounded(file.mimeType, 256),
    ...(sizeOf(file.size) !== undefined ? { size: sizeOf(file.size) } : {}),
    ...(typeof file.modifiedTime === "string" ? { modifiedTime: file.modifiedTime.slice(0, 64) } : {}),
    ...(Array.isArray(file.parents) ? { parents: file.parents.filter((id): id is string => typeof id === "string").slice(0, 32) } : {}),
    ...(typeof file.webViewLink === "string" ? { webViewLink: file.webViewLink.slice(0, 2_048) } : {}),
    ...(Array.isArray(file.owners)
      ? {
          owners: file.owners.slice(0, 10).map((owner) => ({
            ...(typeof owner.emailAddress === "string" ? { email: owner.emailAddress.slice(0, 320) } : {}),
            ...(typeof owner.displayName === "string" ? { name: owner.displayName.slice(0, 256) } : {}),
          })),
        }
      : {}),
    ...(file.capabilities && typeof file.capabilities === "object"
      ? {
          capabilities: {
            ...(boolOf(file.capabilities.canEdit) !== undefined ? { canEdit: file.capabilities.canEdit } : {}),
            ...(boolOf(file.capabilities.canModifyContent) !== undefined
              ? { canModifyContent: file.capabilities.canModifyContent }
              : {}),
          },
        }
      : {}),
    ...(boolOf(file.trashed) !== undefined ? { trashed: file.trashed } : {}),
    ...(typeof file.md5Checksum === "string" ? { md5Checksum: file.md5Checksum.slice(0, 64) } : {}),
  };
}

const FILE_FIELDS = "id,name,mimeType,size,modifiedTime,parents,webViewLink,owners(emailAddress,displayName),capabilities(canEdit,canModifyContent),trashed,md5Checksum";
const LIST_FIELDS = `nextPageToken,incompleteSearch,files(${FILE_FIELDS})`;
const DRIVE_FIELDS = "nextPageToken,drives(id,name,kind)";

function driveParams(scope: "my-drive" | "shared-drive" | "all", id?: string): Record<string, unknown> {
  if (scope === "shared-drive") {
    if (!id) throw new DriveRequestError(400, "a shared-drive search needs a driveId; use drive_list_drives to find one");
    return { corpora: "drive", driveId: id, includeItemsFromAllDrives: true, supportsAllDrives: true };
  }
  if (scope === "all") return { corpora: "allDrives", includeItemsFromAllDrives: true, supportsAllDrives: true };
  return { corpora: "user", supportsAllDrives: true };
}

async function resolveAccount(options: InternalDriveOptions, actor: RelayActor): Promise<GoogleConnectionMetadata> {
  const accounts = (await options.listAccounts(actor.userId)).filter((account) => account.service === DRIVE_SERVICE);
  if (accounts.length === 0) throw new DriveRequestError(409, "Google Drive is not connected for this user");
  if (accounts.length > 1) throw new DriveRequestError(409, "several Google Drive accounts are connected for this user");
  return accounts[0]!;
}

function requireMercury(actor: RelayActor): void {
  if (actor.agent !== "mercury") throw new DriveRequestError(403, "Google Drive access is limited to Mercury");
}

function withDrive<Result>(
  options: InternalDriveOptions,
  actor: RelayActor,
  account: GoogleConnectionMetadata,
  operation: (client: GoogleApiClientFor<"google-drive">) => Promise<Result> | Result,
  opts: { retry?: boolean } = {},
): Promise<Result> {
  const run = () => options.googleApi.withClient(actor.userId, DRIVE_SERVICE, account.id, [DRIVE_SCOPE], operation);
  return opts.retry === false ? run() : retryDrive(run);
}

function retryAfterHeader(error: unknown): string | undefined {
  const headers = (error as { response?: { headers?: unknown } })?.response?.headers;
  if (!headers) return undefined;
  if (typeof (headers as { get?: unknown }).get === "function") {
    const value = (headers as { get(name: string): unknown }).get("retry-after");
    return typeof value === "string" ? value : undefined;
  }
  if (typeof headers === "object") {
    const value = (headers as Record<string, unknown>)["retry-after"];
    return typeof value === "string" ? value : undefined;
  }
  return undefined;
}

function retryable(error: unknown): { delayMs: number } | null {
  const candidate = error as {
    code?: number | string;
    response?: { status?: number };
  };
  const status = candidate.response?.status ?? (typeof candidate.code === "number" ? candidate.code : undefined);
  if (status !== 429 && !(typeof status === "number" && status >= 500 && status <= 599)) return null;
  const retryAfter = retryAfterHeader(error);
  const seconds = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) : undefined;
  return { delayMs: seconds !== undefined ? Math.min(seconds * 1_000, 8_000) : 500 };
}

/** Bounded retry for transient Google throttling. Authorization and invalid
 * requests are never retried, and a successful write is never repeated. */
async function retryDrive<Result>(run: () => Promise<Result>): Promise<Result> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      lastError = error;
      const retry = retryable(error);
      if (!retry || attempt === 2) break;
      await new Promise((resolve) => setTimeout(resolve, retry.delayMs + Math.floor(Math.random() * 250)));
    }
  }
  throw lastError;
}

/** The resumable-session initiation is a small JSON request, so it can be
 * replayed safely on a transient throttle. */
async function fetchInitiation(
  fetcher: typeof fetch,
  input: string,
  init: RequestInit,
): Promise<Response> {
  let last: Response | undefined;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const response = await fetcher(input, init);
    if (response.status !== 429 && response.status < 500) return response;
    last = response;
    const retryAfter = response.headers.get("retry-after");
    const seconds = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) : undefined;
    const delay = seconds !== undefined ? Math.min(seconds * 1_000, 8_000) : 500;
    await new Promise((resolve) => setTimeout(resolve, delay + Math.floor(Math.random() * 250)));
  }
  return last!;
}

function isNotFound(error: unknown): boolean {
  return (error as { response?: { status?: number }; code?: number })?.response?.status === 404
    || (error as { code?: number })?.code === 404;
}

async function assertFolder(
  options: InternalDriveOptions,
  actor: RelayActor,
  account: GoogleConnectionMetadata,
  folderId: string,
): Promise<void> {
  let folder: DriveFile;
  try {
    folder = await withDrive(options, actor, account, async (client) => {
      const response = await client.files.get({ fileId: folderId, fields: "id,mimeType,trashed", supportsAllDrives: true });
      return response.data as DriveFile;
    });
  } catch (error) {
    if (isNotFound(error)) throw new DriveRequestError(400, "the destination folder was not found or is not accessible");
    throw error;
  }
  if (!folder || folder.mimeType !== "application/vnd.google-apps.folder" || folder.trashed === true) {
    throw new DriveRequestError(400, "the destination folder is not an accessible, untrashed folder");
  }
}

async function assertReplaceable(
  options: InternalDriveOptions,
  actor: RelayActor,
  account: GoogleConnectionMetadata,
  fileId: string,
): Promise<DriveFile> {
  let file: DriveFile;
  try {
    file = await withDrive(options, actor, account, async (client) => {
      const response = await client.files.get({
        fileId,
        fields: "id,name,mimeType,trashed,capabilities(canEdit,canModifyContent)",
        supportsAllDrives: true,
      });
      return response.data as DriveFile;
    });
  } catch (error) {
    if (isNotFound(error)) throw new DriveRequestError(400, "the file to replace was not found or is not accessible");
    throw error;
  }
  if (!file || file.trashed === true) throw new DriveRequestError(400, "the file to replace is missing or in the trash");
  if (file.mimeType === "application/vnd.google-apps.folder") throw new DriveRequestError(400, "a folder cannot be replaced with a file");
  if (typeof file.mimeType === "string" && file.mimeType.startsWith("application/vnd.google-apps.")) {
    throw new DriveRequestError(400, "a Google-native file cannot be replaced with uploaded bytes");
  }
  if (file.capabilities?.canEdit !== true) throw new DriveRequestError(403, "this file is not editable by the connected account");
  return file;
}

function uploadMarkerValue(userId: string, key: string): string {
  return `relay:${userId}:${key}`;
}

async function findUploadedFile(
  options: InternalDriveOptions,
  actor: RelayActor,
  account: GoogleConnectionMetadata,
  key: string,
): Promise<DriveFile | undefined> {
  const marker = uploadMarkerValue(actor.userId, key);
  const found = await withDrive(options, actor, account, async (client) => {
    const response = await client.files.list({
      q: `appProperties has { key='${UPLOAD_MARKER_KEY}' and value='${driveLiteral(marker)}' } and trashed = false`,
      fields: LIST_FIELDS,
      pageSize: 2,
      corpora: "allDrives",
      includeItemsFromAllDrives: true,
      supportsAllDrives: true,
    });
    return response.data as { files?: DriveFile[] };
  });
  return found.files?.[0];
}

function resultFromFile(file: DriveFile): { fileId: string; webViewLink?: string; mimeType?: string; size?: number; md5Checksum?: string } {
  if (!file.id) throw new DriveRequestError(502, "Google Drive did not return a file id");
  return {
    fileId: file.id,
    ...(typeof file.webViewLink === "string" ? { webViewLink: file.webViewLink.slice(0, 2_048) } : {}),
    ...(typeof file.mimeType === "string" ? { mimeType: file.mimeType.slice(0, 256) } : {}),
    ...(sizeOf(file.size) !== undefined ? { size: sizeOf(file.size) } : {}),
    ...(typeof file.md5Checksum === "string" ? { md5Checksum: file.md5Checksum.slice(0, 64) } : {}),
  };
}

const searchSchema = z.object({
  query: z.string().max(512).optional(),
  folderId: z.string().max(512).optional(),
  driveId: z.string().max(512).optional(),
  mimeType: z.string().max(256).optional(),
  modifiedAfter: z.string().max(64).optional(),
  modifiedBefore: z.string().max(64).optional(),
  owner: z.string().max(320).optional(),
  starred: z.boolean().optional(),
  sharedWithMe: z.boolean().optional(),
  trashed: z.boolean().optional(),
  maxResults: z.number().int().min(1).max(MAX_PAGE_SIZE).optional(),
  pageToken: z.string().max(2_048).optional(),
  scope: z.enum(["my-drive", "shared-drive", "all"]).optional(),
}).strict();

const folderSchema = z.object({
  folderId: z.string().max(512).optional(),
  driveId: z.string().max(512).optional(),
  maxResults: z.number().int().min(1).max(MAX_PAGE_SIZE).optional(),
  pageToken: z.string().max(2_048).optional(),
}).strict();

const drivesSchema = z.object({
  maxResults: z.number().int().min(1).max(100).optional(),
  pageToken: z.string().max(2_048).optional(),
}).strict();

const fileInfoSchema = z.object({ fileId: z.string().min(1).max(512) }).strict();
const readDocumentSchema = z.object({
  fileId: z.string().min(1).max(512),
  maxChars: z.number().int().min(1).max(1_000_000).optional(),
}).strict();
const downloadSchema = z.object({
  fileId: z.string().min(1).max(512),
  exportMimeType: z.string().max(256).optional(),
}).strict();
const prepareSchema = z.object({
  key: z.string().min(16).max(128),
  name: z.string().min(1).max(1_024),
  folderId: z.string().max(512).optional(),
  mimeType: z.string().min(1).max(256),
  size: z.number().int().min(0).max(DEFAULT_MAX_FILE_BYTES * 16),
  mode: z.enum(["create", "replace"]).optional(),
  fileId: z.string().max(512).optional(),
}).strict();
const createFolderSchema = z.object({
  name: z.string().min(1).max(1_024),
  parentId: z.string().max(512).optional(),
}).strict();

function uploadParams(body: z.infer<typeof prepareSchema>) {
  const mode = body.mode ?? "create";
  if (mode === "replace" && !body.fileId) throw new DriveRequestError(400, "replace needs fileId");
  if (mode === "replace" && body.folderId) throw new DriveRequestError(400, "replace keeps the file in place; omit folderId");
  return {
    name: body.name,
    folderId: body.folderId,
    mimeType: body.mimeType,
    size: body.size,
    mode,
    ...(body.fileId ? { fileId: body.fileId } : {}),
  } as const;
}

async function search(
  options: InternalDriveOptions,
  actor: RelayActor,
  account: GoogleConnectionMetadata,
  body: z.infer<typeof searchSchema>,
): Promise<Record<string, unknown>> {
  const scope = body.scope ?? (body.driveId ? "shared-drive" : "my-drive");
  const clauses = [`trashed = ${body.trashed === true ? "true" : "false"}`];
  if (body.query) {
    const value = driveLiteral(body.query);
    clauses.push(`(name contains '${value}' or fullText contains '${value}')`);
  }
  if (body.folderId) clauses.push(`'${driveLiteral(driveId(body.folderId))}' in parents`);
  if (body.mimeType) clauses.push(`mimeType = '${driveLiteral(body.mimeType)}'`);
  if (body.modifiedAfter) clauses.push(`modifiedTime > '${driveLiteral(body.modifiedAfter)}'`);
  if (body.modifiedBefore) clauses.push(`modifiedTime < '${driveLiteral(body.modifiedBefore)}'`);
  if (body.owner) clauses.push(`'${driveLiteral(body.owner)}' in owners`);
  if (body.starred === true) clauses.push("starred = true");
  if (body.sharedWithMe === true) clauses.push("sharedWithMe = true");

  const response = await withDrive(options, actor, account, async (client) => {
    const result = await client.files.list({
      q: clauses.join(" and "),
      fields: LIST_FIELDS,
      pageSize: body.maxResults ?? DEFAULT_PAGE_SIZE,
      ...(body.pageToken ? { pageToken: body.pageToken } : {}),
      orderBy: "modifiedTime desc",
      ...driveParams(scope, body.driveId),
    });
    return result.data as { files?: DriveFile[]; nextPageToken?: string | null; incompleteSearch?: boolean | null };
  });
  return {
    files: (response.files ?? []).map(safeFile),
    ...(response.nextPageToken ? { nextPageToken: response.nextPageToken } : {}),
    ...(response.incompleteSearch === true ? { incompleteSearch: true } : {}),
  };
}

async function listFolder(
  options: InternalDriveOptions,
  actor: RelayActor,
  account: GoogleConnectionMetadata,
  body: z.infer<typeof folderSchema>,
): Promise<Record<string, unknown>> {
  const scope = body.driveId ? "shared-drive" : "my-drive";
  const folderId = body.folderId || (body.driveId ? body.driveId : "root");
  const response = await withDrive(options, actor, account, async (client) => {
    const result = await client.files.list({
      q: `'${driveLiteral(folderId)}' in parents and trashed = false`,
      fields: LIST_FIELDS,
      pageSize: body.maxResults ?? DEFAULT_PAGE_SIZE,
      ...(body.pageToken ? { pageToken: body.pageToken } : {}),
      orderBy: "folder,name",
      ...driveParams(scope, body.driveId),
    });
    return result.data as { files?: DriveFile[]; nextPageToken?: string | null; incompleteSearch?: boolean | null };
  });
  return {
    folderId,
    files: (response.files ?? []).map(safeFile),
    ...(response.nextPageToken ? { nextPageToken: response.nextPageToken } : {}),
    ...(response.incompleteSearch === true ? { incompleteSearch: true } : {}),
  };
}

async function listDrives(
  options: InternalDriveOptions,
  actor: RelayActor,
  account: GoogleConnectionMetadata,
  body: z.infer<typeof drivesSchema>,
): Promise<Record<string, unknown>> {
  const response = await withDrive(options, actor, account, async (client) => {
    const result = await client.drives.list({
      pageSize: body.maxResults ?? DEFAULT_PAGE_SIZE,
      ...(body.pageToken ? { pageToken: body.pageToken } : {}),
      fields: DRIVE_FIELDS,
    });
    return result.data as { drives?: Array<{ id?: string | null; name?: string | null }>; nextPageToken?: string | null };
  });
  return {
    drives: (response.drives ?? []).map((drive) => ({
      id: bounded(drive.id, 512),
      name: bounded(drive.name, 1_024),
    })),
    ...(response.nextPageToken ? { nextPageToken: response.nextPageToken } : {}),
  };
}

async function fileInfo(
  options: InternalDriveOptions,
  actor: RelayActor,
  account: GoogleConnectionMetadata,
  body: z.infer<typeof fileInfoSchema>,
): Promise<Record<string, unknown>> {
  const file = await withDrive(options, actor, account, async (client) => {
    const response = await client.files.get({ fileId: body.fileId, fields: FILE_FIELDS, supportsAllDrives: true });
    return response.data as DriveFile;
  });
  if (!file || file.trashed === true) throw new DriveRequestError(404, "that file is missing or in the trash");
  return { file: safeFile(file) };
}

const NATIVE_EXPORTS: Record<string, { mime: string; kind: string }> = {
  [NATIVE_DOC]: {
    mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    kind: "docx",
  },
  [NATIVE_SHEET]: {
    mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    kind: "xlsx",
  },
  [NATIVE_SLIDES]: {
    mime: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    kind: "pptx",
  },
};

const BINARY_KINDS: Record<string, string> = {
  "application/pdf": "pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/msword": "doc",
  "application/vnd.ms-powerpoint": "ppt",
  "application/vnd.ms-excel": "xls",
  "text/plain": "text",
  "text/csv": "csv",
  "text/tab-separated-values": "tsv",
  "application/json": "json",
  "text/markdown": "markdown",
  "application/rtf": "rtf",
  "text/rtf": "rtf",
};

function countMarkers(text: string, pattern: RegExp): number {
  return (text.match(pattern) ?? []).length;
}

async function readDocument(
  options: InternalDriveOptions,
  actor: RelayActor,
  account: GoogleConnectionMetadata,
  body: z.infer<typeof readDocumentSchema>,
): Promise<Record<string, unknown>> {
  const maxChars = Math.min(body.maxChars ?? options.docMaxChars ?? DEFAULT_DOC_MAX_CHARS, 1_000_000);
  const meta = await withDrive(options, actor, account, async (client) => {
    const response = await client.files.get({
      fileId: body.fileId,
      fields: "id,name,mimeType,size,trashed",
      supportsAllDrives: true,
    });
    return response.data as DriveFile;
  });
  if (!meta || meta.trashed === true) throw new DriveRequestError(404, "that file is missing or in the trash");
  const mimeType = bounded(meta.mimeType, 256);
  const native = NATIVE_EXPORTS[mimeType];
  const kind = native?.kind ?? BINARY_KINDS[mimeType];
  if (!kind) throw new DriveRequestError(415, "this file type cannot be read as text; download it instead");

  const sourceSize = sizeOf(meta.size);
  if (!native && sourceSize !== undefined && sourceSize > MAX_DOC_SOURCE_BYTES) {
    throw new DriveRequestError(413, "this document is larger than the 25 MB document-read limit");
  }

  const bytes = await withDrive(options, actor, account, async (client) => {
    if (native) {
      const response = await client.files.export(
        { fileId: body.fileId, mimeType: native.mime },
        { responseType: "arraybuffer" },
      );
      return Buffer.from(response.data as ArrayBuffer);
    }
    const response = await client.files.get(
      { fileId: body.fileId, alt: "media", supportsAllDrives: true },
      { responseType: "arraybuffer" },
    );
    return Buffer.from(response.data as ArrayBuffer);
  });
  if (bytes.byteLength > MAX_DOC_SOURCE_BYTES) {
    throw new DriveRequestError(413, "this document is larger than the 25 MB document-read limit");
  }

  const extracted = await extractDocumentText(kind, bytes);
  const full = extracted.text;
  const text = full.length > maxChars ? full.slice(0, maxChars) : full;
  const truncated = text.length < full.length;
  const pagesTotal = countMarkers(full, /--- page \d+ ---/g);
  const slidesTotal = countMarkers(full, /--- slide \d+ ---/g);
  const sheetsTotal = countMarkers(full, /--- sheet \d+(?:: [^\n]*)? ---/g);
  return {
    file: safeFile(meta),
    kind,
    text,
    truncated,
    ...(pagesTotal ? { pagesProcessed: countMarkers(text, /--- page \d+ ---/g), pagesTotal } : {}),
    ...(slidesTotal ? { slidesProcessed: countMarkers(text, /--- slide \d+ ---/g), slidesTotal } : {}),
    ...(sheetsTotal ? { sheetsProcessed: countMarkers(text, /--- sheet \d+(?:: [^\n]*)? ---/g), sheetsTotal } : {}),
    ...(extracted.unreadable ? { unsupported: true } : {}),
    ...(extracted.noText ? { noText: true } : {}),
    warnings: extracted.warnings.slice(0, 20),
    ...(native ? { exportedMimeType: native.mime } : {}),
  };
}

function exportMimeFor(meta: DriveFile): { mime: string; kind: string } | undefined {
  return NATIVE_EXPORTS[bounded(meta.mimeType, 256)];
}

async function download(
  options: InternalDriveOptions,
  req: IncomingMessage,
  res: ServerResponse,
  actor: RelayActor,
  account: GoogleConnectionMetadata,
  body: z.infer<typeof downloadSchema>,
): Promise<void> {
  const maxBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const meta = await withDrive(options, actor, account, async (client) => {
    const response = await client.files.get({
      fileId: body.fileId,
      fields: "id,name,mimeType,size,trashed",
      supportsAllDrives: true,
    });
    return response.data as DriveFile;
  });
  if (!meta || meta.trashed === true) throw new DriveRequestError(404, "that file is missing or in the trash");
  const native = exportMimeFor(meta);
  if (!native && bounded(meta.mimeType, 256).startsWith("application/vnd.google-apps.")) {
    throw new DriveRequestError(415, "this Google-native file type cannot be downloaded; export it in Drive first");
  }
  if (native && body.exportMimeType && body.exportMimeType !== native.mime) {
    throw new DriveRequestError(400, "that export format is not supported for this Google file");
  }
  const declaredSize = sizeOf(meta.size);
  if (!native && declaredSize !== undefined && declaredSize > maxBytes) {
    throw new DriveRequestError(413, "this file is larger than the Drive download limit");
  }

  const result = await withDrive(options, actor, account, async (client) => {
    if (native) {
      return client.files.export(
        { fileId: body.fileId, mimeType: native.mime },
        { responseType: "stream" },
      );
    }
    return client.files.get(
      { fileId: body.fileId, alt: "media", supportsAllDrives: true },
      { responseType: "stream" },
    );
  });
  const upstream = result.data as NodeJS.ReadableStream;
  const contentLength = headerValue(result.headers, "content-length");
  const nativeExtension = native?.kind === "docx" ? ".docx" : native?.kind === "xlsx" ? ".xlsx" : native?.kind === "pptx" ? ".pptx" : "";
  const originalName = bounded(meta.name, 1_024) || "drive-file";
  const downloadName = nativeExtension && !originalName.toLowerCase().endsWith(nativeExtension)
    ? originalName + nativeExtension
    : originalName;
  res.statusCode = 200;
  res.setHeader("cache-control", "no-store");
  res.setHeader("content-type", (native?.mime ?? bounded(meta.mimeType, 256)) || "application/octet-stream");
  res.setHeader("x-relay-drive-name", encodeURIComponent(downloadName));
  res.setHeader("x-relay-drive-mime", native?.mime ?? bounded(meta.mimeType, 256));
  if (!native && declaredSize !== undefined) res.setHeader("content-length", String(declaredSize));
  else if (contentLength !== undefined) res.setHeader("content-length", String(contentLength));
  try {
    await pipeline(upstream, limitBytes(maxBytes), res);
  } catch {
    if (!res.destroyed) res.destroy();
  }
  void req;
}

async function uploadPrepare(
  options: InternalDriveOptions,
  actor: RelayActor,
  account: GoogleConnectionMetadata,
  body: z.infer<typeof prepareSchema>,
): Promise<Record<string, unknown>> {
  const params = uploadParams(body);
  const maxBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  if (params.size === 0) throw new DriveRequestError(400, "an empty file cannot be uploaded");
  if (params.size > maxBytes) throw new DriveRequestError(413, "this file is larger than the Drive upload limit");
  if (params.mode === "replace") await assertReplaceable(options, actor, account, params.fileId!);
  const folderId = params.folderId ?? options.defaultUploadFolderId;
  if (folderId) await assertFolder(options, actor, account, folderId);
  if (!validDriveUploadKey(body.key)) throw new DriveRequestError(400, "idempotency key is invalid");
  const key = body.key;
  const paramsHash = driveUploadParamsHash({ ...params, ...(folderId ? { folderId } : {}) });
  const reservation = await options.uploads.reserve({ userId: actor.userId, key, paramsHash });
  if (reservation.status === "completed") {
    return { action: "replay", key, result: reservation.record };
  }

  // A crash between Google finalizing the upload and the local record being
  // updated is exactly what the appProperties marker recovers. The lookup also
  // covers a completed record that has aged out of the local store.
  const existing = await findUploadedFile(options, actor, account, key);
  if (existing) {
    const parents = Array.isArray(existing.parents) ? existing.parents : [];
    if (!folderId || parents.includes(folderId)) {
      const completed = await options.uploads.markCompleted(actor.userId, key, resultFromFile(existing));
      return { action: "replay", key, result: completed };
    }
  }

  return {
    action: "upload",
    key,
    ...(reservation.record.sessionUri ? { sessionUri: reservation.record.sessionUri } : {}),
    folderId: folderId ?? null,
  };
}

interface UploadHeaders {
  key: string;
  name: string;
  mimeType: string;
  size: number;
  folderId?: string;
  mode: "create" | "replace";
  fileId?: string;
}

function uploadHeaders(req: IncomingMessage): UploadHeaders {
  const header = (name: string) => typeof req.headers[name] === "string" ? req.headers[name] as string : "";
  const key = header("x-relay-drive-key");
  if (!validDriveUploadKey(key)) throw new DriveRequestError(400, "idempotency key is invalid");
  const encodedName = header("x-relay-drive-name");
  let name: string;
  try {
    name = decodeURIComponent(encodedName);
  } catch {
    throw new DriveRequestError(400, "upload file name is invalid");
  }
  const mimeType = header("x-relay-drive-mime");
  const size = Number(header("x-relay-drive-size"));
  const mode = header("x-relay-drive-mode") === "replace" ? "replace" : "create";
  const folderId = header("x-relay-drive-folder") || undefined;
  const fileId = header("x-relay-drive-file-id") || undefined;
  if (!name || !mimeType || !Number.isSafeInteger(size) || size < 0) {
    throw new DriveRequestError(400, "upload headers are incomplete");
  }
  if (mode === "replace" && !fileId) throw new DriveRequestError(400, "replace needs fileId");
  return { key, name, mimeType, size, mode, ...(folderId ? { folderId } : {}), ...(fileId ? { fileId } : {}) };
}

async function initiateUpload(
  options: InternalDriveOptions,
  actor: RelayActor,
  account: GoogleConnectionMetadata,
  headers: UploadHeaders,
  folderId: string | undefined,
): Promise<string> {
  return options.googleApi.withAccessToken(actor.userId, DRIVE_SERVICE, account.id, [DRIVE_SCOPE], async (token) => {
    const metadata: Record<string, unknown> = {
      name: headers.name,
      mimeType: headers.mimeType,
      appProperties: { [UPLOAD_MARKER_KEY]: uploadMarkerValue(actor.userId, headers.key) },
      ...(headers.mode === "create" && folderId ? { parents: [folderId] } : {}),
    };
    const endpoint = headers.mode === "replace"
      ? `${DRIVE_UPLOAD_API}/${encodeURIComponent(headers.fileId!)}?uploadType=resumable&supportsAllDrives=true&fields=${encodeURIComponent(FILE_FIELDS)}`
      : `${DRIVE_UPLOAD_API}?uploadType=resumable&supportsAllDrives=true&fields=${encodeURIComponent(FILE_FIELDS)}`;
    const response = await fetchInitiation((options.fetcher ?? fetch), endpoint, {
      method: headers.mode === "replace" ? "PATCH" : "POST",
      signal: AbortSignal.timeout(60_000),
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json; charset=UTF-8",
        "x-upload-content-type": headers.mimeType,
        "x-upload-content-length": String(headers.size),
      },
      body: JSON.stringify(metadata),
      redirect: "error",
    });
    if (!response.ok) throw new DriveRequestError(502, "Google Drive could not start the upload");
    const location = response.headers.get("location");
    if (!location || !location.startsWith("https://")) throw new DriveRequestError(502, "Google Drive did not return an upload session");
    return location;
  });
}

async function queryUploadOffset(sessionUri: string, token: string, size: number, fetcher: typeof fetch): Promise<number | "complete" | "expired"> {
  const response = await fetcher(sessionUri, {
    method: "PUT",
    headers: {
      authorization: `Bearer ${token}`,
      "content-range": `bytes */${size}`,
    },
    redirect: "error",
    signal: AbortSignal.timeout(60_000),
  });
  if (response.status === 404 || response.status === 410) return "expired";
  if (response.status === 200 || response.status === 201) return "complete";
  if (response.status === 308) {
    const range = response.headers.get("range");
    const match = range ? /^bytes=0-(\d+)$/.exec(range) : null;
    return match ? Number(match[1]) + 1 : 0;
  }
  if (response.status === 429 || response.status >= 500) return 0;
  return 0;
}

async function upload(
  options: InternalDriveOptions,
  req: IncomingMessage,
  res: ServerResponse,
  actor: RelayActor,
  account: GoogleConnectionMetadata,
  headers: UploadHeaders,
): Promise<void> {
  const maxBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  if (headers.size === 0) throw new DriveRequestError(400, "an empty file cannot be uploaded");
  if (headers.size > maxBytes) throw new DriveRequestError(413, "this file is larger than the Drive upload limit");
  const contentLength = Number(req.headers["content-length"]);
  if (Number.isSafeInteger(contentLength) && contentLength !== headers.size) {
    throw new DriveRequestError(400, "content-length does not match the declared upload size");
  }
  const folderId = headers.folderId ?? options.defaultUploadFolderId;
  const paramsHash = driveUploadParamsHash({
    name: headers.name,
    mimeType: headers.mimeType,
    size: headers.size,
    mode: headers.mode,
    ...(folderId ? { folderId } : {}),
    ...(headers.fileId ? { fileId: headers.fileId } : {}),
  });
  const record = await options.uploads.get(actor.userId, headers.key);
  if (!record || record.paramsHash !== paramsHash) {
    throw new DriveRequestError(409, "this upload was not reserved with these parameters");
  }
  if (record.state === "completed") {
    req.resume();
    json(res, 200, { ok: true, replay: true, result: record });
    return;
  }
  if (headers.mode === "replace") await assertReplaceable(options, actor, account, headers.fileId!);
  if (folderId) await assertFolder(options, actor, account, folderId);

  const activeKey = `${actor.userId}\0${headers.key}`;
  if (activeUploads.has(activeKey)) {
    req.resume();
    json(res, 409, { error: "another upload with this idempotency key is already running", retryable: true });
    return;
  }
  activeUploads.add(activeKey);

  const fetcher = options.fetcher ?? fetch;
  let sessionUri = record.sessionUri;
  let offset = 0;
  let token: string;
  try {
    token = await options.googleApi.withAccessToken(actor.userId, DRIVE_SERVICE, account.id, [DRIVE_SCOPE], async (value) => value);
    if (sessionUri) {
      const state = await queryUploadOffset(sessionUri, token, headers.size, fetcher);
      if (state === "complete") {
        const found = await findUploadedFile(options, actor, account, headers.key);
        if (found) {
          const completed = await options.uploads.markCompleted(actor.userId, headers.key, resultFromFile(found));
          activeUploads.delete(activeKey);
          req.resume();
          json(res, 200, { ok: true, replay: true, result: completed });
          return;
        }
        sessionUri = undefined;
      } else if (state === "expired") {
        sessionUri = undefined;
      } else {
        offset = state;
      }
    }
    if (!sessionUri) {
      sessionUri = await initiateUpload(options, actor, account, headers, folderId);
      await options.uploads.markUploading(actor.userId, headers.key, sessionUri);
    }
  } catch (error) {
    activeUploads.delete(activeKey);
    throw error;
  }

  const start = Math.min(offset, headers.size);
  const remaining = headers.size - start;
  if (remaining <= 0) {
    activeUploads.delete(activeKey);
    await options.uploads.markFailed(actor.userId, headers.key, "upload session had no remaining bytes", { keepSession: true });
    req.resume();
    json(res, 409, { error: "the upload was already complete; retry to read the stored result", resumable: true });
    return;
  }
  const source = (start > 0 ? skipBytes(req, start) : req).pipe(limitBytes(remaining));
  try {
    const response = await fetcher(sessionUri, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": headers.mimeType,
        "content-length": String(headers.size - start),
        "content-range": `bytes ${start}-${Math.max(start, headers.size - 1)}/${headers.size}`,
      },
      body: source as unknown as BodyInit,
      redirect: "error",
      duplex: "half",
      signal: AbortSignal.timeout(60 * 60_000),
    } as RequestInit & { duplex: "half" });
    if (response.status === 308) {
      await response.arrayBuffer().catch(() => undefined);
      const range = response.headers.get("range");
      await options.uploads.markFailed(actor.userId, headers.key, `upload paused after ${range ?? "an interrupted chunk"}`, { keepSession: true });
      json(res, 409, { error: "the upload was interrupted; retry the same upload to resume it", resumable: true });
      return;
    }
    if (!response.ok) {
      await response.arrayBuffer().catch(() => undefined);
      await options.uploads.markFailed(actor.userId, headers.key, `Google Drive answered ${response.status}`, { keepSession: response.status === 429 || response.status >= 500 });
      json(res, response.status === 429 ? 429 : 502, { error: "Google Drive could not complete the upload", retryable: response.status === 429 || response.status >= 500 });
      return;
    }
    const file = await response.json() as DriveFile;
    const result = resultFromFile(file);
    const completed = await options.uploads.markCompleted(actor.userId, headers.key, result);
    json(res, 200, { ok: true, replaced: headers.mode === "replace", result: completed });
  } catch (error) {
    const current = await options.uploads.get(actor.userId, headers.key);
    if (current?.state !== "completed") {
      await options.uploads.markFailed(actor.userId, headers.key, error instanceof Error ? error.message : "upload interrupted", { keepSession: true });
    }
    if (!res.headersSent) json(res, 502, { error: "the upload was interrupted; retry the same upload to resume it", retryable: true });
    else if (!res.destroyed) res.destroy();
  } finally {
    activeUploads.delete(activeKey);
  }
}

/** Resumable continuation discards the bytes Google already confirmed from
 * the incoming request, so the BFF still needs no local copy of the file. */
function skipBytes(source: NodeJS.ReadableStream, count: number): Readable {
  return Readable.from((async function* () {
    let skipped = 0;
    for await (const chunk of source as AsyncIterable<Buffer | string>) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (skipped + bytes.length <= count) {
        skipped += bytes.length;
        continue;
      }
      const offset = Math.max(0, count - skipped);
      skipped = count;
      yield bytes.subarray(offset);
    }
  })());
}

async function createFolder(
  options: InternalDriveOptions,
  actor: RelayActor,
  account: GoogleConnectionMetadata,
  body: z.infer<typeof createFolderSchema>,
): Promise<Record<string, unknown>> {
  if (body.parentId) await assertFolder(options, actor, account, body.parentId);
  const file = await withDrive(options, actor, account, async (client) => {
    const response = await client.files.create({
      requestBody: {
        name: body.name,
        mimeType: "application/vnd.google-apps.folder",
        ...(body.parentId ? { parents: [body.parentId] } : {}),
      },
      fields: FILE_FIELDS,
      supportsAllDrives: true,
    });
    return response.data as DriveFile;
  }, { retry: false });
  return { folder: safeFile(file) };
}

/** The only entry point for Drive. Every path is a named handler; there is no
 * generic method dispatcher a caller could widen. */
export async function handleInternalDrive(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  options: InternalDriveOptions,
): Promise<void> {
  const internal = {
    capability: options.capability,
    actorSecret: options.actorSecret,
    now: options.now,
  };

  if (pathname === INTERNAL_DRIVE_PATHS.upload) {
    const verified = await verifyInternalHeaders(req, res, pathname, internal, pathname, "binary");
    if (!verified) return;
    try {
      requireMercury(verified.actor);
      const account = await resolveAccount(options, verified.actor);
      await upload(options, req, res, verified.actor, account, uploadHeaders(req));
    } catch (error) {
      req.resume();
      fail(res, error);
    }
    return;
  }

  const verified = await verifyInternalRequest(req, res, pathname, internal, pathname);
  if (!verified) return;
  const { actor, body } = verified;
  try {
    requireMercury(actor);
    if (pathname === INTERNAL_DRIVE_PATHS.status) {
      const account = (await options.listAccounts(actor.userId)).find((candidate) => candidate.service === DRIVE_SERVICE);
      const connected = Boolean(account) && options.configured !== false;
      json(res, 200, { connected, ...(account && connected ? { account: { email: account.email } } : {}) });
      return;
    }
    const account = await resolveAccount(options, actor);
    switch (pathname) {
      case INTERNAL_DRIVE_PATHS.search:
        json(res, 200, await search(options, actor, account, searchSchema.parse(body)));
        return;
      case INTERNAL_DRIVE_PATHS.listFolder:
        json(res, 200, await listFolder(options, actor, account, folderSchema.parse(body)));
        return;
      case INTERNAL_DRIVE_PATHS.listDrives:
        json(res, 200, await listDrives(options, actor, account, drivesSchema.parse(body)));
        return;
      case INTERNAL_DRIVE_PATHS.fileInfo:
        json(res, 200, await fileInfo(options, actor, account, fileInfoSchema.parse(body)));
        return;
      case INTERNAL_DRIVE_PATHS.readDocument:
        json(res, 200, await readDocument(options, actor, account, readDocumentSchema.parse(body)));
        return;
      case INTERNAL_DRIVE_PATHS.download:
        await download(options, req, res, actor, account, downloadSchema.parse(body));
        return;
      case INTERNAL_DRIVE_PATHS.uploadPrepare:
        json(res, 200, await uploadPrepare(options, actor, account, prepareSchema.parse(body)));
        return;
      case INTERNAL_DRIVE_PATHS.createFolder:
        json(res, 200, await createFolder(options, actor, account, createFolderSchema.parse(body)));
        return;
      default:
        json(res, 404, { error: "not found" });
    }
  } catch (error) {
    fail(res, error);
  }
}

