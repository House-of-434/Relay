import { describe, expect, it } from "vitest";

import { proposalCardView } from "./proposal-card.ts";
import type { OptionCardData } from "./wire.ts";

function card(overrides: Partial<OptionCardData> = {}): OptionCardData {
  return {
    title: "Confirm deep research",
    subtitle: "Fusion energy market map\n\nCheck filings, compare timelines.",
    options: ["Confirm", "Cancel"],
    requestId: "req-1",
    proposal: "research",
    tool: "research_start",
    ...overrides,
  };
}

describe("proposalCardView", () => {
  it("describes a live research proposal", () => {
    expect(proposalCardView(card())).toEqual({
      kind: "research",
      requestId: "req-1",
      title: "Confirm deep research",
      detail: "Fusion energy market map\n\nCheck filings, compare timelines.",
      confirmLabel: "Confirm",
      denyLabel: "Cancel",
      tool: "research_start",
    });
  });

  it("keeps the card's own verdict labels", () => {
    expect(proposalCardView(card({ proposal: "routine", options: ["Schedule", "Not now"] })))
      .toMatchObject({ kind: "routine", confirmLabel: "Schedule", denyLabel: "Not now" });
  });

  it("describes a default-model change proposal", () => {
    expect(proposalCardView(card({
      proposal: "model",
      title: "Change @Scout's default engine/model?",
      options: ["Confirm", "Cancel"],
      tool: "update_model",
    }))).toMatchObject({ kind: "model", tool: "update_model", confirmLabel: "Confirm", denyLabel: "Cancel" });
  });

  it("describes a connector action (calendar invitation)", () => {
    expect(proposalCardView(card({
      proposal: "connector",
      title: "Create the invitation",
      options: ["Confirm", "Cancel"],
      tool: "calendar_create_event",
    }))).toMatchObject({ kind: "connector", tool: "calendar_create_event", confirmLabel: "Confirm" });
  });

  it("never treats a permission ask as a proposal", () => {
    // The shape a permission card has: requestId + tool, no marker.
    expect(proposalCardView({ title: "Run a command", subtitle: "", options: ["Allow once", "Deny"], requestId: "p-1", tool: "Bash" }))
      .toBeUndefined();
  });

  it("never treats a question as a proposal", () => {
    expect(proposalCardView(card({
      proposal: undefined,
      requestId: undefined,
      questionRequest: { version: 1, questions: [{ question: "Which model?", options: [] }] },
    }))).toBeUndefined();
  });

  it("ignores a card that is already settled", () => {
    expect(proposalCardView(card({ answered: "allow" }))).toBeUndefined();
    expect(proposalCardView(card({ dismissed: true }))).toBeUndefined();
    expect(proposalCardView(card({ expired: true }))).toBeUndefined();
  });

  it("requires a real choice", () => {
    expect(proposalCardView(card({ options: ["Confirm"] }))).toBeUndefined();
    expect(proposalCardView(card({ options: ["Confirm", "  "] }))).toBeUndefined();
    expect(proposalCardView(card({ requestId: undefined }))).toBeUndefined();
  });

  it("rejects an unknown kind", () => {
    expect(proposalCardView(card({ proposal: "takeover" as never }))).toBeUndefined();
  });
});
