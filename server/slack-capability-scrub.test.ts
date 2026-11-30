import { describe, expect, it } from "vitest";

import { holdHarnessCapabilities } from "./boot-capabilities.ts";

describe("Slack credential scrub", () => {
  it("holds both Slack tokens and removes them before any engine spawn", () => {
    const env = {
      RELAY_SLACK_BOT_TOKEN: "xoxb-fixture",
      RELAY_SLACK_APP_TOKEN: "xapp-fixture",
    } as NodeJS.ProcessEnv;

    const held = holdHarnessCapabilities(env);

    expect(held.slackBotToken).toBe("xoxb-fixture");
    expect(held.slackAppToken).toBe("xapp-fixture");
    expect(env.RELAY_SLACK_BOT_TOKEN).toBeUndefined();
    expect(env.RELAY_SLACK_APP_TOKEN).toBeUndefined();
  });
});
