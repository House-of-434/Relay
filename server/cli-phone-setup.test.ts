import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { CliOptions } from "./cli.ts";
import { SetupCancelled, type SetupIo } from "./cli-prompts.ts";
import { normalizePhoneOrigin, phonePairingInstructions, runPhoneSetup } from "./cli-phone-setup.ts";

const options: CliOptions = {
  command: "start", port: 18799, dataDir: "/fixture/phone-home", tailscale: false,
  pair: false, client: false, json: false,
};

function prompts(script: { choices?: Array<number | Error>; confirms?: boolean[]; answers?: Array<string | Error> } = {}) {
  const choices = [...script.choices ?? []];
  const confirms = [...script.confirms ?? []];
  const answers = [...script.answers ?? []];
  const lines: string[] = [];
  const take = <T>(values: Array<T | Error>, question: string): T => {
    if (!values.length) throw new Error(`Unexpected fixture prompt: ${question}`);
    const next = values.shift()!;
    if (next instanceof Error) throw next;
    return next;
  };
  const io: SetupIo = {
    log: vi.fn((line: string) => { lines.push(line); }),
    choose: vi.fn(async (question: string, choicesOffered: readonly string[]) => {
      lines.push(question, ...choicesOffered);
      return take(choices, question);
    }),
    ask: vi.fn(async (question: string) => take(answers, question)),
    secret: vi.fn(async () => { throw new Error("The fixture does not ask for account secrets"); }),
    confirm: vi.fn(async (question: string) => { lines.push(question); return take(confirms, question); }),
  };
  return { io, lines, consumed: () => expect([choices, confirms, answers]).toEqual([[], [], []]) };
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("Phone setup fixtures must not use the network"); }));
});
afterEach(() => vi.unstubAllGlobals());

describe("phone origin validation", () => {
  it.each([
    ["https://relay.example", "https://relay.example"],
    ["  https://RELAY.example:443/  ", "https://relay.example"],
    ["https://mini.tail1234.ts.net:8443", "https://mini.tail1234.ts.net:8443"],
    ["https://[2001:db8::1]:8443/", "https://[2001:db8::1]:8443"],
  ])("normalizes an HTTPS origin without claiming reachability: %s", (input, expected) => {
    expect(normalizePhoneOrigin(input)).toBe(expected);
  });

  it.each([
    "", "not a url", "http://relay.example", "https:relay.example", "https:///relay.example", "https://@relay.example",
    "https://localhost", "https://localhost.",
    "https://mini.localhost", "https://127.0.0.1:8799", "https://127.1", "https://2130706433",
    "https://0.0.0.0", "https://[::]", "https://[::1]", "https://[::ffff:127.0.0.1]",
    "https://[::ffff:0.0.0.0]", "https://user:password@relay.example", "https://relay.example/pair",
    "https://relay.example/?token=secret", "https://relay.example/#code=ABCD-EFGH-JKLM",
    "https://relay.example/?", "https://relay.example/#", "https://relay.\nexample",
    "https://relay.example\\private", "relay://pair?token=secret",
  ])("rejects a local, credential-bearing or non-origin input: %s", (input) => {
    expect(normalizePhoneOrigin(input)).toBeNull();
  });
});

describe("optional phone setup", () => {
  it("defaults to skipping without changes", async () => {
    const ui = prompts({ choices: [0] });
    const result = await runPhoneSetup(options, ui.io);
    expect(result).toEqual({ options });
    expect(result.options).toBe(options);
    expect(ui.io.choose).toHaveBeenCalledWith("Use Relay on your phone?", expect.any(Array), 0);
    ui.consumed();
  });

  it("requires explicit tailnet consent before serving HTTPS", async () => {
    const ui = prompts({ choices: [2, 0], confirms: [true] });
    const original = { ...options };
    expect(await runPhoneSetup(options, ui.io)).toEqual({
      phone: "android", options: { ...options, tailscale: true, publicUrl: undefined, client: true, pair: true },
    });
    expect(options).toEqual(original);
    expect(ui.io.confirm).toHaveBeenCalledWith(expect.stringContaining("tailnet"), false);
    expect(ui.lines.join("\n")).toContain("already be installed");
    ui.consumed();
  });

  it("declining the tailnet returns to routes and may skip", async () => {
    const ui = prompts({ choices: [2, 0, 3], confirms: [false] });
    expect(await runPhoneSetup(options, ui.io)).toEqual({ options });
    ui.consumed();
  });

  it("rejects a pasted secret without echoing it, then accepts an advanced HTTPS origin", async () => {
    const ui = prompts({ choices: [2, 1, 1], answers: ["https://user:secret@example.com/#code=credential", "https://relay.example/"] });
    expect(await runPhoneSetup(options, ui.io)).toEqual({
      phone: "android", options: { ...options, publicUrl: "https://relay.example", client: true, pair: true },
    });
    expect(ui.lines.join("\n")).not.toContain("user:secret");
    expect(ui.lines.join("\n")).not.toContain("code=credential");
    ui.consumed();
  });

  it("offers back and skip without enabling any route", async () => {
    const ui = prompts({ choices: [1, 2, 0] });
    expect(await runPhoneSetup(options, ui.io)).toEqual({ options });
    ui.consumed();
  });

  it.each([
    { publicUrl: "https://relay.example/" }, { tailscale: true },
  ])("reuses explicit existing route options without a nested chooser: %j", async (route) => {
    const ui = prompts({ choices: [1] });
    const input = { ...options, ...route };
    const result = await runPhoneSetup(input, ui.io);
    expect(result.phone).toBe("ios");
    expect(result.options.client).toBe(true);
    expect(ui.io.choose).toHaveBeenCalledTimes(1);
    expect(ui.io.confirm).not.toHaveBeenCalled();
    ui.consumed();
  });

  it("does not mistake a localhost publicUrl for phone connectivity", async () => {
    const ui = prompts({ choices: [1, 3] });
    const input = { ...options, publicUrl: "http://127.0.0.1:18799" };
    expect(await runPhoneSetup(input, ui.io)).toEqual({ options: input });
    expect(ui.lines.join("\n")).toContain("localhost or LAN-IP link will not connect");
    ui.consumed();
  });

  it("propagates Ctrl-C before route selection without changing options", async () => {
    const ui = prompts({ choices: [new SetupCancelled()] });
    await expect(runPhoneSetup(options, ui.io)).rejects.toBeInstanceOf(SetupCancelled);
    expect(options).toEqual({ ...options });
  });
});

describe("phone pairing instructions", () => {
  it.each(["ios", "android"] as const)("refuses phone instructions for an unready %s route", (phone) => {
    const text = phonePairingInstructions(phone, { origin: "https://relay.example", ready: false }).join("\n");
    expect(text).toContain("not ready");
    expect(text).not.toContain("https://relay.example");
    expect(text).not.toContain("already connected");
  });

  it.each(["https://localhost", "https://relay.example/#code=secret", null])("never repeats a local or credential-bearing origin: %s", (origin) => {
    const text = phonePairingInstructions("ios", { origin, ready: true }).join("\n");
    expect(text).toContain("not ready");
    expect(text).not.toContain("secret");
    expect(text).not.toContain("localhost");
  });

  it("describes iOS browser/native options without claiming an app-store release", () => {
    const text = phonePairingInstructions("ios", { origin: "https://relay.example", ready: true }).join("\n");
    expect(text).toContain("Safari");
    expect(text).toContain("already have");
    expect(text).toContain("https://relay.example/pair");
    expect(text).toContain("does not mean the phone is paired");
    expect(text).toContain("not settings or pairing administration");
    expect(text).not.toMatch(/apps\.apple|testflight|play\.google/);
  });

  it("sends an Android phone to the app first, and still offers the browser", () => {
    const text = phonePairingInstructions("android", { origin: "https://relay.example", ready: true }).join("\n");
    expect(text).toContain("open the Relay app and scan the QR with its pairing scanner");
    expect(text).toContain("Camera will not open it in a browser");
    expect(text).toContain("https://relay.example/pair");
    expect(text).not.toContain("not the Android native pairing scanner");
    expect(text).toContain("five minutes");
  });
});
