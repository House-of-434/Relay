import { describe, expect, it } from "vitest";
import { connectorActionDisplay, connectorActionToolArgs, PendingConnectorActions } from "../connector-actions.ts";
import { callTool, type ToolCallContext } from "./agents-call.ts";

function context(overrides: Partial<ToolCallContext> = {}): ToolCallContext {
  return {
    botId: "bot-voice",
    threadId: "thread-voice",
    depth: 0,
    externalRuntime: false,
    coordinating: false,
    sharedComputers: false,
    client: {
      api: async () => ({}),
      apiResponse: async () => ({ ok: true, status: 200, body: {} }),
    },
    turn: {
      createdThisTurn: 0,
      roomPostsThisTurn: 0,
      threadsOpenedThisTurn: 0,
      memoryRefusalsThisTurn: 0,
      delegationTaskIdsThisTurn: new Set(),
    },
    ...overrides,
  };
}

describe("create_bot", () => {
  it("passes a working folder through to the internal create route", async () => {
    const calls: Array<{ path: string; body: any }> = [];
    const result = await callTool("create_bot", { name: "Scout", role: "Ops", instructions: "Work.", cwd: "  /tmp/ops  " }, context({
      client: {
        api: async (path, init) => {
          calls.push({ path, body: JSON.parse(String(init?.body)) });
          return { id: "b1", name: "Scout", section: "Work" };
        },
        apiResponse: async () => ({ ok: true, status: 200, body: {} }),
      },
    }));
    expect(result.isError).toBeFalsy();
    expect(calls).toEqual([
      { path: "/api/internal/create-bot", body: { fromBotId: "bot-voice", fromThreadId: "thread-voice", name: "Scout", role: "Ops", instructions: "Work.", cwd: "/tmp/ops" } },
    ]);
  });
});

describe("propose_profile", () => {
  it("rejects a non-boolean toggle without proposing the valid half", async () => {
    const calls: Array<{ path: string; body: any }> = [];
    const ctx = context({
      client: {
        api: async (path, init) => {
          calls.push({ path, body: JSON.parse(String(init?.body)) });
          return {};
        },
        apiResponse: async () => ({ ok: true, status: 200, body: {} }),
      },
    });
    const result = await callTool("propose_profile", { description: "Calmer replies.", notifications: "on" }, ctx);
    expect(result.isError).toBe(true);
    expect(result.text).toContain("propose_profile notifications must be true or false.");
    expect(calls).toEqual([]);
  });

  it("passes boolean toggles through with the other fields", async () => {
    const calls: Array<{ path: string; body: any }> = [];
    const result = await callTool("propose_profile", { description: "Calmer replies.", notifications: false, reason: "Use calmer replies." }, context({
      client: {
        api: async (path, init) => {
          calls.push({ path, body: JSON.parse(String(init?.body)) });
          return {};
        },
        apiResponse: async () => ({ ok: true, status: 200, body: {} }),
      },
    }));
    expect(result.isError).toBeFalsy();
    expect(calls).toEqual([
      {
        path: "/api/internal/profile-requests",
        body: {
          fromBotId: "bot-voice",
          fromThreadId: "thread-voice",
          changes: { description: "Calmer replies.", notifications: false },
          reason: "Use calmer replies.",
        },
      },
    ]);
  });
});

describe("propose_calendar_invite", () => {
  it("rejects a non-address attendee without proposing the rest", async () => {
    const calls: Array<{ path: string; body: any }> = [];
    const ctx = context({
      client: {
        api: async (path, init) => {
          calls.push({ path, body: JSON.parse(String(init?.body)) });
          return {};
        },
        apiResponse: async () => ({ ok: true, status: 200, body: {} }),
      },
    });
    const result = await callTool("propose_calendar_invite", {
      summary: "Coffee",
      start: { dateTime: "2026-10-02T15:00:00-04:00" },
      end: { dateTime: "2026-10-02T15:30:00-04:00" },
      when: "Friday at 3pm",
      attendees: ["friend@example.test", "my friend Sam"], reason: "Coffee.",
    }, ctx);
    expect(result.isError).toBe(true);
    expect(result.text).toContain("attendee email addresses");
    expect(calls).toEqual([]);
  });

  it("passes a validated invite and ends the turn awaiting the card", async () => {
    const calls: Array<{ path: string; body: any }> = [];
    const ctx = context({
      client: {
        api: async (path, init) => {
          calls.push({ path, body: JSON.parse(String(init?.body)) });
          return { requestId: "req-1", summary: "card-shown" };
        },
        apiResponse: async () => ({ ok: true, status: 200, body: {} }),
      },
    });
    const result = await callTool("propose_calendar_invite", {
      summary: "Coffee",
      start: { dateTime: "2026-10-02T15:00:00-04:00" },
      end: { dateTime: "2026-10-02T15:30:00-04:00" },
      when: "Friday at 3pm",
      attendees: ["friend@example.test"], reason: "Coffee.",
    }, ctx);
    expect(result.isError).toBeFalsy();
    expect(calls).toEqual([
      {
        path: "/api/internal/connector-action-requests",
        body: {
          kind: "calendar-invite",
          fromBotId: "bot-voice",
          fromThreadId: "thread-voice",
          target: {
            summary: "Coffee",
            start: { dateTime: "2026-10-02T15:00:00-04:00" },
            end: { dateTime: "2026-10-02T15:30:00-04:00" },
            when: "Friday at 3pm",
            attendees: ["friend@example.test"],
          },
          reason: "Coffee.",
        },
      },
    ]);
    expect(result.text).toContain("not been applied yet");
  });
});

describe("propose_email", () => {
  it("rejects a draft with no valid recipients without proposing anything", async () => {
    const calls: Array<{ path: string; body: any }> = [];
    const ctx = context({
      client: {
        api: async (path, init) => {
          calls.push({ path, body: JSON.parse(String(init?.body)) });
          return {};
        },
        apiResponse: async () => ({ ok: true, status: 200, body: {} }),
      },
    });
    const result = await callTool("propose_email", {
      to: ["not-an-address"], subject: "Coffee?", body: "Hi", reason: "Coffee.",
    }, ctx);
    expect(result.isError).toBe(true);
    expect(calls).toEqual([]);
  });

  it("passes the complete draft and ends the turn awaiting the card", async () => {
    const calls: Array<{ path: string; body: any }> = [];
    const ctx = context({
      client: {
        api: async (path, init) => {
          calls.push({ path, body: JSON.parse(String(init?.body)) });
          return { requestId: "req-1", summary: "card-shown" };
        },
        apiResponse: async () => ({ ok: true, status: 200, body: {} }),
      },
    });
    const result = await callTool("propose_email", {
      to: ["bomboclatt@example.test"],
      cc: ["ana@example.test"],
      subject: "Coffee?",
      body: "Hi,\n\nWhen would be a good time to meet for coffee?\n\nPranam",
      reason: "You asked me to send it.",
    }, ctx);
    expect(result.isError).toBeFalsy();
    expect(calls).toEqual([
      {
        path: "/api/internal/connector-action-requests",
        body: {
          kind: "email-send",
          fromBotId: "bot-voice",
          fromThreadId: "thread-voice",
          target: {
            to: ["bomboclatt@example.test"],
            cc: ["ana@example.test"],
            subject: "Coffee?",
            body: "Hi,\n\nWhen would be a good time to meet for coffee?\n\nPranam",
          },
          reason: "You asked me to send it.",
        },
      },
    ]);
    expect(result.text).toContain("not been applied yet");
  });

  it("carries attachments from proposal through the card and into the confirmed send", async () => {
    const calls: Array<{ path: string; body: any }> = [];
    const ctx = context({
      client: {
        api: async (path, init) => {
          calls.push({ path, body: JSON.parse(String(init?.body)) });
          return { requestId: "req-1", summary: "card-shown" };
        },
        apiResponse: async () => ({ ok: true, status: 200, body: {} }),
      },
    });
    const result = await callTool("propose_email", {
      to: ["bomboclatt@example.test"],
      subject: "Q3 report",
      body: "Attached.",
      attachments: [
        { source: "attachment", ref: "3f2504e0-4f89-41d3-9a0c-0305e82c3301.pdf", filename: "Q3 report.pdf", extra: "ignored" },
        { source: "attachment", ref: "5f2504e0-4f89-41d3-9a0c-0305e82c3301.txt", filename: "../../etc/passwd" },
        { source: "inbound", messageId: "message-1", attachmentId: "attachment-1" },
      ],
      reason: "You asked me to send it.",
    }, ctx);
    expect(result.isError).toBeFalsy();
    expect(calls).toHaveLength(1);

    const actions = new PendingConnectorActions();
    const action = actions.submit({
      kind: "email-send",
      target: calls[0]!.body.target,
      botId: "bot-voice",
      threadId: "thread-voice",
    });
    expect(action.target).toMatchObject({
      attachments: [
        { source: "attachment", ref: "3f2504e0-4f89-41d3-9a0c-0305e82c3301.pdf", filename: "Q3 report.pdf" },
        { source: "attachment", ref: "5f2504e0-4f89-41d3-9a0c-0305e82c3301.txt", filename: "../../etc/passwd" },
        { source: "inbound", messageId: "message-1", attachmentId: "attachment-1" },
      ],
    });

    const display = connectorActionDisplay(action);
    expect(display.detail).toContain("Attachments (3): Q3 report.pdf, passwd, attachment 3");
    expect(display.detail).not.toContain("../../etc/passwd");

    expect(connectorActionToolArgs(action)).toMatchObject({
      attachments: [
        { source: "attachment", ref: "3f2504e0-4f89-41d3-9a0c-0305e82c3301.pdf", filename: "Q3 report.pdf" },
        { source: "attachment", ref: "5f2504e0-4f89-41d3-9a0c-0305e82c3301.txt", filename: "../../etc/passwd" },
        { source: "inbound", messageId: "message-1", attachmentId: "attachment-1" },
      ],
    });
  });

  it("rejects invalid attachment lists without proposing", async () => {
    const calls: Array<{ path: string; body: any }> = [];
    const ctx = context({
      client: {
        api: async (path, init) => {
          calls.push({ path, body: JSON.parse(String(init?.body)) });
          return {};
        },
        apiResponse: async () => ({ ok: true, status: 200, body: {} }),
      },
    });
    const draft = { to: ["bomboclatt@example.test"], subject: "Coffee?", body: "Hi", reason: "Coffee." };
    for (const attachments of [
      [{ source: "attachment" }],
      [{ source: "inbound", messageId: "m-1" }],
      [{ source: "url", ref: "x.pdf" }],
      Array.from({ length: 11 }, () => ({ source: "attachment", ref: "x.pdf" })),
    ]) {
      const result = await callTool("propose_email", { ...draft, attachments }, ctx);
      expect(result.isError).toBe(true);
      expect(result.text).toContain("attachments optional");
    }
    expect(calls).toEqual([]);
  });
});

describe("propose_deep_research", () => {
  it("rejects an empty brief without proposing anything", async () => {
    const calls: Array<{ path: string; body: any }> = [];
    const ctx = context({
      client: {
        api: async (path, init) => {
          calls.push({ path, body: JSON.parse(String(init?.body)) });
          return {};
        },
        apiResponse: async () => ({ ok: true, status: 200, body: {} }),
      },
    });
    const result = await callTool("propose_deep_research", {
      title: "Verify claims", brief: "   ",
    }, ctx);
    expect(result.isError).toBe(true);
    expect(calls).toEqual([]);
  });

  it("posts the proposal and ends the turn awaiting the card", async () => {
    const calls: Array<{ path: string; body: any }> = [];
    const ctx = context({
      client: {
        api: async (path, init) => {
          calls.push({ path, body: JSON.parse(String(init?.body)) });
          return { requestId: "req-research", summary: "card-shown" };
        },
        apiResponse: async () => ({ ok: true, status: 200, body: {} }),
      },
    });
    const result = await callTool("propose_deep_research", {
      title: "Verify Electron claims", brief: "Check the four headline claims.", timeout_minutes: 30, idempotency_key: "turn-1",
    }, ctx);
    expect(result.isError).toBeFalsy();
    expect(calls).toEqual([
      {
        path: "/api/internal/research-requests",
        body: {
          fromBotId: "bot-voice",
          fromThreadId: "thread-voice",
          title: "Verify Electron claims",
          brief: "Check the four headline claims.",
          timeoutMinutes: 30,
          idempotencyKey: "turn-1",
        },
      },
    ]);
    expect(result.text).toContain("not been applied yet");
    expect(result.text).toContain("Card id: req-research");
  });

  it("continues the turn when the proposal auto-applies with a thread", async () => {
    const ctx = context({
      client: {
        api: async () => ({ requestId: "req-research", state: "applied", summary: "plan", threadId: "thread-exec-1" }),
        apiResponse: async () => ({ ok: true, status: 200, body: {} }),
      },
    });
    const result = await callTool("propose_deep_research", {
      title: "Verify Electron claims", brief: "Check the four headline claims.",
    }, ctx);
    expect(result.isError).toBeFalsy();
    expect(result.text).toContain("Applied");
    expect(result.text).toContain("No additional confirmation is needed");
  });
});
