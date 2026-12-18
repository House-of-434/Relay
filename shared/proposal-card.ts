/**
 * Proposal cards: the one family of `options` card where the server has
 * already prepared a concrete action and the person is asked to approve or
 * decline it.
 *
 * A proposal card carries exactly:
 *   - `card.proposal` — which kind of proposal it is (below),
 *   - `card.requestId` — the server-side id the resolver keys on,
 *   - two verdict labels, confirm first and cancel second.
 *
 * The resolver behind `requestId` is authoritative and consume-once: the
 * wire never carries a claim, only the decision. Confirming and declining
 * are the only two answers; there is no free text.
 *
 * NOT proposals, and therefore never mirrored to Slack and never executed:
 * provider permission asks (`requestId` + `tool`, no marker), questions
 * (`questionRequest`, answered as text), passive option lists, app-connection
 * cards, peer approvals, and browser takeovers. The explicit marker is what
 * keeps them apart: `requestId` + `tool` alone is not enough.
 *
 * Adding a kind: add it to `ProposalKind`, set `proposal` on the card at the
 * proposal site, and add one case to the resolver that dispatches kinds. No
 * Slack code changes.
 */
import type { OptionCardData } from "./wire.ts";

export type ProposalKind = "research" | "routine" | "connector" | "model";

const PROPOSAL_KINDS: ReadonlySet<string> = new Set(["research", "routine", "connector", "model"] satisfies ProposalKind[]);

export function isProposalKind(value: unknown): value is ProposalKind {
  return typeof value === "string" && PROPOSAL_KINDS.has(value);
}

/** The neutral description of an open proposal card. Slack renders it; the
 * resolver reads only `kind` and `requestId` from it. */
export interface ProposalCardView {
  kind: ProposalKind;
  requestId: string;
  title: string;
  detail: string;
  confirmLabel: string;
  denyLabel: string;
  tool?: string;
}

/** The live proposal a card represents, or undefined when the card is not a
 * proposal, is already settled, or no longer offers a choice. A settled card
 * deliberately returns undefined so a re-render can never re-arm it. */
export function proposalCardView(card: OptionCardData | undefined): ProposalCardView | undefined {
  if (!card || !isProposalKind(card.proposal) || !card.requestId) return undefined;
  if (card.answered || card.dismissed || card.expired) return undefined;
  if (!Array.isArray(card.options) || card.options.length < 2) return undefined;
  const confirmLabel = typeof card.options[0] === "string" ? card.options[0].trim() : "";
  const denyLabel = typeof card.options[1] === "string" ? card.options[1].trim() : "";
  if (!confirmLabel || !denyLabel) return undefined;
  return {
    kind: card.proposal,
    requestId: card.requestId,
    title: card.title,
    detail: card.subtitle,
    confirmLabel,
    denyLabel,
    ...(card.tool ? { tool: card.tool } : {}),
  };
}
