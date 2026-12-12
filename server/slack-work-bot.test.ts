import { describe, expect, it } from "vitest";

import { mercuryBotId, pickSlackChief, pickSlackWorkBot } from "./slack-work-bot.ts";
import type { BotRecord } from "./store.ts";

function bot(overrides: Partial<BotRecord> & { id: string }): BotRecord {
  return {
    name: overrides.id,
    title: "",
    description: "",
    soul: "",
    spirit: "",
    soulHash: "",
    notifications: true,
    color: "blue",
    modelSelection: { instanceId: "test", model: "test" },
    resumeCursors: {},
    createdAt: 0,
    unread: false,
    ...overrides,
  } as BotRecord;
}

const capable = () => true;
const incapable = () => false;
const only = (...ids: string[]) => (candidate: BotRecord) => ids.includes(candidate.id);

describe("Slack front door resolution", () => {
  it("prefers the General chief over a named section's chief listed first", () => {
    const bots = [
      bot({ id: "work-chief", chiefOfStaff: true, section: "Work", ownerUserId: "u1" }),
      bot({ id: "general-chief", chiefOfStaff: true, ownerUserId: "u1" }),
      bot({ id: "mercury", relayAgent: "mercury", ownerUserId: "u1" }),
    ];
    expect(pickSlackChief(bots, "u1", capable)?.id).toBe("general-chief");
    expect(pickSlackWorkBot(bots, "u1", capable)).toBe("general-chief");
  });

  it("falls back to a capable chief in another section, then to Mercury", () => {
    const bots = [
      bot({ id: "general-chief", chiefOfStaff: true, ownerUserId: "u1" }),
      bot({ id: "work-chief", chiefOfStaff: true, section: "Work", ownerUserId: "u1" }),
      bot({ id: "mercury", relayAgent: "mercury", ownerUserId: "u1" }),
    ];
    // The General chief's engine cannot mount the agent tools: skipped, and
    // the next eligible chief answers instead of Mercury.
    expect(pickSlackWorkBot(bots, "u1", only("work-chief"))).toBe("work-chief");
    // No usable chief at all: Mercury carries the thread.
    expect(pickSlackChief(bots, "u1", incapable)).toBeUndefined();
    expect(pickSlackWorkBot(bots, "u1", incapable)).toBe("mercury");
  });

  it("skips hidden chiefs and other owners' chiefs; ownerless legacy chiefs rank last", () => {
    const bots = [
      bot({ id: "hidden", chiefOfStaff: true, hidden: true, ownerUserId: "u1" }),
      bot({ id: "theirs", chiefOfStaff: true, ownerUserId: "u2" }),
      bot({ id: "legacy", chiefOfStaff: true }),
      bot({ id: "own-work", chiefOfStaff: true, section: "Work", ownerUserId: "u1" }),
    ];
    // General ownerless beats own named-section chief (General first), and
    // the hidden and foreign chiefs never surface.
    expect(pickSlackChief(bots, "u1", capable)?.id).toBe("legacy");
    expect(pickSlackWorkBot(bots, "u1", only("own-work"))).toBe("own-work");
  });

  it("ignores ordinary bots and resolves Mercury owned-first", () => {
    const bots = [
      bot({ id: "scout", relayAgent: "scout", ownerUserId: "u1" }),
      bot({ id: "legacy-mercury", relayAgent: "mercury" }),
      bot({ id: "mercury", relayAgent: "mercury", ownerUserId: "u1" }),
      bot({ id: "not-a-chief", ownerUserId: "u1" }),
    ];
    expect(pickSlackChief(bots, "u1", capable)).toBeUndefined();
    expect(mercuryBotId(bots, "u1")).toBe("mercury");
    expect(mercuryBotId(bots, "u3")).toBe("legacy-mercury");
    expect(mercuryBotId([], "u1")).toBeUndefined();
    expect(pickSlackWorkBot(bots, "u1", capable)).toBe("mercury");
  });
});
