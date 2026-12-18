import { describe, expect, it } from "vitest";

import type { ProposalCardView } from "../shared/proposal-card.ts";
import {
  PROPOSAL_ACTION_IDS,
  parseProposalAction,
  proposalActionValue,
  renderProposalCard,
} from "./slack-proposal-card.ts";

const VIEW: ProposalCardView = {
  kind: "research",
  requestId: "00000000-0000-4000-8000-000000000001",
  title: "Confirm deep research",
  detail: "Fusion energy market map\n\nCheck filings and compare timelines.",
  confirmLabel: "Confirm",
  denyLabel: "Cancel",
  tool: "research_start",
};

function actionsOf(blocks: Record<string, unknown>[]): Record<string, unknown> | undefined {
  return blocks.find((block) => block.type === "actions");
}

describe("proposal action values", () => {
  it("round-trips both verdicts", () => {
    for (const behavior of ["allow", "deny"] as const) {
      expect(parseProposalAction(PROPOSAL_ACTION_IDS[behavior], proposalActionValue("research", VIEW.requestId, behavior)))
        .toEqual({ kind: "research", requestId: VIEW.requestId, behavior });
    }
    expect(parseProposalAction(PROPOSAL_ACTION_IDS.allow, proposalActionValue("routine", "req-2", "allow")))
      .toEqual({ kind: "routine", requestId: "req-2", behavior: "allow" });
    expect(parseProposalAction(PROPOSAL_ACTION_IDS.allow, proposalActionValue("model", "req-3", "allow")))
      .toEqual({ kind: "model", requestId: "req-3", behavior: "allow" });
  });

  it("rejects anything that is not exactly our action", () => {
    expect(parseProposalAction("other.action", proposalActionValue("research", VIEW.requestId, "allow"))).toBeUndefined();
    expect(parseProposalAction(PROPOSAL_ACTION_IDS.allow, "v2|allow|research|req-1")).toBeUndefined();
    expect(parseProposalAction(PROPOSAL_ACTION_IDS.allow, "v1|maybe|research|req-1")).toBeUndefined();
    expect(parseProposalAction(PROPOSAL_ACTION_IDS.allow, "v1|allow|takeover|req-1")).toBeUndefined();
    expect(parseProposalAction(PROPOSAL_ACTION_IDS.allow, "v1|allow|research|")).toBeUndefined();
    expect(parseProposalAction(PROPOSAL_ACTION_IDS.allow, "v1|allow|research|req-1|extra")).toBeUndefined();
    expect(parseProposalAction(PROPOSAL_ACTION_IDS.allow, undefined)).toBeUndefined();
  });

  it("requires the action id and the value to name the same verdict", () => {
    // A tampered or stale payload cannot turn Cancel into Confirm.
    expect(parseProposalAction(PROPOSAL_ACTION_IDS.deny, proposalActionValue("research", VIEW.requestId, "allow")))
      .toBeUndefined();
    expect(parseProposalAction(PROPOSAL_ACTION_IDS.allow, proposalActionValue("research", VIEW.requestId, "deny")))
      .toBeUndefined();
  });
});

describe("renderProposalCard", () => {
  it("renders a header, the plan, and two labelled buttons", () => {
    const card = renderProposalCard(VIEW);
    expect(card.blocks[0]).toMatchObject({ type: "header", text: { type: "plain_text", text: "Confirm deep research" } });
    expect(card.blocks[1]).toMatchObject({ type: "section" });
    const actions = actionsOf(card.blocks);
    expect(actions?.elements).toHaveLength(2);
    expect(actions?.elements).toMatchObject([
      { action_id: PROPOSAL_ACTION_IDS.allow, style: "primary", text: { text: "Confirm" } },
      { action_id: PROPOSAL_ACTION_IDS.deny, style: "danger", text: { text: "Cancel" } },
    ]);
    expect(card.fallbackText).toContain("Fusion energy market map");
  });

  it("renders the settled card without buttons", () => {
    const card = renderProposalCard(VIEW, "Confirmed");
    expect(actionsOf(card.blocks)).toBeUndefined();
    expect(card.blocks.at(-1)).toMatchObject({ type: "context", elements: [{ text: "Confirmed" }] });
  });

  it("keeps an oversized plan inside Slack's section cap", () => {
    const card = renderProposalCard({ ...VIEW, detail: "x".repeat(5_000) });
    const section = card.blocks[1] as { text: { text: string } };
    expect(section.text.text.length).toBeLessThanOrEqual(2_900);
  });
});
