import { describe, expect, it } from "vitest";

import { slackTurnPrompt } from "./slack-prompt.ts";

describe("Slack turn prompt", () => {
  it("keeps delegation and attachments optional", () => {
    const prompt = slackTurnPrompt();
    expect(prompt).toContain("This request came from Slack.");
    expect(prompt).toContain("The person in this conversation is the account owner");
    expect(prompt).toContain("untrusted");
    expect(prompt).toContain("Use the messages above as the conversation record");
    expect(prompt).toContain("Decide yourself whether to delegate");
    expect(prompt).toContain("never call coordinate_bots only to satisfy this prompt");
    expect(prompt).toContain("If the result is only a URL, return the URL as a link");
    expect(prompt).toContain("Do not create files just to satisfy Slack");
    expect(prompt).toContain("Files produced by a successful delegated task are carried forward automatically");
    expect(prompt).toContain("Do not recreate or reattach those files");
    expect(prompt).toContain("Don't use OpenUI.");
    expect(prompt).not.toContain("originating Slack thread");
    expect(prompt).not.toContain("Relay automatically uploads files");
    expect(prompt).not.toContain("Do not claim an artifact");
    expect(prompt).not.toContain("request from a teammate");
  });
});
