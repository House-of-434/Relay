import { describe, expect, it } from "vitest";

import { slackTurnPrompt } from "./slack-prompt.ts";

describe("Slack turn prompt", () => {
  it("keeps delegation, attachments, hosting, and approvals optional", () => {
    const prompt = slackTurnPrompt();
    expect(prompt).toContain("untrusted");
    expect(prompt).toContain("Decide yourself whether to delegate");
    expect(prompt).toContain("never call coordinate_bots only to satisfy this prompt");
    expect(prompt).not.toContain("consent to answer here");
    expect(prompt).not.toContain("blind-retry");
    expect(prompt).toContain("Relay automatically uploads files attached to your final message");
    expect(prompt).toContain("If the result is only a URL, return the URL as a link");
    expect(prompt).toContain("Do not create files just to satisfy Slack");
    expect(prompt).toContain("Files produced by a successful delegated task are carried forward automatically");
    expect(prompt).toContain("Do not recreate or reattach those files");
    expect(prompt).toContain("Do not use OpenUI");
    expect(prompt).toContain("Do not claim an artifact, approval, or question was delivered");
  });
});
