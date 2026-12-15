import { describe, expect, it } from "vitest";

import { isContextMessage } from "./context-messages.ts";

/** The confirmation record must be a message type the model actually reads.
 * Activity chips render in the UI but are not context — that is exactly how
 * the confirmation went missing from Chief's model context. */
describe("isContextMessage", () => {
  it("keeps a research confirmation written as text", () => {
    expect(isContextMessage({
      kind: "text",
      text: '[Deep research confirmed by the person: "Robinhood founders". The investigation is running.]',
    })).toBe(true);
  });

  it("drops an activity chip carrying the same fact", () => {
    expect(isContextMessage({ kind: "activity", text: "Deep research confirmed" })).toBe(false);
    expect(isContextMessage({ kind: "activity" })).toBe(false);
  });

  it("keeps digests, compaction records and team-room results", () => {
    expect(isContextMessage({ kind: "digest", digest: { text: "summary" } as never })).toBe(true);
    expect(isContextMessage({ kind: "compaction", compaction: {} as never })).toBe(true);
    expect(isContextMessage({ kind: "activity", roomRequest: { id: "r", phase: "result" } })).toBe(true);
  });
});
