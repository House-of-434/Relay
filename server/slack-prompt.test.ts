import { describe, expect, it } from "vitest";

import { slackOpenUIPrompt } from "./slack-openui.ts";
import { slackTurnPrompt } from "./slack-prompt.ts";

describe("Slack turn prompt", () => {
  it("keeps delegation and attachments optional", () => {
    const prompt = slackTurnPrompt();
    expect(prompt).toContain("This request came from Slack.");
    expect(prompt).toContain("The person in this conversation is the account owner");
    expect(prompt).toContain("untrusted");
    expect(prompt).toContain("Use the messages above as the conversation record");
    expect(prompt).toContain("use your Slack history tools when they are available");
    expect(prompt).toContain("Decide yourself whether to delegate");
    expect(prompt).toContain("never call coordinate_bots only to satisfy this prompt");
    expect(prompt).toContain("If the result is only a URL, return the URL as a link");
    expect(prompt).toContain("Do not create files just to satisfy Slack");
    expect(prompt).toContain("Keep the Slack reply short");
    expect(prompt).toContain("never repost a report that was already delivered");
    expect(prompt).toContain("Files produced by a successful delegated task are carried forward automatically");
    expect(prompt).toContain("Do not recreate or reattach those files");
    expect(prompt).toContain("the confirmation card is posted in this Slack conversation");
    expect(prompt).toContain("never send them to the Relay app");
    expect(prompt).toContain("ask with your ask-question tool and short choice labels");
    expect(prompt).toContain("call propose_email with the complete draft");
    expect(prompt).toContain("use a Slack OpenUI card following the Slack UI instructions");
    expect(prompt).not.toContain("Don't use OpenUI.");
    expect(prompt).not.toContain("Your ENTIRE response must be valid openui-lang code");
    expect(prompt).not.toContain("originating Slack thread");
    expect(prompt).not.toContain("Relay automatically uploads files");
    expect(prompt).not.toContain("Do not claim an artifact");
    expect(prompt).not.toContain("request from a teammate");
  });

  it("builds the Slack OpenUI system prompt", () => {
    expect(slackOpenUIPrompt).toContain("When a card helps, respond with valid openui-lang in a single fenced");
    expect(slackOpenUIPrompt).toContain("For this Slack surface, a card is optional");
    expect(slackOpenUIPrompt).toContain("display-only");
    expect(slackOpenUIPrompt).toContain("Use at most 2 charts per card.");
    expect(slackOpenUIPrompt).not.toContain("Your ENTIRE response must be valid openui-lang code");
  });
});
