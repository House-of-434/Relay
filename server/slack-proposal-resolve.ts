/**
 * Resolution of a Slack proposal card.
 *
 * The only path from a Slack button to a decision. It is deliberately one
 * function, and it is deliberately synchronous from the ownership checks to
 * the resolver call: no `await` may be introduced between reading the card
 * and claiming it.
 *
 * Consume-once, explicitly:
 *   - The routed conversation and the live card are re-derived server-side
 *     from `team/channel/root` and the clicker's Relay identity. Nothing on
 *     the wire names a thread or an owner.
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
import { slackThreadId, type SlackOrigin } from "./slack-routed.ts";

/** What a proposal resolver reports once it has claimed (or refused) the
 * request. Implementations must claim before they yield. */
export type ProposalResolution =
  | { state: "resolved"; verdict: "applied" | "denied" | "already" }
  | { state: "unavailable"; reason: "gone" | "invalid" | "failed" | "not_found" };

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
  cardFor(threadId: string, requestId: string, kind: ProposalKind): OptionCardData | undefined;
  /** Claim the proposal. Must not await before claiming. */
  resolve(input: {
    kind: ProposalKind;
    threadId: string;
    botId: string;
    botName?: string;
    requestId: string;
    behavior: "allow" | "deny";
  }): Promise<ProposalResolution>;
}

/** What the settled Slack card says. Best effort on the Slack side, but the
 * outcome here is the truth the server already acted on. */
export interface SlackProposalOutcome {
  state: "resolved" | "forbidden" | "unavailable";
  label: string;
}

const FORBIDDEN = "Only the person who made this request can decide it.";
const NO_LONGER_OPEN = "This proposal is no longer open.";

export async function resolveSlackProposal(
  decision: SlackProposalDecision,
  deps: SlackProposalResolutionDeps,
): Promise<SlackProposalOutcome> {
  const threadId = slackThreadId(decision.teamId, decision.channelId, decision.rootTs, decision.relayUserId);
  const bot = deps.botByThread(threadId);
  if (!bot) return { state: "forbidden", label: FORBIDDEN };
  const routed = deps.slackRouted(bot.id, threadId);
  if (
    !routed ||
    routed.teamId !== decision.teamId ||
    routed.channelId !== decision.channelId ||
    routed.rootTs !== decision.rootTs ||
    routed.userId !== decision.relayUserId ||
    routed.slackUserId !== decision.slackUserId
  ) {
    return { state: "forbidden", label: FORBIDDEN };
  }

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
  });

  if (resolution.state === "resolved") {
    return {
      state: "resolved",
      label: resolution.verdict === "denied"
        ? "Cancelled"
        : resolution.verdict === "already"
          ? "Already decided"
          : "Confirmed",
    };
  }
  return { state: "unavailable", label: NO_LONGER_OPEN };
}
