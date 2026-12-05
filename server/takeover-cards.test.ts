import { describe, expect, it } from "vitest";

import { takeoverCreateDecision } from "./takeover-cards.ts";

describe("takeover create decision", () => {
  it("reuses the same session+generation even when it is the pending card", () => {
    expect(takeoverCreateDecision(true, 1)).toBe("reuse");
    expect(takeoverCreateDecision(true, 3)).toBe("reuse");
  });

  it("refuses a second handover instead of expiring a sibling", () => {
    expect(takeoverCreateDecision(false, 1)).toBe("conflict");
    expect(takeoverCreateDecision(false, 2)).toBe("conflict");
  });

  it("creates only when the conversation has no pending handover", () => {
    expect(takeoverCreateDecision(false, 0)).toBe("create");
  });
});
