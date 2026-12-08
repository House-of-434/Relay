import { describe, expect, it } from "vitest";

import { soulHash } from "./bot-folder.ts";
import { RELAY_AGENT_SEEDS } from "./relay-agents.ts";

const scout = RELAY_AGENT_SEEDS.find((seed) => seed.role === "scout");
if (!scout) throw new Error("scout seed missing");
const mercury = RELAY_AGENT_SEEDS.find((seed) => seed.role === "mercury");
if (!mercury) throw new Error("mercury seed missing");

describe("scout capability manifest", () => {
  it("states the tool-selection policy instead of enumerating every tool", () => {
    // Tools advertise themselves (name + description via MCP); the soul only
    // sets the policy: simplest tool that works, escalate when it falls short.
    expect(scout.profile.soul).toContain("Use the simplest available tool that can reliably complete each task.");
    expect(scout.profile.soul).not.toContain("most appropriate available tool");
    expect(scout.profile.soul).toMatch(/Escalate when results are incomplete/);
    expect(scout.profile.soul).toContain("specialized connectors");
  });

  it("defines the deep-research protocol: plan preview, confirmed one-shot", () => {
    expect(scout.profile.soul).toMatch(/plan preview/i);
    // Confirmation is its own one-shot request card: research is proposed
    // through propose_deep_research, never as a routine or a conversational
    // go-ahead.
    expect(scout.profile.soul).toContain("propose_deep_research");
    expect(scout.profile.soul).toMatch(/once/i);
    expect(scout.profile.soul).not.toMatch(/go-ahead/i);
    // Background work waits for Relay's authorization, and the soul defers to
    // the proposal result rather than restating which threads auto-apply.
    expect(scout.profile.soul).toMatch(/never start background work before Relay authorizes it/i);
    expect(scout.profile.soul).toMatch(/applied means it is already authorized/i);
  });

  it("keeps the evidence taxonomy and honesty invariants", () => {
    for (const marker of [
      "do not invent",
      "source URL",
      "confidence",
      "single source",
      "permitted tables",
      "blocked page",
    ]) {
      expect(scout.profile.soul).toContain(marker);
    }
    expect(scout.profile.soul).toMatch(/corroborat/);
    expect(scout.profile.soul).toMatch(/infer/);
  });

  it("keeps the PR 1 browser policy and drops retired prompt paragraphs", () => {
    expect(scout.profile.soul).toContain("Start the browser headless.");
    expect(scout.profile.soul).toContain("browser_upgrade_headful");
    expect(scout.profile.soul).toContain("browser_request_human");
    expect(scout.profile.soul).not.toContain("Deep research is not a separate mode");
    expect(scout.profile.soul).not.toContain("Never use propose_routine for one-shot research");
    expect(scout.profile.soul).not.toContain("Email tasks are Mercury's");
    expect(scout.profile.soul).not.toContain("a path pasted as text is not a deliverable");
    expect(scout.profile.soul).not.toContain("If a tool result is truncated");
  });

  it("scopes the connector rule to granted connectors", () => {
    expect(scout.profile.soul).toContain("When a granted connector covers an action, use it — not browser clicks");
    expect(scout.profile.soul).not.toContain("Use connector tools, not browser clicks");
  });
});

describe("repository delegation prompts", () => {
  it("points Scout at the native Git and direct PR publish workflow", () => {
    expect(scout.profile.soul).toContain("repo-changes skill");
    expect(scout.profile.soul).toContain("github_clone");
    expect(scout.profile.soul).toContain("github_open_pull_request");
    expect(scout.profile.soul).toContain("relay/ branch");
    expect(scout.profile.soul).toContain("never push to main");
  });

  it("tells Mercury to route repository work to Scout with the request and link", () => {
    expect(mercury.profile.soul).toContain("coordinate_bots");
    expect(mercury.profile.soul).toContain("Scout");
    expect(mercury.profile.soul).toContain("pull-request URL");
  });

  it("tells Mercury to resolve a named teammate before inviting them", () => {
    expect(mercury.profile.soul).toContain("find_teammate");
    expect(mercury.profile.soul).toMatch(/never invent an address/i);
  });

  it("names no browser tools in Mercury's prompt", () => {
    expect(mercury.profile.soul).not.toMatch(/browser_(?:open|read|act|extract|upgrade_headful|request_human)/);
  });

  it("keeps the published-soul ledger for every role that has shipped a default", () => {
    for (const seed of RELAY_AGENT_SEEDS) {
      const hashes = seed.replacesSoulHashes ?? [];
      for (const hash of hashes) expect(hash).toMatch(/^[a-f0-9]{64}$/);
      // The current text must never be listed as a superseded default.
      expect(hashes).not.toContain(soulHash(seed.profile.soul));
    }
    // These are the defaults the production bots were actually carrying: the
    // ledger is what recognises them after several releases of drift.
    expect(scout.replacesSoulHashes).toContain(
      "1f123939cd217857e2d1c1a6734070e746006f8547b9b2366a4cf04444781a21",
    );
    expect(mercury.replacesSoulHashes).toContain(
      "ac93a72b24facdd9fa87e6a54104c6de1b2244172e93823e0ccdf146aea9d07c",
    );
  });
});
