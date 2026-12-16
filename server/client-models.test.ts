import { describe, expect, it } from "vitest";

import { clientModelInstances } from "./client-models.ts";

const instance = (overrides: Record<string, unknown> = {}) => ({
  instanceId: "claude-work",
  driverKind: "claudeAgent",
  displayName: "Claude Work",
  snapshot: {
    state: "available" as const,
    authenticated: true,
    account: { email: "work@example.test", method: "login" as const },
    update: { title: "Update", message: "New version", command: "claude update" },
  },
  models: {
    default: "claude-sonnet-5",
    options: [
      { id: "claude-sonnet-5", label: "Claude Sonnet 5" },
      { id: "local-model", label: "Local model", custom: true },
    ],
  },
  cli: "/home/ubuntu/.local/bin/claude",
  cliDefault: "claude",
  cliCandidates: ["/home/ubuntu/.local/bin/claude"],
  claudeAccount: {
    configDir: "/data/relay/providers/claude-work",
    signInCommand: "CLAUDE_CONFIG_DIR=/data/relay/providers/claude-work claude auth login",
    signInShell: "sh" as const,
    isDefault: false,
  },
  install: { command: { linux: "npm install -g @anthropic-ai/claude-code" }, signInCommand: "claude" },
  ...overrides,
});

describe("client model catalog", () => {
  it("returns only Claude engines with official Claude models", () => {
    const catalog = clientModelInstances([
      instance(),
      instance({ instanceId: "codex", driverKind: "codex", displayName: "Codex" }),
    ]);
    expect(catalog.map((row) => row.instanceId)).toEqual(["claude-work"]);
    expect(catalog[0]?.models.options.map((option) => option.id)).toEqual(["claude-sonnet-5"]);
  });

  it("removes host paths, account identity and server-only notices", () => {
    const [row] = clientModelInstances([instance()]);
    const text = JSON.stringify(row);
    expect(text).not.toContain("/home/ubuntu");
    expect(text).not.toContain("/data/relay");
    expect(text).not.toContain("work@example.test");
    expect(text).not.toContain("claude update");
    expect(row).toMatchObject({
      claudeAccount: { configDir: "", signInCommand: "", isDefault: false, signInShell: "sh" },
      snapshot: { state: "available", authenticated: true },
    });
  });
});
