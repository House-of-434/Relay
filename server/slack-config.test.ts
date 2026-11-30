import { describe, expect, it } from "vitest";

import { parseSlackChannelIds, readSlackConfig } from "./slack-config.ts";

const TOKENS = { botToken: "xoxb-fixture", appToken: "xapp-fixture" };
const OWNER = "22222222-2222-4222-8222-222222222222";

function env(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    RELAY_SLACK_TEAM_ID: "T12345678",
    RELAY_SLACK_CHANNEL_IDS: "C12345678",
    ...overrides,
  };
}

describe("Slack configuration", () => {
  it("is dark until both tokens are present", () => {
    expect(readSlackConfig(env(), {}).enabled).toBe(false);
    expect(readSlackConfig(env(), { botToken: TOKENS.botToken }).enabled).toBe(false);
    expect(readSlackConfig(env(), { appToken: TOKENS.appToken }).enabled).toBe(false);
    expect(readSlackConfig(env(), TOKENS).enabled).toBe(true);
  });

  it("explains a half-configured token pair", () => {
    expect(readSlackConfig(env(), { botToken: TOKENS.botToken }).warnings.join("\n")).toContain("RELAY_SLACK_APP_TOKEN");
    expect(readSlackConfig(env(), { appToken: TOKENS.appToken }).warnings.join("\n")).toContain("RELAY_SLACK_BOT_TOKEN");
  });

  it("authorizes no channels unless an allowlist is present", () => {
    expect(parseSlackChannelIds(undefined).size).toBe(0);
    expect(parseSlackChannelIds("").size).toBe(0);
    expect(parseSlackChannelIds("  ,  ").size).toBe(0);
    expect([...parseSlackChannelIds(" C12345678, G23456789 ,, C12345678 ")]).toEqual(["C12345678", "G23456789"]);
  });

  it("ignores invalid channel ids and says so", () => {
    const config = readSlackConfig(env({ RELAY_SLACK_CHANNEL_IDS: "C12345678, general, G23456789" }), TOKENS);
    expect([...config.channelIds]).toEqual(["C12345678", "G23456789"]);
    expect(config.warnings.join("\n")).toContain('"general"');
  });

  it("warns when Slack is enabled with no authorized channels", () => {
    const config = readSlackConfig(env({ RELAY_SLACK_CHANNEL_IDS: "" }), TOKENS);
    expect(config.enabled).toBe(true);
    expect(config.channelIds.size).toBe(0);
    expect(config.warnings.join("\n")).toContain("authorizes no channels");
  });

  it("validates the team id", () => {
    const config = readSlackConfig(env({ RELAY_SLACK_TEAM_ID: "acme" }), TOKENS);
    expect(config.teamId).toBeUndefined();
    expect(config.warnings.join("\n")).toContain("not a Slack team id");
  });

  it("ignores the removed owner fallback and warns", () => {
    const config = readSlackConfig(env({
      RELAY_SLACK_SINGLE_USER_ID: "U12345678",
      RELAY_SLACK_OWNER_USER_ID: OWNER,
    }), TOKENS);
    expect("singleUser" in config).toBe(false);
    expect(config.warnings.join("\n")).toContain("RELAY_SLACK_SINGLE_USER_ID");
    expect(config.warnings.join("\n")).toContain("verified Relay membership");
  });

  it("defaults and bounds the authorization cache TTL", () => {
    expect(readSlackConfig(env(), TOKENS).identityCacheTtlMs).toBe(300_000);
    expect(readSlackConfig(env({ RELAY_SLACK_IDENTITY_CACHE_SECONDS: "" }), TOKENS).identityCacheTtlMs).toBe(300_000);
    expect(readSlackConfig(env({ RELAY_SLACK_IDENTITY_CACHE_SECONDS: "600" }), TOKENS).identityCacheTtlMs).toBe(600_000);
    expect(readSlackConfig(env({ RELAY_SLACK_IDENTITY_CACHE_SECONDS: "10" }), TOKENS).identityCacheTtlMs).toBe(30_000);
    expect(readSlackConfig(env({ RELAY_SLACK_IDENTITY_CACHE_SECONDS: "999999" }), TOKENS).identityCacheTtlMs).toBe(86_400_000);
    expect(readSlackConfig(env({ RELAY_SLACK_IDENTITY_CACHE_SECONDS: "soon" }), TOKENS).identityCacheTtlMs).toBe(300_000);
  });
});
