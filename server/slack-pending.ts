import { listCommandReceipts, mutateCommandReceipt, readCommandReceipt } from "./message-db.ts";

export const SLACK_PENDING_KIND = "slack.pending";
export const SLACK_PENDING_TTL_MS = 24 * 60 * 60 * 1000;

export type SlackPendingState = "pending" | "consumed" | "expired";

/** One question Relay is waiting on, scoped to the exact Slack workspace,
 * conversation, and person. `threadId` and `botId` are server-private routing
 * data so an answer can reach the engine that asked. */
export interface SlackPendingQuestion {
  requestId: string;
  teamId: string;
  channelId: string;
  rootTs: string;
  slackUserId: string;
  relayUserId: string;
  threadId: string;
  botId: string;
  createdAt: number;
  expiresAt: number;
  state: SlackPendingState;
  question: string;
  choices?: string[];
  consumedAt?: number;
  expiredAt?: number;
}

export type SlackPendingConsumeResult =
  | { kind: "consumed"; pending: SlackPendingQuestion }
  | { kind: "already_consumed"; pending: SlackPendingQuestion }
  | { kind: "expired"; pending: SlackPendingQuestion }
  | { kind: "wrong_user"; pending: SlackPendingQuestion }
  | { kind: "not_oldest"; pending: SlackPendingQuestion }
  | { kind: "none" };

function parseRow(stored: { result: string }): SlackPendingQuestion | undefined {
  try {
    const row = JSON.parse(stored.result) as Partial<SlackPendingQuestion> | null;
    if (
      !row ||
      typeof row.requestId !== "string" ||
      typeof row.teamId !== "string" ||
      typeof row.channelId !== "string" ||
      typeof row.rootTs !== "string" ||
      typeof row.slackUserId !== "string" ||
      typeof row.relayUserId !== "string" ||
      typeof row.threadId !== "string" ||
      typeof row.botId !== "string" ||
      typeof row.createdAt !== "number" ||
      typeof row.expiresAt !== "number" ||
      (row.state !== "pending" && row.state !== "consumed" && row.state !== "expired")
    ) return undefined;
    return row as SlackPendingQuestion;
  } catch {
    return undefined;
  }
}

export function listSlackPendingQuestions(): SlackPendingQuestion[] {
  return listCommandReceipts(SLACK_PENDING_KIND).flatMap((stored) => {
    const row = parseRow(stored);
    return row ? [row] : [];
  });
}

export function readSlackPendingQuestion(requestId: string): SlackPendingQuestion | undefined {
  const stored = readCommandReceipt(SLACK_PENDING_KIND, requestId);
  return stored ? parseRow(stored) : undefined;
}

export function slackPendingForConversation(
  teamId: string,
  channelId: string,
  rootTs: string,
): SlackPendingQuestion[] {
  return listSlackPendingQuestions()
    .filter((row) => row.teamId === teamId && row.channelId === channelId && row.rootTs === rootTs)
    .sort((a, b) => a.createdAt - b.createdAt);
}

function active(row: SlackPendingQuestion, now: number): boolean {
  return row.state === "pending" && row.expiresAt > now;
}

/** Record the question before the Slack notice is posted. Keyed by requestId,
 * so a duplicate request event never creates a second answerable question. */
export function recordSlackPendingQuestion(
  input: Omit<SlackPendingQuestion, "state" | "createdAt" | "expiresAt"> & { now?: number },
): SlackPendingQuestion {
  const { now: requestedNow, ...question } = input;
  const now = requestedNow ?? Date.now();
  const receipt: SlackPendingQuestion = {
    ...question,
    state: "pending",
    createdAt: now,
    expiresAt: now + SLACK_PENDING_TTL_MS,
  };
  mutateCommandReceipt(SLACK_PENDING_KIND, input.requestId, (storedRows) => {
    const existing = storedRows.flatMap((stored) => {
      const row = parseRow(stored);
      return row ? [row] : [];
    }).find((row) => row.requestId === input.requestId);
    return existing ? null : JSON.stringify(receipt);
  }, now);
  const row = readSlackPendingQuestion(input.requestId);
  if (!row) throw new Error("Slack pending question could not be read after persistence");
  return row;
}

function expire(row: SlackPendingQuestion, now: number): SlackPendingQuestion | undefined {
  let expired: SlackPendingQuestion | undefined;
  mutateCommandReceipt(SLACK_PENDING_KIND, row.requestId, (storedRows) => {
    const current = storedRows.flatMap((stored) => {
      const value = parseRow(stored);
      return value ? [value] : [];
    }).find((value) => value.requestId === row.requestId);
    if (!current || current.state !== "pending" || current.expiresAt > now) return null;
    expired = { ...current, state: "expired", expiredAt: now };
    return JSON.stringify(expired);
  }, now);
  return expired;
}

/** Close a pending question when Relay itself records the resolution (the
 * person answered the card in Relay, or the turn ended). A later Slack reply
 * must not deliver an answer to a request that is already settled. */
export function closeSlackPendingQuestion(requestId: string, now = Date.now()): void {
  mutateCommandReceipt(SLACK_PENDING_KIND, requestId, (storedRows) => {
    const current = storedRows.flatMap((stored) => {
      const value = parseRow(stored);
      return value ? [value] : [];
    }).find((value) => value.requestId === requestId);
    if (!current || current.state !== "pending") return null;
    return JSON.stringify({ ...current, state: "consumed", consumedAt: now });
  }, now);
}

/** Atomically consume the oldest active question for this conversation. The
 * receipt re-checks the person, expiry, and ordering inside the same IMMEDIATE
 * transaction, so two replies (or two workers) cannot both answer it. */
export function consumeSlackPendingQuestion(input: {
  teamId: string;
  channelId: string;
  rootTs: string;
  slackUserId: string;
  relayUserId: string;
  now?: number;
}): SlackPendingConsumeResult {
  const now = input.now ?? Date.now();
  const rows = slackPendingForConversation(input.teamId, input.channelId, input.rootTs);
  const oldest = rows.find((row) => active(row, now));

  if (!oldest) {
    const expired = rows.find((row) => row.state === "pending" && row.expiresAt <= now);
    if (expired) {
      const updated = expire(expired, now);
      return updated ? { kind: "expired", pending: updated } : { kind: "none" };
    }
    const consumed = rows.findLast((row) => row.state === "consumed");
    if (consumed) return { kind: "already_consumed", pending: consumed };
    const alreadyExpired = rows.findLast((row) => row.state === "expired");
    return alreadyExpired ? { kind: "expired", pending: alreadyExpired } : { kind: "none" };
  }

  if (oldest.slackUserId !== input.slackUserId) return { kind: "wrong_user", pending: oldest };
  if (oldest.relayUserId !== input.relayUserId) return { kind: "wrong_user", pending: oldest };

  let consumed: SlackPendingQuestion | undefined;
  mutateCommandReceipt(SLACK_PENDING_KIND, oldest.requestId, (storedRows) => {
    const parsed = storedRows.flatMap((stored) => {
      const row = parseRow(stored);
      return row ? [row] : [];
    });
    const current = parsed.find((row) => row.requestId === oldest.requestId);
    if (!current || !active(current, now)) return null;
    if (current.slackUserId !== input.slackUserId || current.relayUserId !== input.relayUserId) return null;
    const older = parsed.some((row) =>
      row.requestId !== current.requestId &&
      row.teamId === current.teamId && row.channelId === current.channelId && row.rootTs === current.rootTs &&
      active(row, now) && row.createdAt < current.createdAt
    );
    if (older) return null;
    consumed = { ...current, state: "consumed", consumedAt: now };
    return JSON.stringify(consumed);
  }, now);
  if (consumed) return { kind: "consumed", pending: consumed };

  const current = readSlackPendingQuestion(oldest.requestId);
  if (current?.state === "consumed") return { kind: "already_consumed", pending: current };
  if (current?.state === "expired") return { kind: "expired", pending: current };
  return current ? { kind: "not_oldest", pending: current } : { kind: "none" };
}
