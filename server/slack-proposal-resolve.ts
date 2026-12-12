/**
 * Resolution of a Slack proposal card.
 *
 * The only path from a Slack button to a decision. It is deliberately one
 * function, and it is deliberately synchronous from the ownership checks to
 * the resolver call: no `await` may be introduced between reading the card
 * and claiming it.
 *
 * Consume-once, explicitly:
 *   - The conversation the card belongs to is read from the mirror receipt
 *     written when the card was posted (a teammate's proposal lives in the
 *     teammate's thread, not the Slack-routed one). Without a receipt the
 *     Slack root is resolved the old way. Nothing on the wire names a thread
 *     or an owner.
 *   - The receipt must match the click's workspace, conversation, root and
 *     person, or the click is refused.
 *   - The card must still be open (`proposalCardView` returns undefined for
 *     an answered, dismissed or expired one). A repeat click therefore
 *     reports the recorded verdict and never reaches the resolver.
 *   - The resolver behind `requestId` is the actual claim: research claims
 *     `researchJobs.start` (confirmed -> running, returns the claim exactly
 *     once) and routines claim through `routineRequests.resolve`, which
 *     checks `card.answered` before applying. Node runs one turn at a time,
 *     so the first click has claimed before the second one is read.
 */
import { proposalCardView, type ProposalKind } from "../shared/proposal-card.ts";
import type { OptionCardData } from "../shared/wire.ts";
import { legacySlackThreadId, type SlackOrigin } from "./slack-routed.ts";
import type { SlackProposalReceipt } from "./slack-proposal-receipts.ts";

/** What a proposal resolver reports once it has claimed (or refused) the
 * request. Implementations must claim before they yield. */
export type ProposalResolution =
  | { state: "resolved"; verdict: "applied" | "denied" | "already"; label?: string }
  | { state: "unavailable"; reason: "gone" | "invalid" | "failed" | "not_found"; label?: string };

export interface SlackProposalDecision {
  kind: ProposalKind;
  requestId: string;
  behavior: "allow" | "deny";
  teamId: string;
  channelId: string;
  rootTs: string;
  slackUserId: string;
  relayUserId: string;
}

export interface SlackProposalResolutionDeps {
  botByThread(threadId: string): { id: string; name: string } | undefined;
  slackRouted(botId: string, threadId: string): SlackOrigin | undefined;
  /** Where the card was mirrored. Undefined for a card posted before the
   * receipt existed (or one whose receipt aged out). */
  proposalFor(kind: ProposalKind, requestId: string): SlackProposalReceipt | undefined;
  cardFor(threadId: string, requestId: string, kind: ProposalKind): OptionCardData | undefined;
  /** Claim the proposal. Must not await before claiming. `actorUserId` is the
   * verified person behind the click, for resolvers that act as them. */
  resolve(input: {
    kind: ProposalKind;
    threadId: string;
    botId: string;
    botName?: string;
    requestId: string;
    behavior: "allow" | "deny";
    actorUserId: string;
  }): Promise<ProposalResolution>;
  /** Best effort: record that the card is no longer answerable. */
  settleProposal?(kind: ProposalKind, requestId: string, outcome: string): void;
}

/** What the settled Slack card says. Best effort on the Slack side, but the
 * outcome here is the truth the server already acted on. */
export interface SlackProposalOutcome {
  state: "resolved" | "forbidden" | "unavailable";
  label: string;
}

const FORBIDDEN = "Only the person who made this request can decide it.";
const NO_LONGER_OPEN = "This proposal is no longer open.";

function receiptMatches(receipt: SlackProposalReceipt, decision: SlackProposalDecision): boolean {
  return receipt.kind === decision.kind &&
    receipt.requestId === decision.requestId &&
    receipt.teamId === decision.teamId &&
    receipt.channelId === decision.channelId &&
    receipt.rootTs === decision.rootTs &&
    receipt.slackUserId === decision.slackUserId &&
    receipt.relayUserId === decision.relayUserId;
}

/** The Slack conversation the click belongs to, and the bot that owns the
 * thread the card is in. */
function locate(
  decision: SlackProposalDecision,
  deps: SlackProposalResolutionDeps,
): { ok: true; threadId: string; bot: { id: string; name: string } } | { ok: false; outcome: SlackProposalOutcome } {
  const receipt = deps.proposalFor(decision.kind, decision.requestId);
  if (receipt) {
    if (!receiptMatches(receipt, decision)) return { ok: false, outcome: { state: "forbidden", label: FORBIDDEN } };
    const bot = deps.botByThread(receipt.threadId);
    if (!bot || bot.id !== receipt.botId) return { ok: false, outcome: { state: "unavailable", label: NO_LONGER_OPEN } };
    return { ok: true, threadId: receipt.threadId, bot };
  }

  // No receipt (an older card): the card was posted in the Slack-routed
  // conversation itself, under the pre-front-door thread id that named no
  // bot. The bot is then whatever owns that thread, rechecked below.
  const threadId = legacySlackThreadId(decision.teamId, decision.channelId, decision.rootTs, decision.relayUserId);
  const bot = deps.botByThread(threadId);
  if (!bot) return { ok: false, outcome: { state: "forbidden", label: FORBIDDEN } };
  const routed = deps.slackRouted(bot.id, threadId);
  if (
    !routed ||
    routed.teamId !== decision.teamId ||
    routed.channelId !== decision.channelId ||
    routed.rootTs !== decision.rootTs ||
    routed.userId !== decision.relayUserId ||
    routed.slackUserId !== decision.slackUserId
  ) {
    return { ok: false, outcome: { state: "forbidden", label: FORBIDDEN } };
  }
  return { ok: true, threadId, bot };
}

export async function resolveSlackProposal(
  decision: SlackProposalDecision,
  deps: SlackProposalResolutionDeps,
): Promise<SlackProposalOutcome> {
  const located = locate(decision, deps);
  if (!located.ok) return located.outcome;
  const { threadId, bot } = located;

  const card = deps.cardFor(threadId, decision.requestId, decision.kind);
  if (!card) return { state: "unavailable", label: NO_LONGER_OPEN };
  const view = proposalCardView(card);
  if (!view) {
    // Already settled: say what was decided instead of calling the resolver
    // again. A repeat click can never re-run an approved action.
    const answered = card.answered;
    return {
      state: "resolved",
      label: answered === "allow" ? "Already confirmed" : answered === "deny" ? "Already cancelled" : "Already answered",
    };
  }

  // No await above this line, and none inside deps.resolve before it claims.
  const resolution = await deps.resolve({
    kind: decision.kind,
    threadId,
    botId: bot.id,
    ...(bot.name ? { botName: bot.name } : {}),
    requestId: decision.requestId,
    behavior: decision.behavior,
    actorUserId: decision.relayUserId,
  });

  if (resolution.state === "resolved") {
    const label = resolution.label ?? (resolution.verdict === "denied"
      ? "Cancelled"
      : resolution.verdict === "already"
        ? "Already decided"
        : "Confirmed");
    try {
      deps.settleProposal?.(decision.kind, decision.requestId, label);
    } catch {
      // The decision stands; the receipt is bookkeeping.
    }
    return { state: "resolved", label };
  }
  return { state: "unavailable", label: resolution.label ?? NO_LONGER_OPEN };
}
