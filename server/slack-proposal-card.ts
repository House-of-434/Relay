/**
 * Proposal cards on the Slack surface.
 *
 * A proposal card is the one kind of card Relay puts in Slack with working
 * buttons. Model-authored OpenUI cards stay display-only (see
 * slack-openui.ts); these blocks are server-authored from the neutral
 * ProposalCardView and never carry model text.
 *
 * The action value is self-describing (`v1|<verdict>|<kind>|<requestId>`), so
 * a click is routed without trusting the message it came from. The requestId
 * is the only claim: the resolver behind it is consume-once server-side.
 */
import { isProposalKind, type ProposalCardView, type ProposalKind } from "../shared/proposal-card.ts";
import { toSlackMarkdown } from "./slack-markdown.ts";

/** One action id per verdict. Slack requires action ids to be unique within
 * an actions block, so confirm and cancel cannot share one. The verdict also
 * rides the value; a click whose action id and value disagree is rejected. */
export const PROPOSAL_ACTION_IDS = {
  allow: "relay.proposal.confirm",
  deny: "relay.proposal.cancel",
} as const;

const ACTION_VERSION = "v1";
const DETAIL_MAX = 2_900;
const HEADER_MAX = 150;
const BUTTON_MAX = 75;
/** Marks the context block a settled card appends, so a re-settle replaces
 * it instead of stacking a second outcome line. */
const SETTLED_BLOCK_ID = "relay.proposal.settled";

export type ProposalVerdict = keyof typeof PROPOSAL_ACTION_IDS;

export interface ProposalTarget {
  kind: ProposalKind;
  requestId: string;
  behavior: ProposalVerdict;
}

export interface SlackProposalCard {
  blocks: Record<string, unknown>[];
  fallbackText: string;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function clipped(value: string, max: number): string {
  const text = value.trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

function section(text: string): Record<string, unknown> {
  return { type: "section", text: { type: "mrkdwn", text } };
}

function context(text: string): Record<string, unknown> {
  return { type: "context", block_id: SETTLED_BLOCK_ID, elements: [{ type: "mrkdwn", text }] };
}

/** The value a button carries. Everything the click needs is inside it, so a
 * stale or replayed payload cannot name a different proposal than it shows. */
export function proposalActionValue(kind: ProposalKind, requestId: string, behavior: ProposalVerdict): string {
  return [ACTION_VERSION, behavior, kind, requestId].join("|");
}

/** Decode a clicked button. Anything that is not exactly one of our actions
 * is ignored — never guessed at. The action id names the verdict, and the
 * value must agree with it. */
export function parseProposalAction(actionId: unknown, value: unknown): ProposalTarget | undefined {
  const actionBehavior = actionId === PROPOSAL_ACTION_IDS.allow
    ? "allow"
    : actionId === PROPOSAL_ACTION_IDS.deny
      ? "deny"
      : undefined;
  if (!actionBehavior || typeof value !== "string") return undefined;
  const parts = value.split("|");
  if (parts.length !== 4) return undefined;
  const [version, behavior, kind, requestId] = parts as [string, string, string, string];
  if (version !== ACTION_VERSION) return undefined;
  if (behavior !== actionBehavior) return undefined;
  if (!isProposalKind(kind)) return undefined;
  if (!requestId || requestId.length > 128 || requestId.includes("|")) return undefined;
  return { kind, requestId, behavior: actionBehavior };
}

/** The card as it is posted. `settled` renders the same card with its buttons
 * removed and the outcome line added. */
export function renderProposalCard(view: ProposalCardView, settled?: string): SlackProposalCard {
  const detail = toSlackMarkdown(view.detail).trim();
  const blocks: Record<string, unknown>[] = [
    {
      type: "header",
      text: { type: "plain_text", text: clipped(view.title, HEADER_MAX) || "Relay needs your decision", emoji: false },
    },
    section(clipped(detail, DETAIL_MAX) || "Relay is waiting on your decision."),
  ];
  if (settled === undefined) {
    blocks.push({
      type: "actions",
      block_id: "relay.proposal.actions",
      elements: [
        {
          type: "button",
          action_id: PROPOSAL_ACTION_IDS.allow,
          style: "primary",
          text: { type: "plain_text", text: clipped(view.confirmLabel, BUTTON_MAX), emoji: false },
          value: proposalActionValue(view.kind, view.requestId, "allow"),
        },
        {
          type: "button",
          action_id: PROPOSAL_ACTION_IDS.deny,
          style: "danger",
          text: { type: "plain_text", text: clipped(view.denyLabel, BUTTON_MAX), emoji: false },
          value: proposalActionValue(view.kind, view.requestId, "deny"),
        },
      ],
    });
  } else {
    blocks.push(context(settled));
  }
  return { blocks, fallbackText: `${view.title}\n\n${view.detail}`.trim() };
}

/**
 * The clicked message with its buttons retired and an outcome line.
 *
 * Best effort by construction: the blocks come from Slack's own payload and
 * may be absent, truncated, or malformed. Anything that is not a usable block
 * is dropped; an unreadable card falls back to its text. Re-settling the same
 * card is idempotent — the previous outcome line is replaced, never stacked.
 */
export function settleProposalBlocks(
  blocks: unknown,
  label: string,
  fallbackText?: string,
): Record<string, unknown>[] {
  const kept: Record<string, unknown>[] = [];
  if (Array.isArray(blocks)) {
    for (const entry of blocks) {
      const block = record(entry);
      if (!block || typeof block.type !== "string" || !block.type) continue;
      if (block.block_id === SETTLED_BLOCK_ID) continue;
      if (block.type === "actions") continue;
      kept.push(block);
    }
  }
  if (kept.length === 0) {
    const text = (fallbackText ?? "").trim();
    kept.push(section(text ? clipped(toSlackMarkdown(text), DETAIL_MAX) : "This proposal is settled."));
  }
  kept.push(context(label));
  return kept;
}
