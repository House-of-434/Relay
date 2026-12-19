import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlRelay } from "../scripts/control-relay.ts";
import type { WireBot } from "../shared/wire.ts";
import { TEST_OWNER_USER_ID } from "./testing/owner.ts";

it("persists About me per profile owner and includes it in preview, direct and group turns", async () => {
  const fixture = await launchVerificationServer();
  const control = (...args: string[]) => runControlRelay([...args, "--url", fixture.info.url]);
  const api = async <T = { aboutMe: string }>(path: string, method = "GET", body?: unknown, status = 200): Promise<T> => {
    const response = await fetch(fixture.info.url + path, {
      method, headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    expect(response.status).toBe(status);
    return response.json() as Promise<T>;
  };
  // Read only the synthetic engine's system text, never its environment.
  const sentSystem = () => (JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")) as { systemPrompt: string }).systemPrompt;
  try {
    const { bot } = await api<{ bot: WireBot }>("/api/bots", "POST", { name: "Profile fixture" }, 201);
    await api("/api/config", "PUT", { profile: { name: "Fixture user", email: "fixture@example.invalid" } });
    const aboutMe = "I prefer concise answers. My work week begins on Tuesday.";
    const saved = await api<{ aboutMe: string }>("/api/users/me/profile", "PUT", { aboutMe });
    expect(saved.aboutMe).toBe(aboutMe);
    expect((await api<{ aboutMe: string }>("/api/users/me/profile")).aboutMe).toBe(aboutMe);
    // The signed-in account owns this profile; it is not in config any more.
    expect(JSON.parse(readFileSync(join(fixture.info.dataDir, "users", TEST_OWNER_USER_ID, "profile.json"), "utf8")).aboutMe).toBe(aboutMe);
    expect(JSON.parse(readFileSync(join(fixture.info.dataDir, "config.json"), "utf8")).profile.aboutMe).toBeUndefined();
    expect(JSON.stringify(await api(`/api/bots/${bot.id}/system-prompt`))).toContain(aboutMe);
    await control("send", "--bot", bot.id, "--task", bot.threadId, "--text", "Hello.");
    expect(await control("wait", "--bot", bot.id, "--task", bot.threadId, "--timeout", "30")).toMatchObject({ status: "settled" });
    expect(sentSystem()).toContain(aboutMe);

    const created = await control("new-channel", "--name", "Profile room", "--members", bot.id) as { channel: { id: string } };
    await control("send-channel", "--channel", created.channel.id, "--text", "Hello team.");
    expect(await control("wait", "--channel", created.channel.id, "--timeout", "30")).toMatchObject({ status: "settled" });
    expect(sentSystem()).toContain(aboutMe);

    await api("/api/config", "PUT", { profile: { name: "Renamed fixture" } });
    expect((await api<{ aboutMe: string }>("/api/users/me/profile")).aboutMe).toBe(aboutMe);
    await api("/api/users/me/profile", "PUT", { aboutMe: "x".repeat(24_001) }, 400);
    expect((await api<{ aboutMe: string }>("/api/users/me/profile")).aboutMe).toBe(aboutMe);
    // The retired shared field is not a way back in.
    await api("/api/config", "PUT", { profile: { aboutMe: "old shared text" } }, 400);
    await api("/api/users/me/profile", "PUT", { aboutMe: "" });
    expect(JSON.stringify(await api(`/api/bots/${bot.id}/system-prompt`))).not.toContain(aboutMe);
    await control("send", "--bot", bot.id, "--task", bot.threadId, "--text", "Hello again.");
    expect(await control("wait", "--bot", bot.id, "--task", bot.threadId, "--timeout", "30")).toMatchObject({ status: "settled" });
    expect(sentSystem()).not.toContain(aboutMe);
    expect((await api<{ profile: { name: string } }>("/api/config")).profile.name).toBe("Renamed fixture");
  } finally {
    await fixture.close();
  }
}, 90_000);
