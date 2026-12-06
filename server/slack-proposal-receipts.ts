/**
 * Where a proposal card was mirrored, so a Slack click can find it again.
 *
 * The card lives in the Relay thread that proposed it, which is not always
 * the Slack-routed thread: when the person asks in Slack and the bot hands
 * the work to a teammate, the teammate's proposal lands in the teammate's
 * thread. Deriving the thread from the Slack root would look in the wrong
 * place, so the mirror writes this receipt at post time and the click follows
 * it. The receipt carries the Slack identity the card was posted for; the
 * resolver re-checks it against the click, exactly as the routed-thread path
 * does.
 *
 * Keyed by `kind:requestId`. A settled receipt is kept for a while so a late
 * click gets a truthful "already answered" instead of "no longer open", then
 * pruned.
 */
import {
  deleteCommandReceipt,
  listCommandReceipts,
  readCommandReceipt,
  upsertCommandReceipt,
} from "./message-db.ts";
import { isProposalKind, type ProposalKind } from "../shared/proposal-card.ts";

export const SLACK_PROPOSAL_RECEIPT_KIND = "slack.proposal";
const SETTLED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export interface SlackProposalReceipt {
  kind: ProposalKind;
  requestId: string;
  /** The Relay thread the card was actually appended to. */
  threadId: string;
  /** The bot that proposed it (and owns the card's thread). */
  botId: string;
  teamId: string;
  channelId: string;
  rootTs: string;
  slackUserId: string;
  relayUserId: string;
  createdAt: number;
  settledAt?: number;
  outcome?: string;
}

function key(kind: ProposalKind, requestId: string): string {
  return `${kind}:${requestId}`;
}

function parse(stored: { result: string }): SlackProposalReceipt | undefined {
  try {
    const row = JSON.parse(stored.result) as Partial<SlackProposalReceipt> | null;
    if (
      !row ||
      !isProposalKind(row.kind) ||
      typeof row.requestId !== "string" ||
      typeof row.threadId !== "string" ||
      typeof row.botId !== "string" ||
      typeof row.teamId !== "string" ||
      typeof row.channelId !== "string" ||
      typeof row.rootTs !== "string" ||
      typeof row.slackUserId !== "string" ||
      typeof row.relayUserId !== "string" ||
      typeof row.createdAt !== "number"
    ) return undefined;
    return row as SlackProposalReceipt;
  } catch {
    return undefined;
  }
}

export function readSlackProposalReceipt(kind: ProposalKind, requestId: string): SlackProposalReceipt | undefined {
  const stored = readCommandReceipt(SLACK_PROPOSAL_RECEIPT_KIND, key(kind, requestId));
  return stored ? parse(stored) : undefined;
}

/** Record where a card was mirrored. First write wins: one requestId is one
 * card, and a retried append must not move it to another thread. */
export function recordSlackProposalReceipt(
  input: Omit<SlackProposalReceipt, "createdAt" | "settledAt" | "outcome"> & { now?: number },
): SlackProposalReceipt {
  const { now = Date.now(), ...receipt } = input;
  const at = now;
  const existing = readSlackProposalReceipt(receipt.kind, receipt.requestId);
  if (existing) return existing;
  const stored: SlackProposalReceipt = { ...receipt, createdAt: at };
  upsertCommandReceipt(SLACK_PROPOSAL_RECEIPT_KIND, key(receipt.kind, receipt.requestId), JSON.stringify(stored), at);
  pruneSettled(at);
  return stored;
}

/** Mark a receipt settled. Best effort: the decision is already made, and a
 * failed write only costs a late click the word "already". */
export function settleSlackProposalReceipt(kind: ProposalKind, requestId: string, outcome: string, now = Date.now()): void {
  const existing = readSlackProposalReceipt(kind, requestId);
  if (!existing || existing.settledAt !== undefined) return;
  upsertCommandReceipt(
    SLACK_PROPOSAL_RECEIPT_KIND,
    key(kind, requestId),
    JSON.stringify({ ...existing, settledAt: now, outcome } satisfies SlackProposalReceipt),
    now,
  );
}

function pruneSettled(now: number): void {
  for (const stored of listCommandReceipts(SLACK_PROPOSAL_RECEIPT_KIND)) {
    const row = parse(stored);
    if (!row || row.settledAt === undefined) continue;
    if (row.settledAt > now - SETTLED_RETENTION_MS) continue;
    deleteCommandReceipt(SLACK_PROPOSAL_RECEIPT_KIND, key(row.kind, row.requestId));
  }
}
