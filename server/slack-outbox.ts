import { createHash, randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { basename, resolve, sep } from "node:path";

import {
  extensionForFileMime,
  imageExtensionForMime,
  FILE_MAX_BYTES,
  MAX_ATTACHMENT_FILES,
} from "./attachments.ts";
import { validateAttachmentContent } from "./attachment-content.ts";
import { listCommandReceipts, mutateCommandReceipt, readCommandReceipt } from "./message-db.ts";
import type { SlackApi } from "./slack-client.ts";

export const SLACK_OUTBOX_KIND = "slack.outbox";
export const SLACK_OUTBOX_LEASE_MS = 2 * 60_000;
export const SLACK_OUTBOX_MAX_ATTEMPTS = 5;
const BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000];
const HASH = /^[a-f0-9]{64}$/;

export type SlackOutboxKind = "reply" | "notice" | "attachment";
export type SlackOutboxState = "pending" | "sending" | "sent" | "failed" | "dead";

export interface SlackAttachmentSource {
  kind: "parent" | "delegation";
  /** The durable delegation receipt id, when this artifact came from a peer. */
  delegationId?: string;
  botId?: string;
  botName?: string;
}

export interface SlackOutboxAttachment {
  path: string;
  name: string;
  mime: string;
  hash: string;
  bytes: number;
  /** Provenance is retained through deduplication and delivery so a duplicate
   * can be traced to the parent turn or the exact delegated task. */
  source?: SlackAttachmentSource;
}

export interface SlackOutboxRow {
  kind: SlackOutboxKind;
  dedupeKey: string;
  teamId: string;
  channelId: string;
  rootTs: string;
  text: string;
  blocks?: Record<string, unknown>[];
  attachment?: SlackOutboxAttachment;
  metadata?: Record<string, unknown>;
  state: SlackOutboxState;
  attempts: number;
  nextAt?: number;
  claimId?: string;
  leaseUntil?: number;
  createdAt: number;
  sentTs?: string;
  fileId?: string;
  error?: string;
}

export interface EnqueueSlackOutboxInput {
  kind: SlackOutboxKind;
  dedupeKey: string;
  teamId: string;
  channelId: string;
  rootTs: string;
  text: string;
  blocks?: Record<string, unknown>[];
  attachment?: SlackOutboxAttachment;
  metadata?: Record<string, unknown>;
}

export interface SlackDeliverableMessage {
  turnId?: string;
  attachments?: ReadonlyArray<{
    kind: string;
    path: string;
    name?: string;
    mime: string;
    source?: SlackAttachmentSource;
  }>;
}

export interface SettledSlackAttachments {
  attachments: SlackOutboxAttachment[];
  omitted: string[];
  /** Same bytes or the same path already collected from another source. */
  duplicates: Array<{ name: string; source?: SlackAttachmentSource }>;
}

function keyOf(kind: SlackOutboxKind, dedupeKey: string): string {
  return `${kind}:${dedupeKey}`;
}

function parseRow(stored: { result: string }): SlackOutboxRow | undefined {
  try {
    const row = JSON.parse(stored.result) as Partial<SlackOutboxRow> | null;
    if (!row || typeof row !== "object") return undefined;
    if (typeof row.dedupeKey !== "string" || typeof row.channelId !== "string" || typeof row.state !== "string") return undefined;
    return row as SlackOutboxRow;
  } catch {
    return undefined;
  }
}

export function listSlackOutbox(): SlackOutboxRow[] {
  return listCommandReceipts(SLACK_OUTBOX_KIND).flatMap((stored) => {
    const row = parseRow(stored);
    return row ? [row] : [];
  });
}

export function readSlackOutbox(kind: SlackOutboxKind, dedupeKey: string): SlackOutboxRow | undefined {
  const stored = readCommandReceipt(SLACK_OUTBOX_KIND, keyOf(kind, dedupeKey));
  return stored ? parseRow(stored) : undefined;
}

export function enqueueSlackOutbox(input: EnqueueSlackOutboxInput): SlackOutboxRow {
  const key = keyOf(input.kind, input.dedupeKey);
  runOnce(key, input);
  const row = readSlackOutbox(input.kind, input.dedupeKey);
  if (!row) throw new Error("Slack outbox row could not be read after persistence");
  return row;
}

function runOnce(key: string, input: EnqueueSlackOutboxInput): void {
  mutateCommandReceipt(SLACK_OUTBOX_KIND, key, (storedRows) => {
    const existing = storedRows.flatMap((stored) => {
      const row = parseRow(stored);
      return row ? [row] : [];
    }).find((row) => keyOf(row.kind, row.dedupeKey) === key);
    if (existing) return null;
    const row: SlackOutboxRow = {
      kind: input.kind,
      dedupeKey: input.dedupeKey,
      teamId: input.teamId,
      channelId: input.channelId,
      rootTs: input.rootTs,
      text: input.text,
      ...(input.blocks ? { blocks: input.blocks } : {}),
      ...(input.attachment ? { attachment: input.attachment } : {}),
      ...(input.metadata ? { metadata: input.metadata } : {}),
      state: "pending",
      attempts: 0,
      createdAt: Date.now(),
    };
    return JSON.stringify(row);
  }, Date.now());
}

function displayName(value: string | undefined, fallback: string): string {
  const raw = (value ?? "").replace(/\\/g, "/");
  const base = raw.split("/").pop() ?? "";
  const cleaned = Array.from(base, (character) => {
    const code = character.charCodeAt(0);
    return code <= 31 || code === 127 ? " " : character;
  }).join("").trim();
  return (cleaned || fallback).slice(0, 255);
}

/** The output side reuses the same attachment store and allowlists as input.
 * Files are read once here so the row records the exact bytes and hash the
 * drain will send. A record that points outside the store, at an unsupported
 * type, or at an executable is omitted instead of uploaded. */
export function settleSlackOutboundAttachments(
  messages: Iterable<SlackDeliverableMessage>,
  turnId: string,
  attachmentsDir: string,
): SettledSlackAttachments {
  const attachments: SlackOutboxAttachment[] = [];
  const omitted: string[] = [];
  const duplicates: SettledSlackAttachments["duplicates"] = [];
  const seen = new Set<string>();
  const seenHashes = new Set<string>();
  let total = 0;
  const root = `${resolve(attachmentsDir)}${sep}`;

  for (const message of messages) {
    if (message.turnId !== turnId) continue;
    for (const candidate of message.attachments ?? []) {
      const fallback = "attachment";
      const name = displayName(candidate.name, basename(candidate.path) || fallback);
      const source = candidate.source;
      if (attachments.length >= MAX_ATTACHMENT_FILES) {
        omitted.push(name);
        continue;
      }
      const path = resolve(candidate.path);
      if (!path.startsWith(root)) {
        omitted.push(name);
        continue;
      }
      if (seen.has(path)) {
        duplicates.push({ name, ...(source ? { source } : {}) });
        continue;
      }
      let size: number;
      try {
        const stat = statSync(path);
        if (!stat.isFile() || stat.size === 0 || stat.size > FILE_MAX_BYTES) {
          omitted.push(name);
          continue;
        }
        size = stat.size;
      } catch {
        omitted.push(name);
        continue;
      }
      if (total + size > FILE_MAX_BYTES) {
        omitted.push(name);
        continue;
      }
      const mime = candidate.mime.split(";")[0]!.trim().toLowerCase();
      if (!imageExtensionForMime(mime) && !extensionForFileMime(mime)) {
        omitted.push(name);
        continue;
      }
      const bytes = readFileSync(path);
      try {
        validateAttachmentContent({ mime, bytes });
      } catch {
        omitted.push(name);
        continue;
      }
      const hash = createHash("sha256").update(bytes).digest("hex");
      if (seenHashes.has(hash)) {
        duplicates.push({ name, ...(source ? { source } : {}) });
        continue;
      }
      seen.add(path);
      seenHashes.add(hash);
      total += size;
      attachments.push({
        path,
        name,
        mime,
        hash,
        bytes: size,
        ...(source ? { source } : {}),
      });
    }
  }
  return { attachments, omitted, duplicates };
}

function threadKey(row: SlackOutboxRow): string {
  return `${row.teamId}:${row.channelId}:${row.rootTs}`;
}

function due(row: SlackOutboxRow, now: number): boolean {
  if (row.state === "pending") return true;
  if (row.state === "sending") return (row.leaseUntil ?? 0) <= now;
  if (row.state === "failed") return row.nextAt !== undefined && row.nextAt <= now;
  return false;
}

function backoffFor(attempts: number): number {
  return BACKOFF_MS[Math.min(Math.max(attempts, 1) - 1, BACKOFF_MS.length - 1)]!;
}

export function claimSlackOutbox(now = Date.now()): SlackOutboxRow | undefined {
  const groups = new Map<string, SlackOutboxRow[]>();
  for (const row of listSlackOutbox()) {
    const key = threadKey(row);
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }

  for (const group of groups.values()) {
    group.sort((a, b) => a.createdAt - b.createdAt || a.dedupeKey.localeCompare(b.dedupeKey));
    if (group.some((row) => row.state === "sending" && (row.leaseUntil ?? 0) > now)) continue;
    const candidate = group.find((row) => due(row, now));
    if (!candidate) continue;

    let claimed: SlackOutboxRow | undefined;
    const key = keyOf(candidate.kind, candidate.dedupeKey);
    mutateCommandReceipt(SLACK_OUTBOX_KIND, key, (storedRows) => {
      const current = storedRows.flatMap((stored) => {
        const row = parseRow(stored);
        return row ? [row] : [];
      }).find((row) => keyOf(row.kind, row.dedupeKey) === key);
      if (!current || !due(current, now)) return null;
      const next: SlackOutboxRow = {
        ...current,
        state: "sending",
        claimId: randomUUID(),
        leaseUntil: now + SLACK_OUTBOX_LEASE_MS,
        attempts: current.attempts + 1,
        nextAt: undefined,
        error: undefined,
      };
      claimed = next;
      return JSON.stringify(next);
    }, now);
    if (claimed) return claimed;
  }
  return undefined;
}

function updateClaimed(
  row: SlackOutboxRow,
  now: number,
  update: (current: SlackOutboxRow) => SlackOutboxRow | null,
): boolean {
  if (!row.claimId) return false;
  let changed = false;
  const key = keyOf(row.kind, row.dedupeKey);
  mutateCommandReceipt(SLACK_OUTBOX_KIND, key, (storedRows) => {
    const current = storedRows.flatMap((stored) => {
      const value = parseRow(stored);
      return value ? [value] : [];
    }).find((value) => keyOf(value.kind, value.dedupeKey) === key);
    if (!current || current.state !== "sending" || current.claimId !== row.claimId) return null;
    const next = update(current);
    if (!next) return null;
    changed = true;
    return JSON.stringify(next);
  }, now);
  return changed;
}

function markSent(row: SlackOutboxRow, ts: string | undefined, now: number, fileId?: string): boolean {
  return updateClaimed(row, now, (current) => ({
    ...current,
    state: "sent",
    ...(ts ? { sentTs: ts } : {}),
    ...(fileId ? { fileId } : {}),
    claimId: undefined,
    leaseUntil: undefined,
    nextAt: undefined,
    error: undefined,
  }));
}

function markFailed(row: SlackOutboxRow, error: string, permanent: boolean, now: number): boolean {
  const dead = permanent || row.attempts >= SLACK_OUTBOX_MAX_ATTEMPTS;
  return updateClaimed(row, now, (current) => ({
    ...current,
    state: dead ? "dead" : "failed",
    claimId: undefined,
    leaseUntil: undefined,
    nextAt: dead ? undefined : now + backoffFor(row.attempts),
    error: error.slice(0, 200),
  }));
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 200);
}

function threadTsFor(row: SlackOutboxRow): string | undefined {
  return row.rootTs === row.channelId ? undefined : row.rootTs;
}

function fileIdFromMessage(message: Record<string, unknown>, attachment: SlackOutboxAttachment): string | undefined {
  const files = Array.isArray(message.files) ? message.files : [];
  for (const entry of files) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const file = entry as Record<string, unknown>;
    if (typeof file.id !== "string" || !file.id) continue;
    const name = typeof file.title === "string" ? file.title : typeof file.name === "string" ? file.name : "";
    const size = typeof file.size === "number" ? file.size : undefined;
    if (name === attachment.name && (size === undefined || size === attachment.bytes)) return file.id;
  }
  return undefined;
}

/** A crash after Slack accepted the external upload but before the file id was
 * recorded leaves an ambiguous row. Look for our deterministic name in the
 * thread before uploading again. When the thread cannot be inspected (a DM
 * without a thread root, or an API without conversations.replies), the retry
 * is at-least-once and may duplicate that file. */
async function reconcileUpload(
  row: SlackOutboxRow,
  api: Partial<Pick<SlackApi, "replies">>,
): Promise<string | undefined> {
  if (!row.attachment || !api.replies || row.rootTs === row.channelId) return undefined;
  try {
    const result = await api.replies({
      channel: row.channelId,
      ts: row.rootTs,
      oldest: String(Math.max(0, Math.floor(row.createdAt / 1_000) - 5)),
      limit: 100,
    });
    for (const message of result.messages ?? []) {
      const id = fileIdFromMessage(message, row.attachment);
      if (id) return id;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function failOutboxRow(
  row: SlackOutboxRow,
  error: unknown,
  now: number,
  log: (event: Record<string, unknown>) => void,
): boolean {
  const status = (error as { status?: unknown }).status;
  const permanent = typeof status === "number" && status >= 400 && status < 500 && status !== 408 && status !== 429;
  markFailed(row, errorText(error), permanent, now);
  log({
    event: "slack.outbox.failed",
    kind: row.kind,
    dedupeKey: row.dedupeKey,
    attempts: row.attempts,
    permanent,
    error: errorText(error),
  });
  return permanent;
}

export async function drainSlackOutbox(deps: {
  api: Pick<SlackApi, "postMessage"> & Partial<Pick<SlackApi, "uploadFile" | "replies">>;
  log: (event: Record<string, unknown>) => void;
  now?: () => number;
  max?: number;
}): Promise<void> {
  const limit = deps.max ?? 20;
  for (let index = 0; index < limit; index += 1) {
    const now = deps.now?.() ?? Date.now();
    const row = claimSlackOutbox(now);
    if (!row) return;
    try {
      if (row.kind !== "attachment") {
        const result = await deps.api.postMessage({
          channel: row.channelId,
          text: row.text,
          ...(threadTsFor(row) ? { threadTs: threadTsFor(row) } : {}),
          ...(row.metadata ? { metadata: row.metadata } : {}),
          ...(row.blocks ? { blocks: row.blocks } : {}),
        });
        markSent(row, result.ts, now);
        continue;
      }

      const attachment = row.attachment;
      if (!attachment || !HASH.test(attachment.hash)) {
        markFailed(row, "attachment row is missing its file", true, now);
        return;
      }
      if (!deps.api.uploadFile) {
        markFailed(row, "Slack file upload is not configured", true, now);
        return;
      }
      const bytes = readFileSync(attachment.path);
      const hash = createHash("sha256").update(bytes).digest("hex");
      if (hash !== attachment.hash || bytes.byteLength !== attachment.bytes) {
        markFailed(row, "attachment bytes changed after the reply was recorded", true, now);
        return;
      }
      validateAttachmentContent({ mime: attachment.mime, bytes });
      if (row.attempts > 1) {
        const reconciled = await reconcileUpload(row, deps.api);
        if (reconciled) {
          markSent(row, undefined, now, reconciled);
          continue;
        }
      }
      const uploaded = await deps.api.uploadFile({
        channel: row.channelId,
        ...(threadTsFor(row) ? { threadTs: threadTsFor(row) } : {}),
        filename: attachment.name,
        title: attachment.name,
        mime: attachment.mime,
        bytes,
      });
      markSent(row, undefined, now, uploaded.fileId);
    } catch (error) {
      if (row.blocks && (error as { slackError?: unknown }).slackError === "invalid_blocks") {
        try {
          const fallback = await deps.api.postMessage({
            channel: row.channelId,
            text: row.text,
            ...(threadTsFor(row) ? { threadTs: threadTsFor(row) } : {}),
            ...(row.metadata ? { metadata: row.metadata } : {}),
          });
          markSent(row, fallback.ts, now);
          deps.log({ event: "slack.card.downgraded", dedupeKey: row.dedupeKey });
          continue;
        } catch (fallbackError) {
          if (failOutboxRow(row, fallbackError, now, deps.log)) return;
          continue;
        }
      }
      if (failOutboxRow(row, error, now, deps.log)) return;
    }
  }
}
