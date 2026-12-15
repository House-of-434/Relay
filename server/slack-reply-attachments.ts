import { extensionForMime } from "./attachments.ts";
import { artifactCandidatesForTurn } from "./mail-attachments.ts";
import type { DelegationReceipt } from "./delegations.ts";
import { receiptsForSourceThread } from "./delegations.ts";
import type { Store } from "./store.ts";
import type { SlackOrigin } from "./slack-routed.ts";
import { slackArtifactCutoff } from "./slack-routed.ts";

/**
 * What a Slack reply carries as files: artifacts from the settled turn
 * itself, plus delegated artifacts finalized after the Slack request.
 * Extracted from the fold so the two things that actually went wrong can be
 * tested directly: a replayed/resumed reply re-uploading a file already
 * delivered for the same request, and an attachment-bearing turn being
 * suppressed because a side delegation was still outstanding.
 */

export type SlackReplyAttachment = {
  kind: "image" | "file" | "audio";
  path: string;
  name: string;
  mime: string;
  source:
    | { kind: "parent" }
    | { kind: "delegation"; delegationId: string; botId?: string; botName?: string };
};

export interface SlackReplyAttachmentInput {
  store: Store;
  threadId: string;
  turnId: string;
  terminal: { requestMessageId?: string } | null;
  origin: Pick<SlackOrigin, "requestedAt" | "requestTs">;
  attachmentsDir: string;
  /** Enqueue time of the newest reply already sent for this Slack thread.
   * Receipts finalized before it were delivered by that reply (or an
   * earlier one) and must not ride a resume turn as a second upload. */
  deliveredBefore?: number;
}

/** The cutoff a delegated artifact must postdate to ride this reply. */
export function slackReplyCutoff(
  input: Pick<SlackReplyAttachmentInput, "store" | "threadId" | "terminal" | "origin" | "deliveredBefore">,
): number | undefined {
  const requestMessageId = input.terminal?.requestMessageId;
  const requestMessageAt = requestMessageId
    ? input.store.messagesFor(input.threadId).find((message) => message.id === requestMessageId)?.at
    : undefined;
  const cutoff = slackArtifactCutoff(input.origin, requestMessageAt);
  if (cutoff === undefined) return input.deliveredBefore;
  return input.deliveredBefore === undefined ? cutoff : Math.max(cutoff, input.deliveredBefore);
}

export function slackReplyAttachments(input: SlackReplyAttachmentInput): SlackReplyAttachment[] {
  const parent: SlackReplyAttachment[] =
    artifactCandidatesForTurn(input.store.messagesFor(input.threadId), input.turnId, input.attachmentsDir)
      .map((attachment) => ({
        kind: attachment.kind,
        path: attachment.path,
        name: attachment.filename,
        mime: attachment.mimeType,
        source: { kind: "parent" } as const,
      }));
  const cutoff = slackReplyCutoff(input);
  if (cutoff === undefined) return parent;
  const delegated = receiptsForSourceThread(input.threadId, cutoff).flatMap((receipt: DelegationReceipt) =>
    (receipt.attachments ?? []).map((ref) => ({
      kind: ref.kind ?? (extensionForMime(ref.mimeType) ? "image" as const : "file" as const),
      path: ref.path,
      name: ref.filename,
      mime: ref.mimeType,
      source: {
        kind: "delegation" as const,
        delegationId: receipt.id,
        ...(receipt.toBotId ? { botId: receipt.toBotId } : {}),
        ...(receipt.toBotName ? { botName: receipt.toBotName } : {}),
      },
    })));
  return [...parent, ...delegated];
}

/** Post the settled turn when it is the final one — or whenever it produced
 * files: a side delegation must not swallow the deliverable, and the resume
 * turn will post separately. */
export function shouldMirrorSlackReply(input: {
  awaitingTeammates: boolean;
  attachmentCount: number;
}): boolean {
  return !input.awaitingTeammates || input.attachmentCount > 0;
}
