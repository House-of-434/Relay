import { describe, expect, it } from "vitest";

import { renderProposalCard } from "./slack-proposal-card.ts";
import { settleCardBlocks } from "./slack-card-blocks.ts";
import type { ProposalCardView } from "../shared/proposal-card.ts";

const VIEW: ProposalCardView = {
  kind: "research",
  requestId: "00000000-0000-4000-8000-000000000001",
  title: "Confirm deep research",
  detail: "Fusion energy market map",
  confirmLabel: "Confirm",
  denyLabel: "Cancel",
  tool: "research_start",
};

function actionsOf(blocks: Record<string, unknown>[]): Record<string, unknown> | undefined {
  return blocks.find((block) => block.type === "actions");
}

describe("settleCardBlocks", () => {
  it("drops the buttons and appends the outcome", () => {
    const blocks = settleCardBlocks(renderProposalCard(VIEW).blocks, "Confirmed");
    expect(actionsOf(blocks)).toBeUndefined();
    expect(blocks.at(-1)).toMatchObject({ type: "context", elements: [{ text: "Confirmed" }] });
    expect(blocks).toHaveLength(3);
  });

  it("is idempotent: re-settling replaces its own line instead of stacking", () => {
    const once = settleCardBlocks(renderProposalCard(VIEW).blocks, "Confirmed");
    const twice = settleCardBlocks(once, "Confirmed");
    expect(twice.filter((block) => block.type === "context")).toHaveLength(1);
    expect(twice).toHaveLength(3);
  });

  it("replaces a card settled before the shared block id existed", () => {
    const legacy = [
      { type: "section", text: { type: "mrkdwn", text: "kept" } },
      { type: "context", block_id: "relay.proposal.settled", elements: [{ type: "mrkdwn", text: "Confirmed" }] },
    ];
    const blocks = settleCardBlocks(legacy, "Already confirmed");
    expect(blocks.filter((block) => block.type === "context")).toHaveLength(1);
    expect(blocks.at(-1)).toMatchObject({ elements: [{ text: "Already confirmed" }] });
  });

  it("tolerates missing blocks by falling back to the message text", () => {
    const blocks = settleCardBlocks(undefined, "Already confirmed", "Confirm deep research\n\nPlan text");
    expect(blocks[0]).toMatchObject({ type: "section", text: { text: "Confirm deep research\n\nPlan text" } });
    expect(blocks.at(-1)).toMatchObject({ type: "context", elements: [{ text: "Already confirmed" }] });
  });

  it("tolerates malformed block entries", () => {
    for (const malformed of ["blocks", 42, [null, 7, "x", { type: "actions" }], [{}]]) {
      const blocks = settleCardBlocks(malformed, "Cancelled", "Fallback");
      expect(Array.isArray(blocks)).toBe(true);
      expect(blocks.at(-1)).toMatchObject({ type: "context", elements: [{ text: "Cancelled" }] });
      expect(blocks.some((block) => block.type === "actions")).toBe(false);
      // A malformed payload with no usable block still renders something.
      expect(blocks[0]).toMatchObject({ type: "section" });
    }
  });

  it("keeps usable blocks that arrived beside junk", () => {
    const blocks = settleCardBlocks(
      [null, { type: "section", text: { type: "mrkdwn", text: "kept" } }, { type: "actions" }],
      "Confirmed",
    );
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toMatchObject({ type: "section", text: { text: "kept" } });
  });
});
