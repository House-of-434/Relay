import { createHash } from "node:crypto";

import { commandReceipt, runCommand } from "./commands.ts";
import type { Store, TaskRecord } from "./store.ts";

export interface SlackOrigin {
  teamId: string;
  channelId: string;
  rootTs: string;
  requestTs: string;
  /** Relay wall-clock time when the Slack request was accepted. This is the
   * cutoff for delegated artifacts; Slack's `requestTs` is only a fallback for
   * origins written before this field existed. */
  requestedAt?: number;
  userId: string;
  email: string;
  slackUserId: string;
}

export const SLACK_THREAD_OWNER_KIND = "slack.thread-owner";

/** One durable owner per Slack channel thread. DMs do not need this record:
 * the DM channel itself belongs to one person. */
export interface SlackThreadOwner {
  teamId: string;
  channelId: string;
  rootTs: string;
  slackUserId: string;
  relayUserId: string;
  createdAt: number;
}

function threadOwnerKey(teamId: string, channelId: string, rootTs: string): string {
  return `${teamId}:${channelId}:${rootTs}`;
}

export function readSlackThreadOwner(
  teamId: string,
  channelId: string,
  rootTs: string,
): SlackThreadOwner | undefined {
  const receipt = commandReceipt<SlackThreadOwner>(
    SLACK_THREAD_OWNER_KIND,
    threadOwnerKey(teamId, channelId, rootTs),
  );
  const owner = receipt?.result;
  if (
    !owner ||
    owner.teamId !== teamId ||
    owner.channelId !== channelId ||
    owner.rootTs !== rootTs ||
    typeof owner.slackUserId !== "string" ||
    typeof owner.relayUserId !== "string" ||
    typeof owner.createdAt !== "number"
  ) return undefined;
  return owner;
}

/** Atomically make one person the owner of a Slack channel thread. A second
 * caller sees the first owner and can only continue as an explicit guest
 * conversation; the owner never changes. */
export function claimSlackThreadOwner(input: {
  teamId: string;
  channelId: string;
  rootTs: string;
  slackUserId: string;
  relayUserId: string;
  now?: () => number;
}): { kind: "claimed" | "existing"; owner: SlackThreadOwner } {
  const { now = Date.now, ...ownerInput } = input;
  let created = false;
  const owner = runCommand<SlackThreadOwner>({
    kind: SLACK_THREAD_OWNER_KIND,
    key: threadOwnerKey(input.teamId, input.channelId, input.rootTs),
  }, () => {
    created = true;
    return { ...ownerInput, createdAt: now() };
  }, now);
  return { kind: created ? "claimed" : "existing", owner };
}

export class RoutedSlackParentError extends Error {
  readonly reason: "different-user" | "missing-parent";

  constructor(reason: "different-user" | "missing-parent") {
    super(reason === "different-user"
      ? "the routed Slack conversation belongs to a different person"
      : "the routed Slack conversation is missing");
    this.name = "RoutedSlackParentError";
    this.reason = reason;
  }
}

function threadIdFromDigest(input: string): string {
  const bytes = createHash("sha1").update(input).digest();
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** Stable Relay thread id for a Slack conversation under one work bot.
 * The bot is part of the identity: the same Slack thread routed to a
 * different bot (the Chief front door replacing Mercury) is a different
 * Relay conversation, with its own transcript — never the old bot's thread
 * stamped onto the new bot. UUIDv5-shaped so a retry or a crash between
 * task creation and the receipt converges. */
export function slackThreadId(teamId: string, channelId: string, rootTs: string, relayUserId: string, workBotId: string): string {
  return threadIdFromDigest(`relay-routed-slack:${teamId}:${channelId}:${rootTs}:${relayUserId}:${workBotId}`);
}

/** The pre-front-door thread id, which named only the Slack conversation
 * and its person. Kept solely so a proposal card posted before receipts
 * existed can still locate the thread it was posted in (see
 * slack-proposal-resolve.ts); new conversations never derive it. */
export function legacySlackThreadId(teamId: string, channelId: string, rootTs: string, relayUserId: string): string {
  return threadIdFromDigest(`relay-routed-slack:${teamId}:${channelId}:${rootTs}:${relayUserId}`);
}

export interface ReserveSlackThreadInput {
  store: Store;
  workBotId: string;
  title: string;
  teamId: string;
  channelId: string;
  rootTs: string;
  requestTs: string;
  userId: string;
  email: string;
  slackUserId: string;
}

/** True only when this Relay user's routed conversation already has a real
 * request in the thread. A task that was created but never received a user
 * message is not enough to skip Slack context. */
export function hasRoutedSlackConversation(input: {
  store: Store;
  workBotId: string;
  teamId: string;
  channelId: string;
  rootTs: string;
  relayUserId: string;
}): boolean {
  const threadId = slackThreadId(input.teamId, input.channelId, input.rootTs, input.relayUserId, input.workBotId);
  const routed = input.store.taskByThread(input.workBotId, threadId)?.slackRouted;
  if (
    !routed ||
    routed.teamId !== input.teamId ||
    routed.channelId !== input.channelId ||
    routed.rootTs !== input.rootTs ||
    routed.userId !== input.relayUserId
  ) return false;
  return input.store.messagesFor(threadId)
    .some((message) => message.role === "user" && message.kind === "text" && Boolean(message.text?.trim()));
}

export function reserveSlackThread(input: ReserveSlackThreadInput): string {
  // The receipt key carries the work bot with the thread id: a retry for the
  // same bot resolves to its original thread, and a receipt written for
  // another bot can never claim this bot's conversation.
  const key = `${input.teamId}:${input.channelId}:${input.rootTs}:${input.userId}:${input.workBotId}`;
  const deterministicThreadId = slackThreadId(input.teamId, input.channelId, input.rootTs, input.userId, input.workBotId);
  const routed: SlackOrigin = {
    teamId: input.teamId,
    channelId: input.channelId,
    rootTs: input.rootTs,
    requestTs: input.requestTs,
    userId: input.userId,
    email: input.email,
    slackUserId: input.slackUserId,
  };

  const { threadId } = runCommand<{ threadId: string }>({ kind: "slack.thread", key }, () => {
    const existing = input.store.taskByThread(input.workBotId, deterministicThreadId);
    if (existing) {
      const current = existing.slackRouted;
      if (!current) {
        input.store.patchTask(input.workBotId, existing.threadId, { slackRouted: routed });
      } else {
        if (current.userId !== input.userId || current.slackUserId !== input.slackUserId) {
          throw new RoutedSlackParentError("different-user");
        }
        input.store.patchTask(input.workBotId, existing.threadId, {
          slackRouted: { ...current, requestTs: input.requestTs },
        });
      }
      return { threadId: existing.threadId };
    }
    const task = input.store.createTask(
      input.workBotId,
      input.title,
      false,
      undefined,
      undefined,
      undefined,
      deterministicThreadId,
    );
    if (!task) throw new Error("could not open the routed Slack conversation");
    input.store.patchTask(input.workBotId, task.threadId, { slackRouted: routed });
    return { threadId: task.threadId };
  });

  const task = input.store.taskByThread(input.workBotId, threadId);
  const current = task?.slackRouted;
  if (!task || !current) throw new RoutedSlackParentError("missing-parent");
  if (current.userId !== input.userId || current.slackUserId !== input.slackUserId) {
    throw new RoutedSlackParentError("different-user");
  }
  if (current.requestTs !== input.requestTs) {
    input.store.patchTask(input.workBotId, threadId, {
      slackRouted: { ...current, requestTs: input.requestTs },
    });
  }
  return threadId;
}

/** Resolve the Slack thread and message that started a turn. Immediate turns
 * key the receipt by the user message; queued turns key it by the durable
 * queue id, retained on the drained transcript line. */
export function resolveSlackOrigin(
  store: Store,
  threadId: string,
  requestMessageId: string | undefined,
): SlackOrigin | undefined {
  if (!requestMessageId) return undefined;
  const direct = commandReceipt<SlackOrigin>("slack.origin", requestMessageId);
  if (direct?.result) return direct.result;
  const source = store.messagesFor(threadId).find((message) => message.id === requestMessageId);
  if (source?.queueId) {
    const queued = commandReceipt<SlackOrigin>("slack.origin", source.queueId);
    if (queued?.result) return queued.result;
  }
  return undefined;
}

export function recordSlackOrigin(key: string, origin: SlackOrigin): void {
  runCommand({ kind: "slack.origin", key }, () => origin);
}

/** The originating Slack request message id for a thread, captured when a
 * delegation or research proposal is CREATED: the newest user message that
 * carries a Slack origin receipt. Captured-then-persisted (never derived
 * at wake time), so a newer Slack message arriving mid-run cannot steal
 * the reply routing. App-originated threads have no receipted message and
 * correctly resolve to undefined — their turns never post to Slack. */
export function originatingSlackRequestId(store: Store, threadId: string): string | undefined {
  const messages = store.activePath(threadId);
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.role !== "user" || message.kind !== "text") continue;
    if (commandReceipt<SlackOrigin>("slack.origin", message.id)?.result) return message.id;
    if (message.queueId && commandReceipt<SlackOrigin>("slack.origin", message.queueId)?.result) return message.id;
  }
  return undefined;
}

export function slackRoutedFor(task: TaskRecord | null | undefined): SlackOrigin | undefined {
  const routed = task?.slackRouted;
  return routed ? { ...routed } : undefined;
}

/** Delegated artifacts are eligible only when their receipt finalized after
 * the Slack request reached Relay. New origins store that accept time. Older
 * receipts fall back to the originating Relay message, then to Slack's own
 * message timestamp. No trustworthy cutoff means no delegated artifacts. */
export function slackArtifactCutoff(
  origin: Pick<SlackOrigin, "requestedAt" | "requestTs">,
  requestMessageAt?: number,
): number | undefined {
  if (typeof origin.requestedAt === "number" && Number.isFinite(origin.requestedAt)) {
    return origin.requestedAt;
  }
  if (typeof requestMessageAt === "number" && Number.isFinite(requestMessageAt)) {
    return requestMessageAt;
  }
  const seconds = Number(origin.requestTs);
  if (Number.isFinite(seconds) && seconds > 0) return Math.floor(seconds * 1_000);
  return undefined;
}
