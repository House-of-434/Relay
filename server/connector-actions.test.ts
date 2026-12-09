import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  CONNECTOR_ACTION_TTL_MS,
  ConnectorActionError,
  connectorActionDisplay,
  connectorActionToolArgs,
  PendingConnectorActions,
} from "./connector-actions.ts";

const BOT = "bot-mercury";
const THREAD = "thread-1";
const INVITE = {
  summary: "Project Review",
  start: { dateTime: "2026-10-06T10:00:00-04:00" },
  end: { dateTime: "2026-10-06T10:30:00-04:00" },
  when: "Tuesday, October 6 at 10:00 AM",
  attendees: ["alex@example.test", "jordan@example.test", "priya@example.test"],
};

describe("connector actions", () => {
  it("validates strictly and rejects unknown fields", () => {
    const pending = new PendingConnectorActions();
    expect(() => pending.submit({
      target: { ...INVITE, calendarId: "other" }, botId: BOT, threadId: THREAD,
    })).toThrowError(ConnectorActionError);
    expect(() => pending.submit({
      target: { ...INVITE, attendees: ["not-an-address"] }, botId: BOT, threadId: THREAD,
    })).toThrowError(ConnectorActionError);
    expect(() => pending.submit({
      target: { summary: "", start: INVITE.start, end: INVITE.end, when: INVITE.when, attendees: [] },
      botId: BOT,
      threadId: THREAD,
    })).toThrowError(ConnectorActionError);
  });

  it("names the attendee count and every attendee on an invite preview", () => {
    const display = connectorActionDisplay({ kind: "calendar-invite", target: INVITE });
    expect(display.title).toBe("Confirm event and invitations");
    expect(display.subtitle).toContain("Project Review");
    expect(display.detail).toContain("creates this on your primary calendar");
    expect(display.detail).toContain("Attendees (3): alex@example.test, jordan@example.test, priya@example.test");
    expect(display.detail).toContain("Google emails invitations to all these attendees");
  });

  it("summarizes a long attendee list instead of printing all of it", () => {
    const attendees = Array.from({ length: 14 }, (_, index) => `person${index}@example.test`);
    const display = connectorActionDisplay({ kind: "calendar-invite", target: { ...INVITE, attendees } });
    expect(display.detail).toContain("and 4 more");
    expect(display.detail).not.toContain("person13@example.test");
  });

  it("tells the person when a Meet link will be added", () => {
    expect(connectorActionDisplay({ kind: "calendar-invite", target: INVITE }).detail).not.toContain("Google Meet");
    expect(connectorActionDisplay({ kind: "calendar-invite", target: { ...INVITE, createMeet: true } }).detail)
      .toContain("A Google Meet link will be added");
  });

  it("consumes exactly once: miss, expiry, and replay are nothing", () => {
    let now = 1_000_000;
    const pending = new PendingConnectorActions(() => now);
    const action = pending.submit({ target: INVITE, botId: BOT, threadId: THREAD });

    expect(pending.take("no-such-request")).toBeUndefined();
    expect(pending.take(action.requestId)?.target).toEqual(INVITE);
    expect(pending.take(action.requestId)).toBeUndefined();

    const second = pending.submit({ target: INVITE, botId: BOT, threadId: THREAD });
    now += CONNECTOR_ACTION_TTL_MS + 1;
    expect(pending.take(second.requestId)).toBeUndefined();
    expect(pending.peek(second.requestId)).toBeUndefined();
  });

  it("bounds pending actions per conversation", () => {
    const pending = new PendingConnectorActions();
    for (let index = 0; index < 10; index += 1) {
      pending.submit({ target: { ...INVITE, summary: `s${index}` }, botId: BOT, threadId: THREAD });
    }
    expect(() => pending.submit({ target: INVITE, botId: BOT, threadId: THREAD }))
      .toThrowError(ConnectorActionError);
    // Other conversations are unaffected by one thread's backlog.
    expect(pending.submit({ target: INVITE, botId: BOT, threadId: "thread-2" }).requestId)
      .toBeTypeOf("string");
  });
});

describe("a consumed confirmation", () => {
  it("reports its outcome again instead of looking like a stranger's request", () => {
    // A second tap must never fall through to the generic card resolver, which
    // reports the action as never run and renders as a refusal.
    const actions = new PendingConnectorActions();
    const submitted = actions.submit({ target: INVITE, botId: BOT, threadId: THREAD });
    expect(actions.settledOutcome(submitted.requestId)).toBeUndefined();

    expect(actions.take(submitted.requestId)).toBeDefined();
    expect(actions.peek(submitted.requestId)).toBeUndefined();
    actions.settle(submitted.requestId, "created");

    expect(actions.settledOutcome(submitted.requestId)).toBe("created");
  });

  it("keeps the outcome long enough for a slow repeat, then forgets it", () => {
    let clock = 1_000_000;
    const actions = new PendingConnectorActions(() => clock);
    const submitted = actions.submit({ target: INVITE, botId: BOT, threadId: THREAD });
    actions.take(submitted.requestId);
    actions.settle(submitted.requestId, "declined");

    clock += CONNECTOR_ACTION_TTL_MS + 1_000;
    expect(actions.settledOutcome(submitted.requestId)).toBe("declined");
    clock += CONNECTOR_ACTION_TTL_MS + 1_000;
    expect(actions.settledOutcome(submitted.requestId)).toBeUndefined();
  });

  it("does not confuse one request's outcome with another's", () => {
    const actions = new PendingConnectorActions();
    const first = actions.submit({ target: INVITE, botId: BOT, threadId: THREAD });
    const second = actions.submit({ target: { ...INVITE, summary: "Coffee" }, botId: BOT, threadId: THREAD });
    actions.take(first.requestId);
    actions.settle(first.requestId, "created");

    expect(actions.settledOutcome(second.requestId)).toBeUndefined();
    expect(actions.settledOutcome("never-existed")).toBeUndefined();
  });
});

describe("a delivery that failed after the claim", () => {
  it("puts the confirmation back so the person can retry", () => {
    const actions = new PendingConnectorActions();
    const submitted = actions.submit({ target: INVITE, botId: BOT, threadId: THREAD });
    const claimed = actions.take(submitted.requestId);
    expect(claimed).toBeDefined();
    expect(actions.isInFlight(submitted.requestId)).toBe(true);

    actions.restore(claimed!);
    expect(actions.isInFlight(submitted.requestId)).toBe(false);
    expect(actions.peek(submitted.requestId)?.target).toEqual(INVITE);
    expect(actions.take(submitted.requestId)).toBeDefined();
  });

  it("never resurrects an action that was already settled", () => {
    const actions = new PendingConnectorActions();
    const submitted = actions.submit({ target: INVITE, botId: BOT, threadId: THREAD });
    const claimed = actions.take(submitted.requestId);
    actions.settle(submitted.requestId, "created");

    actions.restore(claimed!);
    expect(actions.peek(submitted.requestId)).toBeUndefined();
    expect(actions.settledOutcome(submitted.requestId)).toBe("created");
  });
});

describe("durable pending actions", () => {
  it("survives a restart while the person is still reviewing", () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-connector-actions-"));
    try {
      const file = join(dir, "connector-actions.json");
      const before = new PendingConnectorActions(Date.now, file);
      const submitted = before.submit({ target: { ...INVITE, createMeet: true }, botId: BOT, threadId: THREAD });

      const after = new PendingConnectorActions(Date.now, file);
      expect(after.peek(submitted.requestId)).toMatchObject({
        requestId: submitted.requestId,
        botId: BOT,
        threadId: THREAD,
        target: { createMeet: true },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps a settled outcome across a restart", () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-connector-actions-"));
    try {
      const file = join(dir, "connector-actions.json");
      const before = new PendingConnectorActions(Date.now, file);
      const submitted = before.submit({ target: INVITE, botId: BOT, threadId: THREAD });
      before.take(submitted.requestId);
      before.settle(submitted.requestId, "created");

      const after = new PendingConnectorActions(Date.now, file);
      expect(after.settledOutcome(submitted.requestId)).toBe("created");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports genuine expiry separately from an entry that never existed", () => {
    let now = 1_000_000;
    const actions = new PendingConnectorActions(() => now);
    const submitted = actions.submit({ target: INVITE, botId: BOT, threadId: THREAD });
    now += CONNECTOR_ACTION_TTL_MS + 1;

    expect(actions.peek(submitted.requestId)).toBeUndefined();
    expect(actions.expiredOutcome(submitted.requestId)).toBe(true);
    expect(actions.expiredOutcome("never-existed")).toBe(false);
  });

  it("recognizes its own request ids after expiry, but not a stranger's", () => {
    let now = 1_000_000;
    const actions = new PendingConnectorActions(() => now);
    const submitted = actions.submit({ target: INVITE, botId: BOT, threadId: THREAD });
    expect(actions.isKnown(submitted.requestId)).toBe(true);
    now += CONNECTOR_ACTION_TTL_MS + 1;
    expect(actions.isKnown(submitted.requestId)).toBe(true);
    expect(actions.isKnown("someone-elses-request")).toBe(false);
  });
});

describe("email send proposals", () => {
  const EMAIL = {
    to: ["bomboclatt@example.test"],
    subject: "Coffee?",
    body: "Hi,\n\nWhen would be a good time to meet for coffee?\n\nPranam",
  };

  it("stores the complete draft and names it on the card", () => {
    const actions = new PendingConnectorActions();
    const action = actions.submit({ kind: "email-send", target: EMAIL, botId: BOT, threadId: THREAD });
    expect(action.kind).toBe("email-send");
    expect(action.target).toEqual(EMAIL);

    const display = connectorActionDisplay(action);
    expect(display.title).toBe("Send this email?");
    expect(display.subtitle).toBe("Coffee? · to bomboclatt@example.test");
    expect(display.detail).toContain("To: bomboclatt@example.test");
    expect(display.detail).toContain("Subject: Coffee?");
    expect(display.detail).toContain("When would be a good time to meet for coffee?");
    expect(display.detail).toContain("Nothing is sent until you confirm");
  });

  it("stores and displays attachments by name, never by path", () => {
    const actions = new PendingConnectorActions();
    const action = actions.submit({
      kind: "email-send",
      target: {
        ...EMAIL,
        attachments: [
          { source: "attachment", ref: "3f2504e0-4f89-41d3-9a0c-0305e82c3301.pdf", filename: "Q3 report.pdf" },
          { source: "attachment", ref: "5f2504e0-4f89-41d3-9a0c-0305e82c3301.md" },
          { source: "attachment", ref: "6f2504e0-4f89-41d3-9a0c-0305e82c3301.txt", filename: "../../etc/passwd" },
          { source: "inbound", messageId: "message-1", attachmentId: "attachment-1" },
        ],
      },
      botId: BOT,
      threadId: THREAD,
    });
    expect(action.target).toMatchObject({
      attachments: [
        { source: "attachment", ref: "3f2504e0-4f89-41d3-9a0c-0305e82c3301.pdf", filename: "Q3 report.pdf" },
        { source: "attachment", ref: "5f2504e0-4f89-41d3-9a0c-0305e82c3301.md" },
        { source: "attachment", ref: "6f2504e0-4f89-41d3-9a0c-0305e82c3301.txt", filename: "../../etc/passwd" },
        { source: "inbound", messageId: "message-1", attachmentId: "attachment-1" },
      ],
    });

    const display = connectorActionDisplay(action);
    expect(display.detail).toContain("Attachments (4): Q3 report.pdf, 5f2504e0-4f89-41d3-9a0c-0305e82c3301.md, passwd, attachment 4");
    expect(display.detail).not.toContain("../../etc/passwd");
    expect(display.detail).not.toContain("/tmp/");
  });

  it("rejects attachments that are missing a source-specific id, unknown, or over the cap", () => {
    const actions = new PendingConnectorActions();
    const submit = (attachments: unknown) => actions.submit({
      kind: "email-send", target: { ...EMAIL, attachments }, botId: BOT, threadId: THREAD,
    });
    expect(() => submit([{ source: "attachment" }])).toThrowError(ConnectorActionError);
    expect(() => submit([{ source: "inbound", messageId: "m-1" }])).toThrowError(ConnectorActionError);
    expect(() => submit([{ source: "url", ref: "x.pdf" }])).toThrowError(ConnectorActionError);
    expect(() => submit([{ source: "attachment", ref: "x.pdf", path: "/etc/passwd" }])).toThrowError(ConnectorActionError);
    expect(() => submit(Array.from({ length: 11 }, () => ({ source: "attachment", ref: "x.pdf" }))))
      .toThrowError(ConnectorActionError);
  });

  it("passes the stored attachments through to the send unchanged", () => {
    const actions = new PendingConnectorActions();
    const action = actions.submit({
      kind: "email-send",
      target: {
        ...EMAIL,
        attachments: [
          { source: "attachment", ref: "3f2504e0-4f89-41d3-9a0c-0305e82c3301.pdf", filename: "Q3 report.pdf" },
          { source: "inbound", messageId: "message-1", attachmentId: "attachment-1" },
        ],
      },
      botId: BOT,
      threadId: THREAD,
    });
    expect(connectorActionToolArgs(action)).toEqual({
      to: EMAIL.to,
      subject: EMAIL.subject,
      body: EMAIL.body,
      attachments: [
        { source: "attachment", ref: "3f2504e0-4f89-41d3-9a0c-0305e82c3301.pdf", filename: "Q3 report.pdf" },
        { source: "inbound", messageId: "message-1", attachmentId: "attachment-1" },
      ],
    });
  });

  it("mentions cc and bcc when they are set", () => {
    const actions = new PendingConnectorActions();
    const action = actions.submit({
      kind: "email-send",
      target: { ...EMAIL, cc: ["ana@example.test"], bcc: ["audit@example.test"] },
      botId: BOT,
      threadId: THREAD,
    });
    const display = connectorActionDisplay(action);
    expect(display.detail).toContain("Cc: ana@example.test");
    expect(display.detail).toContain("Bcc: audit@example.test");
  });

  it("validates addresses and bounds the body", () => {
    const actions = new PendingConnectorActions();
    expect(() => actions.submit({ kind: "email-send", target: { ...EMAIL, to: ["nope"] }, botId: BOT, threadId: THREAD }))
      .toThrowError(ConnectorActionError);
    expect(() => actions.submit({ kind: "email-send", target: { ...EMAIL, body: "" }, botId: BOT, threadId: THREAD }))
      .toThrowError(ConnectorActionError);
    expect(() => actions.submit({ kind: "email-send", target: { ...EMAIL, body: "x".repeat(20_001) }, botId: BOT, threadId: THREAD }))
      .toThrowError(ConnectorActionError);
  });

  it("keeps kind, draft, and attachments across a restart", () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-connector-actions-"));
    try {
      const file = join(dir, "connector-actions.json");
      const target = {
        ...EMAIL,
        attachments: [{ source: "attachment" as const, ref: "3f2504e0-4f89-41d3-9a0c-0305e82c3301.pdf", filename: "Q3 report.pdf" }],
      };
      const before = new PendingConnectorActions(Date.now, file);
      const submitted = before.submit({ kind: "email-send", target, botId: BOT, threadId: THREAD });

      const after = new PendingConnectorActions(Date.now, file);
      expect(after.peek(submitted.requestId)).toMatchObject({ kind: "email-send", target });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads a row written before email sends existed as a calendar invitation", () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-connector-actions-"));
    try {
      const file = join(dir, "connector-actions.json");
      writeFileSync(file, JSON.stringify({
        version: 1,
        pending: [{ requestId: "legacy-1", target: INVITE, botId: BOT, threadId: THREAD, createdAt: Date.now() }],
        settled: [],
        expired: [],
      }));
      const actions = new PendingConnectorActions(Date.now, file);
      expect(actions.peek("legacy-1")).toMatchObject({ kind: "calendar-invite", target: INVITE });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
