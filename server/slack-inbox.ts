import { randomUUID } from "node:crypto";

import { listCommandReceipts, mutateCommandReceipt, readCommandReceipt } from "./message-db.ts";
import type { SlackInboundEvent } from "./slack-events.ts";

/** Durable inbound queue for Socket Mode. Slack needs a fast ack and retries
 * unacknowledged envelopes; one message can arrive as both app_mention and
 * message.*; and processing may outlive a restart. This row is the dedupe,
 * lease, retry, and per-thread ordering record — not a second transcript. */
export const SLACK_INBOX_KIND = "slack.inbox";
export const SLACK_INBOX_LEASE_MS = 2 * 60_000;
export const SLACK_INBOX_MAX_ATTEMPTS = 5;
const BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000];

export type SlackInboxState = "pending" | "processing" | "completed" | "failed" | "ignored";

export interface SlackInboxRow {
  messageKey: string;
  eventIds: string[];
  envelopeIds: string[];
  state: SlackInboxState;
  event?: SlackInboundEvent;
  reason?: string;
  attempts: number;
  nextAt?: number;
  claimId?: string;
  leaseUntil?: number;
  createdAt: number;
  lastError?: string;
}

export interface PersistSlackEventInput {
  messageKey: string;
  eventId: string;
  envelopeId: string;
  event?: SlackInboundEvent;
  reason?: string;
}

function parseRow(stored: { result: string }): SlackInboxRow | undefined {
  try {
    const row = JSON.parse(stored.result) as Partial<SlackInboxRow> | null;
    if (!row || typeof row !== "object") return undefined;
    if (typeof row.messageKey !== "string" || typeof row.state !== "string" || !Array.isArray(row.eventIds)) return undefined;
    return row as SlackInboxRow;
  } catch {
    return undefined;
  }
}

export function listSlackInbox(): SlackInboxRow[] {
  return listCommandReceipts(SLACK_INBOX_KIND).flatMap((stored) => {
    const row = parseRow(stored);
    return row ? [row] : [];
  });
}

export function readSlackInbox(messageKey: string): SlackInboxRow | undefined {
  const stored = readCommandReceipt(SLACK_INBOX_KIND, messageKey);
  return stored ? parseRow(stored) : undefined;
}

/** Persist the canonical message row before the Socket Mode envelope is acked.
 * The same Slack message may arrive as both app_mention and message.*; both
 * event ids land on one row, which is the message-dedupe record too. */
export function persistSlackEvent(input: PersistSlackEventInput): SlackInboxRow {
  let created = false;
  mutateCommandReceipt(SLACK_INBOX_KIND, input.messageKey, (storedRows) => {
    const current = storedRows.flatMap((stored) => {
      const row = parseRow(stored);
      return row ? [row] : [];
    }).find((row) => row.messageKey === input.messageKey);

    if (!current) {
      created = true;
      const next: SlackInboxRow = {
        messageKey: input.messageKey,
        eventIds: [input.eventId],
        envelopeIds: [input.envelopeId],
        state: input.event ? "pending" : "ignored",
        ...(input.event ? { event: input.event } : {}),
        ...(input.reason ? { reason: input.reason } : {}),
        attempts: 0,
        createdAt: Date.now(),
      };
      return JSON.stringify(next);
    }

    const eventIds = current.eventIds.includes(input.eventId)
      ? current.eventIds
      : [...current.eventIds, input.eventId];
    const envelopeIds = current.envelopeIds.includes(input.envelopeId)
      ? current.envelopeIds
      : [...current.envelopeIds, input.envelopeId];
    const upgraded = current.state === "ignored" && input.event
      ? { ...current, state: "pending" as const, event: input.event, reason: undefined }
      : current;
    if (
      eventIds.length === current.eventIds.length &&
      envelopeIds.length === current.envelopeIds.length &&
      upgraded.state === current.state
    ) return null;
    return JSON.stringify({ ...upgraded, eventIds, envelopeIds });
  }, Date.now());

  const row = readSlackInbox(input.messageKey);
  if (!row) throw new Error("Slack inbox row could not be read after persistence");
  if (created) return row;
  return row;
}

function threadKey(row: SlackInboxRow): string {
  return `${row.event?.teamId ?? ""}:${row.event?.channelId ?? ""}:${row.event?.rootTs ?? row.messageKey}`;
}

function due(row: SlackInboxRow, now: number): boolean {
  if (row.state === "pending") return true;
  if (row.state === "processing") return (row.leaseUntil ?? 0) <= now;
  if (row.state === "failed") return row.nextAt !== undefined && row.nextAt <= now;
  return false;
}

function backoffFor(attempts: number): number {
  return BACKOFF_MS[Math.min(Math.max(attempts, 1) - 1, BACKOFF_MS.length - 1)]!;
}

/** Claim at most one row per Slack thread, earliest Slack timestamp first. */
export function claimSlackInbox(now = Date.now()): SlackInboxRow | undefined {
  const groups = new Map<string, SlackInboxRow[]>();
  for (const row of listSlackInbox()) {
    const key = threadKey(row);
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }

  for (const group of groups.values()) {
    group.sort((a, b) => {
      const left = a.event?.ts ?? "";
      const right = b.event?.ts ?? "";
      return left.localeCompare(right) || a.createdAt - b.createdAt;
    });
    if (group.some((row) => row.state === "processing" && (row.leaseUntil ?? 0) > now)) continue;
    const candidate = group.find((row) => due(row, now));
    if (!candidate) continue;

    let claimed: SlackInboxRow | undefined;
    mutateCommandReceipt(SLACK_INBOX_KIND, candidate.messageKey, (storedRows) => {
      const current = storedRows.flatMap((stored) => {
        const row = parseRow(stored);
        return row ? [row] : [];
      }).find((row) => row.messageKey === candidate.messageKey);
      if (!current || !due(current, now)) return null;
      const claimId = randomUUID();
      const next: SlackInboxRow = {
        ...current,
        state: "processing",
        claimId,
        leaseUntil: now + SLACK_INBOX_LEASE_MS,
        attempts: current.attempts + 1,
        nextAt: undefined,
        lastError: undefined,
      };
      claimed = next;
      return JSON.stringify(next);
    }, now);
    if (claimed) return claimed;
  }
  return undefined;
}

function updateClaimed(
  row: SlackInboxRow,
  now: number,
  update: (current: SlackInboxRow) => SlackInboxRow | null,
): boolean {
  if (!row.claimId) return false;
  let changed = false;
  mutateCommandReceipt(SLACK_INBOX_KIND, row.messageKey, (storedRows) => {
    const current = storedRows.flatMap((stored) => {
      const value = parseRow(stored);
      return value ? [value] : [];
    }).find((value) => value.messageKey === row.messageKey);
    if (!current || current.state !== "processing" || current.claimId !== row.claimId) return null;
    const next = update(current);
    if (!next) return null;
    changed = true;
    return JSON.stringify(next);
  }, now);
  return changed;
}

export function completeSlackInbox(
  row: SlackInboxRow,
  state: "completed" | "ignored",
  reason?: string,
  now = Date.now(),
): boolean {
  return updateClaimed(row, now, (current) => ({
    ...current,
    state,
    ...(reason ? { reason } : {}),
    claimId: undefined,
    leaseUntil: undefined,
    nextAt: undefined,
    lastError: undefined,
  }));
}

export function failSlackInbox(
  row: SlackInboxRow,
  error: string,
  permanent = false,
  now = Date.now(),
): boolean {
  const dead = permanent || row.attempts >= SLACK_INBOX_MAX_ATTEMPTS;
  return updateClaimed(row, now, (current) => ({
    ...current,
    state: "failed",
    claimId: undefined,
    leaseUntil: undefined,
    nextAt: dead ? undefined : now + backoffFor(row.attempts),
    lastError: error.slice(0, 200),
  }));
}
