import type { ArtifactAttachmentRef } from "./mail-attachments.ts";
import { artifactCandidatesSince } from "./mail-attachments.ts";
import type { Store, TaskRecord } from "./store.ts";

/**
 * Returning a finished deep-research result to the conversation that asked
 * for it. Confirming a card opens a self-opened execution thread — no
 * RoomHandoff node, so the delegation report/wake machinery never fires
 * for it and the report would sit unseen in that thread. This module is
 * the missing return leg, built from the same pieces a delegated result
 * uses (peer message in the source thread + wakeDelegationSource):
 *
 * - The route is captured durably on the execution task's `openedBy`
 *   (`sourceThreadId`/`sourceBotId`), copied from the job at confirm time.
 * - `researchOutcomeFromTask` decides success/failure from the last
 *   turn-terminal reply (`turnTerminal` + the fold's durable
 *   `turnSucceeded` patch) — the same decision for the queue-cancel hook
 *   and the boot sweep, so a success followed by a cancelled follow-up
 *   still relays the report.
 * - `relayResearchResult` appends idempotently (stable `sendId` key),
 *   wakes the source owner through the normal delegation wake (which
 *   parks durably when the source thread is busy), then clears the route
 *   so it relays exactly once.
 */

export type ResearchOutcome =
  | { ok: true; text: string; attachments: ArtifactAttachmentRef[] }
  | { ok: false; reason: string };

export interface ResearchRelayDeps {
  store: Store;
  /** Wake the source conversation's bot, Relay-delegation style. The
   * requestMessageId is the originating Slack request captured at
   * proposal creation — threaded through parked/boot-replayed wakes so
   * the wake turn's reply posts to Slack. */
  wake: (sourceBotId: string, sourceThreadId: string, targetName: string, failureReason?: string, requestMessageId?: string) => void;
  /** The source conversation is gone: buzz the person instead. */
  notifyGone: (botId: string, threadId: string, outcome: ResearchOutcome) => void;
  /** Record the delegation receipt carrying the run's artifacts, so the
   * wake turn's reply delivers them exactly like a delegated result.
   * Called before the wake, even when the relayed message already exists. */
  recordReceipt?: (receipt: {
    id: string;
    sourceThreadId: string;
    toBotId: string;
    toBotName: string;
    status: "done";
    result: string;
    attachments: ArtifactAttachmentRef[];
  }) => void;
}

/** Signals, all keyed by the EXECUTION thread, that more of this run is
 * still coming — relaying now would report an intermediate state. A wake
 * parked on some other thread (the source's, say) is not a signal. */
export interface ResearchWorkComingSignals {
  queued: boolean;
  watchTargetsExecution: boolean;
  wakeTargetsExecution: boolean;
}

export function researchWorkComing(signals: ResearchWorkComingSignals): boolean {
  return signals.queued || signals.watchTargetsExecution || signals.wakeTargetsExecution;
}

/** Decide the run's outcome from its last turn-terminal reply: success
 * only when that reply is marked `turnSucceeded`, failure when it is
 * marked failed, never-completed when there is no terminal reply at all.
 * Interim bot text never counts — only the terminal reply does. */
export function researchOutcomeFromTask(
  store: Store,
  threadId: string,
  attachmentsDir: string,
): ResearchOutcome & { hasTerminal: boolean } {
  const path = store.activePath(threadId);
  const terminal = [...path].reverse()
    .find((message) => message.role === "bot" && message.kind === "text" && message.turnTerminal);
  if (terminal?.turnSucceeded === true && terminal.text) {
    // Artifacts ride from the whole run, not just the final turn: a report
    // attached before the closing answer turn still belongs to the result.
    const opening = path.find((message) => message.role === "user" && message.kind === "text");
    const attachments = artifactCandidatesSince(path, opening?.at ?? 0, attachmentsDir);
    return { ok: true, text: terminal.text, attachments, hasTerminal: true };
  }
  if (terminal) {
    return { ok: false, reason: "the research run ended without a result", hasTerminal: true };
  }
  return { ok: false, reason: "the research run never completed", hasTerminal: false };
}

/** The confirmation record written into the asking conversation when the
 * person confirms a card: a `text` message, because activity chips are not
 * read as context. Without it a later wake reads the report as work the
 * person never authorised. */
export function researchConfirmationText(title: string): string {
  return `[Deep research confirmed by the person: "${title.trim() || "deep research"}". The investigation is running; its cited report will be delivered here when it finishes.]`;
}

/** Stable at-most-once key for the relayed message, from the execution
 * task id: a crash between append and clear re-enters here, finds the
 * message, and skips the append while still waking and clearing. */
export function researchRelayKey(executionThreadId: string): string {
  return `research-relay:${executionThreadId}`;
}

/**
 * Relay one finished research run back to its source conversation.
 * Returns true when a relay happened (or was completed idempotently).
 * No-op when the task carries no route — every ordinary self-opened
 * thread, and every run already relayed.
 */
export function relayResearchResult(
  deps: ResearchRelayDeps,
  task: TaskRecord,
  outcome: ResearchOutcome,
): boolean {
  const { store } = deps;
  const openedBy = task.openedBy;
  const sourceThreadId = openedBy?.sourceThreadId;
  if (!sourceThreadId) return false;
  const bot = store.botByThread(task.threadId);
  if (!bot) return false;
  const clearRoute = () => {
    // openedBy is not a patchable task field; setTaskOpenedBy is the
    // server-only stamper for exactly this record.
    store.setTaskOpenedBy(bot.id, task.threadId, {
      ...openedBy, sourceThreadId: undefined, sourceBotId: undefined, sourceRequestId: undefined,
    });
  };
  // Record the artifact receipt before anything else, even when the
  // relayed message already exists (crash between append and clear): the
  // wake turn's reply collects delegated artifacts from it, exactly like
  // a delegated result — the file rides along without the model having
  // to attach it from the wrong workspace.
  if (outcome.ok && outcome.attachments.length > 0) {
    deps.recordReceipt?.({
      id: `research:${task.threadId}`,
      sourceThreadId,
      toBotId: bot.id,
      toBotName: bot.name,
      status: "done",
      result: outcome.text,
      attachments: outcome.attachments,
    });
  }
  const sourceBot = (openedBy.sourceBotId ? store.bot(openedBy.sourceBotId) : undefined) ??
    store.botByThread(sourceThreadId);
  const sourceTask = sourceBot ? store.taskByThread(sourceBot.id, sourceThreadId) : undefined;
  if (!sourceBot || !sourceTask) {
    deps.notifyGone(bot.id, task.threadId, outcome);
    clearRoute();
    return true;
  }
  const key = researchRelayKey(task.threadId);
  const alreadyAppended = store.messagesFor(sourceThreadId)
    .some((message) => message.sendId === key);
  if (!alreadyAppended) {
    store.appendMessage(sourceThreadId, {
      role: "bot",
      kind: "text",
      text: outcome.ok ? outcome.text : `The deep research "${task.title}" did not finish: ${outcome.reason}`,
      from: { botId: bot.id, name: bot.name, color: bot.color },
      ...(outcome.ok && outcome.attachments.length > 0
        ? { attachments: outcome.attachments.map((attachment) => ({
            kind: attachment.kind, path: attachment.path, mime: attachment.mimeType, name: attachment.filename,
          })) }
        : {}),
      sendId: key,
    });
  }
  store.patchTask(sourceBot.id, sourceThreadId, { unread: true });
  deps.wake(sourceBot.id, sourceThreadId, bot.name, outcome.ok ? undefined : outcome.reason, openedBy.sourceRequestId);
  clearRoute();
  return true;
}
