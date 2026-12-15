import { describe, expect, it, vi } from "vitest";

import { resolveSlackProposal, type ProposalResolution, type SlackProposalResolutionDeps } from "./slack-proposal-resolve.ts";
import type { SlackProposalReceipt } from "./slack-proposal-receipts.ts";
import type { SlackOrigin } from "./slack-routed.ts";
import type { OptionCardData } from "../shared/wire.ts";

const OWNER = "22222222-2222-4222-8222-222222222222";
const OTHER = "33333333-3333-4333-8333-333333333333";
const ORIGIN: SlackOrigin = {
  teamId: "T1",
  channelId: "C1",
  rootTs: "100.1",
  requestTs: "100.1",
  userId: OWNER,
  email: "bob@example.test",
  slackUserId: "U1",
};
// The mirror receipt names the thread the card lives in.
const THREAD = "thread-1";

function proposalCard(overrides: Partial<OptionCardData> = {}): OptionCardData {
  return {
    title: "Confirm deep research",
    subtitle: "Plan",
    options: ["Confirm", "Cancel"],
    requestId: "req-1",
    proposal: "research",
    tool: "research_start",
    ...overrides,
  };
}

function decision(overrides: Partial<Parameters<typeof resolveSlackProposal>[0]> = {}) {
  return {
    kind: "research" as const,
    requestId: "req-1",
    behavior: "allow" as const,
    teamId: ORIGIN.teamId,
    channelId: ORIGIN.channelId,
    rootTs: ORIGIN.rootTs,
    slackUserId: "U1",
    relayUserId: OWNER,
    ...overrides,
  };
}

function makeDeps(overrides: Partial<SlackProposalResolutionDeps> & {
  card?: OptionCardData | undefined;
  resolution?: ProposalResolution;
  receipt?: SlackProposalReceipt;
} = {}) {
  const resolve = vi.fn(async () => overrides.resolution ?? { state: "resolved" as const, verdict: "applied" as const });
  const settleProposal = vi.fn();
  const receipt: SlackProposalReceipt = {
    kind: "research",
    requestId: "req-1",
    threadId: THREAD,
    botId: "bot-1",
    teamId: ORIGIN.teamId,
    channelId: ORIGIN.channelId,
    rootTs: ORIGIN.rootTs,
    slackUserId: "U1",
    relayUserId: OWNER,
    createdAt: 1,
  };
  const deps: SlackProposalResolutionDeps = {
    botByThread: () => ({ id: "bot-1", name: "Scout" }),
    proposalFor: () => overrides.receipt ?? receipt,
    cardFor: () => ("card" in overrides ? overrides.card : proposalCard()),
    resolve,
    settleProposal,
    ...overrides,
  };
  return { deps, resolve, settleProposal };
}

describe("resolveSlackProposal", () => {
  it("claims through the resolver and reports the outcome", async () => {
    const { deps, resolve, settleProposal } = makeDeps();
    const outcome = await resolveSlackProposal(decision(), deps);
    expect(outcome).toEqual({ state: "resolved", label: "Confirmed" });
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenCalledWith({
      kind: "research",
      threadId: THREAD,
      botId: "bot-1",
      botName: "Scout",
      requestId: "req-1",
      behavior: "allow",
      actorUserId: OWNER,
    });
    expect(settleProposal).toHaveBeenCalledWith("research", "req-1", "Confirmed");
  });

  it("maps a decline to a cancelled card", async () => {
    const { deps } = makeDeps({ resolution: { state: "resolved", verdict: "denied" } });
    expect(await resolveSlackProposal(decision({ behavior: "deny" }), deps))
      .toEqual({ state: "resolved", label: "Cancelled" });
  });

  it("refuses a click from someone else without claiming anything", async () => {
    const { deps, resolve } = makeDeps();
    expect(await resolveSlackProposal(decision({ slackUserId: "U2", relayUserId: OTHER }), deps))
      .toEqual({ state: "forbidden", label: "Only the person who made this request can decide it." });
    expect(resolve).not.toHaveBeenCalled();
  });

  it("reports a receipt whose thread has no bot as no longer open", async () => {
    const { deps, resolve } = makeDeps({ botByThread: () => undefined });
    expect(await resolveSlackProposal(decision(), deps))
      .toEqual({ state: "unavailable", label: "This proposal is no longer open." });
    expect(resolve).not.toHaveBeenCalled();
  });

  it("reports a card with no receipt as no longer open", async () => {
    const { deps, resolve } = makeDeps({ proposalFor: () => undefined });
    expect(await resolveSlackProposal(decision(), deps))
      .toEqual({ state: "unavailable", label: "This proposal is no longer open." });
    expect(resolve).not.toHaveBeenCalled();
  });

  it("follows the mirror receipt to the teammate's thread", async () => {
    const receipt: SlackProposalReceipt = {
      kind: "research",
      requestId: "req-1",
      threadId: "scout-thread",
      botId: "bot-scout",
      teamId: ORIGIN.teamId,
      channelId: ORIGIN.channelId,
      rootTs: ORIGIN.rootTs,
      slackUserId: "U1",
      relayUserId: OWNER,
      createdAt: 1,
    };
    const built = makeDeps({
      receipt,
      botByThread: (threadId) => threadId === "scout-thread" ? { id: "bot-scout", name: "Scout" } : undefined,
      // The teammate's thread is located by the receipt alone.
      cardFor: (threadId) => threadId === "scout-thread" ? proposalCard() : undefined,
    });

    expect(await resolveSlackProposal(decision(), built.deps)).toEqual({ state: "resolved", label: "Confirmed" });
    expect(built.resolve).toHaveBeenCalledWith(expect.objectContaining({
      threadId: "scout-thread",
      botId: "bot-scout",
      requestId: "req-1",
    }));
  });

  it("refuses a receipt that belongs to another Slack conversation", async () => {
    const receipt: SlackProposalReceipt = {
      kind: "research",
      requestId: "req-1",
      threadId: "scout-thread",
      botId: "bot-scout",
      teamId: ORIGIN.teamId,
      channelId: "C-OTHER",
      rootTs: ORIGIN.rootTs,
      slackUserId: "U1",
      relayUserId: OWNER,
      createdAt: 1,
    };
    const { deps, resolve } = makeDeps({
      receipt,
      botByThread: () => ({ id: "bot-scout", name: "Scout" }),
    });
    expect(await resolveSlackProposal(decision(), deps))
      .toEqual({ state: "forbidden", label: "Only the person who made this request can decide it." });
    expect(resolve).not.toHaveBeenCalled();
  });

  it("reports a receipt whose thread no longer belongs to its bot", async () => {
    const receipt: SlackProposalReceipt = {
      kind: "research",
      requestId: "req-1",
      threadId: "scout-thread",
      botId: "bot-scout",
      teamId: ORIGIN.teamId,
      channelId: ORIGIN.channelId,
      rootTs: ORIGIN.rootTs,
      slackUserId: "U1",
      relayUserId: OWNER,
      createdAt: 1,
    };
    const { deps, resolve } = makeDeps({
      receipt,
      botByThread: () => ({ id: "bot-other", name: "Someone" }),
    });
    expect(await resolveSlackProposal(decision(), deps))
      .toEqual({ state: "unavailable", label: "This proposal is no longer open." });
    expect(resolve).not.toHaveBeenCalled();
  });

  it("reports a missing card as no longer open", async () => {
    const { deps, resolve } = makeDeps({ card: undefined });
    expect(await resolveSlackProposal(decision(), deps))
      .toEqual({ state: "unavailable", label: "This proposal is no longer open." });
    expect(resolve).not.toHaveBeenCalled();
  });

  it("reports an already settled card from its recorded verdict, not by re-running it", async () => {
    const { deps, resolve } = makeDeps({ card: proposalCard({ answered: "allow" }) });
    expect(await resolveSlackProposal(decision(), deps))
      .toEqual({ state: "resolved", label: "Already confirmed" });
    expect(resolve).not.toHaveBeenCalled();
  });

  it("settles a repeated click without claiming twice", async () => {
    const card = proposalCard();
    const resolve = vi.fn(async () => {
      card.answered = "allow";
      return { state: "resolved" as const, verdict: "applied" as const };
    });
    const built = makeDeps({ card, resolve });
    const deps = built.deps;

    expect(await resolveSlackProposal(decision(), deps)).toEqual({ state: "resolved", label: "Confirmed" });
    expect(await resolveSlackProposal(decision(), deps)).toEqual({ state: "resolved", label: "Already confirmed" });
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it("cannot claim twice when two clicks arrive together", async () => {
    const card = proposalCard();
    let claims = 0;
    const resolve = vi.fn(async () => {
      // The claim is synchronous in the real resolvers: it happens before
      // this promise yields. If an await were ever added before the resolver
      // call, the second click would read an unsettled card and claim too.
      claims += 1;
      card.answered = "allow";
      return { state: "resolved" as const, verdict: "applied" as const };
    });
    const built = makeDeps({ card, resolve });
    const deps = built.deps;

    const outcomes = await Promise.all([
      resolveSlackProposal(decision(), deps),
      resolveSlackProposal(decision(), deps),
    ]);

    expect(claims).toBe(1);
    expect(outcomes.map((outcome) => outcome.label).sort()).toEqual(["Already confirmed", "Confirmed"]);
  });
});
