// Durable idempotency state for Drive uploads.
//
// The BFF is a single instance with durable local storage (see json-store.ts),
// so one serial queue plus an atomic JSON file is the reservation primitive.
// A Drive upload is tied to a key *and* to the exact parameters it was
// reserved with; a retry with different bytes or a different destination is a
// conflict, never a silent alternative upload.
//
// States:
//   reserved   key claimed, no resumable session yet
//   uploading  resumable session exists (its URI is persisted)
//   completed  Drive finalized the file and the result is persisted
//   failed     nothing was finalized; the key may be retried
//
// A crash between Google finalizing the file and this file being updated is
// covered by the marker the upload writes into Drive appProperties. Recovery
// lists Drive for that marker before restarting.
import { dataDirPath, readJsonFile, SerialQueue, writeJsonFileAtomic } from "./json-store.ts";
import { createHash } from "node:crypto";

export type DriveUploadState = "reserved" | "uploading" | "completed" | "failed";

export interface DriveUploadResult {
  fileId: string;
  webViewLink?: string;
  mimeType?: string;
  size?: number;
  md5Checksum?: string;
}

export interface DriveUploadRecord {
  userId: string;
  key: string;
  paramsHash: string;
  state: DriveUploadState;
  createdAt: number;
  updatedAt: number;
  fileId?: string;
  webViewLink?: string;
  mimeType?: string;
  size?: number;
  md5Checksum?: string;
  sessionUri?: string;
  error?: string;
}

interface DriveUploadFile {
  version: 1;
  uploads: DriveUploadRecord[];
}

export class DriveUploadConflictError extends Error {
  constructor() {
    super("this idempotency key was already used with different upload parameters");
    this.name = "DriveUploadConflictError";
  }
}

export interface DriveUploadReservation {
  status: "new" | "resume" | "completed";
  record: DriveUploadRecord;
}

export interface DriveUploadParams {
  name: string;
  folderId?: string;
  mimeType: string;
  size: number;
  mode: "create" | "replace";
  fileId?: string;
}

const COMPLETED_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const INCOMPLETE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_RECORDS = 2_000;

export function driveUploadParamsHash(params: DriveUploadParams): string {
  return createHash("sha256").update(JSON.stringify({
    name: params.name,
    folderId: params.folderId ?? "",
    mimeType: params.mimeType,
    size: params.size,
    mode: params.mode,
    fileId: params.fileId ?? "",
  })).digest("hex");
}

export class DriveUploadStore {
  private readonly path: string;
  private readonly queue = new SerialQueue();
  private readonly now: () => number;

  constructor(options: { dataDir: string; now?: () => number }) {
    this.path = dataDirPath(options.dataDir, "drive-uploads.json");
    this.now = options.now ?? Date.now;
  }

  /** Claim a key before the BFF contacts Drive. Serialized, durable, and
   * tolerant of a failed earlier attempt. */
  async reserve(input: {
    userId: string;
    key: string;
    paramsHash: string;
  }): Promise<DriveUploadReservation> {
    return this.queue.run(async () => {
      const file = await this.read();
      this.prune(file);
      const record = file.uploads.find((candidate) =>
        candidate.userId === input.userId && candidate.key === input.key,
      );
      if (!record) {
        const created: DriveUploadRecord = {
          userId: input.userId,
          key: input.key,
          paramsHash: input.paramsHash,
          state: "reserved",
          createdAt: this.now(),
          updatedAt: this.now(),
        };
        file.uploads.push(created);
        this.ensureCapacity(file);
        await this.write(file);
        return { status: "new" as const, record: { ...created } };
      }
      if (record.paramsHash !== input.paramsHash) throw new DriveUploadConflictError();
      if (record.state === "completed") return { status: "completed" as const, record: { ...record } };
      record.state = "reserved";
      record.updatedAt = this.now();
      delete record.error;
      await this.write(file);
      return { status: "resume" as const, record: { ...record } };
    });
  }

  /** Persist the resumable session URI before the first byte is sent, so a
   * crash can query the session instead of starting a duplicate upload. */
  async markUploading(userId: string, key: string, sessionUri: string): Promise<void> {
    await this.mutate(userId, key, (record) => {
      record.state = "uploading";
      record.sessionUri = sessionUri;
      delete record.error;
    });
  }

  async markCompleted(userId: string, key: string, result: DriveUploadResult): Promise<DriveUploadRecord> {
    let completed!: DriveUploadRecord;
    await this.mutate(userId, key, (record) => {
      record.state = "completed";
      record.fileId = result.fileId;
      record.webViewLink = result.webViewLink;
      record.mimeType = result.mimeType;
      record.size = result.size;
      record.md5Checksum = result.md5Checksum;
      delete record.sessionUri;
      delete record.error;
      completed = { ...record };
    });
    return completed;
  }

  async markFailed(userId: string, key: string, error: string, options: { keepSession?: boolean } = {}): Promise<void> {
    await this.mutate(userId, key, (record) => {
      record.state = "failed";
      record.error = error.slice(0, 500);
      if (!options.keepSession) delete record.sessionUri;
    });
  }

  async get(userId: string, key: string): Promise<DriveUploadRecord | undefined> {
    return this.queue.run(async () => {
      const file = await this.read();
      const record = file.uploads.find((candidate) => candidate.userId === userId && candidate.key === key);
      return record ? { ...record } : undefined;
    });
  }

  private async mutate(
    userId: string,
    key: string,
    change: (record: DriveUploadRecord) => void,
  ): Promise<void> {
    await this.queue.run(async () => {
      const file = await this.read();
      const record = file.uploads.find((candidate) => candidate.userId === userId && candidate.key === key);
      if (!record) return;
      change(record);
      record.updatedAt = this.now();
      await this.write(file);
    });
  }

  private async read(): Promise<DriveUploadFile> {
    const value = await readJsonFile<DriveUploadFile>(this.path);
    if (!value || value.version !== 1 || !Array.isArray(value.uploads)) return { version: 1, uploads: [] };
    return value;
  }

  private async write(file: DriveUploadFile): Promise<void> {
    await writeJsonFileAtomic(this.path, file);
  }

  private prune(file: DriveUploadFile): void {
    const cutoff = this.now();
    file.uploads = file.uploads.filter((record) => {
      const age = cutoff - record.updatedAt;
      return age <= (record.state === "completed" ? COMPLETED_TTL_MS : INCOMPLETE_TTL_MS);
    });
  }

  private ensureCapacity(file: DriveUploadFile): void {
    if (file.uploads.length <= MAX_RECORDS) return;
    file.uploads.sort((left, right) => right.updatedAt - left.updatedAt);
    file.uploads.splice(MAX_RECORDS);
  }
}

export function validDriveUploadKey(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{16,128}$/.test(value);
}
