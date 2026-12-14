import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";

import { ATTACHMENTS_DIR } from "./attachments.ts";
import { DATA_DIR } from "./config.ts";
import type { ModelSelection } from "./contracts.ts";
import { recordDelegationReceipt } from "./delegations.ts";
import { closeMessageDb } from "./message-db.ts";
import { shouldMirrorSlackReply, slackReplyAttachments } from "./slack-reply-attachments.ts";
import { Store } from "./store.ts";

const selection = (): ModelSelection => ({ instanceId: "claude", model: "claude-sonnet-5" });

// Receipts older than their retention window are pruned on record, so the
// fixture uses real epoch times: request accepted first, run finished after
// it, and (in the resume case) a reply already delivered after that.
const REQUESTED_AT = Date.now() - 60_000;
const FINISHED_AT = Date.now() - 30_000;
const DELIVERED_AT = Date.now() - 10_000;

const ORIGIN = {
  teamId: "T1",
  channelId: "C1",
  rootTs: "100.1",
  requestTs: "100.1",
  userId: "owner-1",
  email: "bob@example.test",
  slackUserId: "U1",
  requestedAt: REQUESTED_AT,
};

function fixture() {
  const store = new Store(selection);
  const chief = store.createBot({ name: "Chief" });
  const threadId = chief.threadId;
  store.appendMessage(threadId, { role: "user", kind: "text", text: "research please" });
  const reportPath = `${ATTACHMENTS_DIR}/report.md`;
  mkdirSync(ATTACHMENTS_DIR, { recursive: true });
  writeFileSync(reportPath, "# Report\n");
  return { store, chief, threadId, reportPath };
}

describe("slackReplyAttachments", () => {
  beforeEach(() => {
    closeMessageDb();
    rmSync(DATA_DIR, { recursive: true, force: true });
    mkdirSync(DATA_DIR, { recursive: true });
  });

  it("collects a research receipt newer than the request cutoff", () => {
    const f = fixture();
    recordDelegationReceipt({
      id: "research:exec-1",
      sourceThreadId: f.threadId,
      toBotId: "scout-1",
      toBotName: "Scout",
      status: "done",
      result: "REPORT",
      attachments: [{ path: f.reportPath, filename: "report.md", mimeType: "text/markdown", kind: "file" }],
      finishedAt: FINISHED_AT,
    });
    const attachments = slackReplyAttachments({
      store: f.store, threadId: f.threadId, turnId: "wake-turn",
      terminal: { requestMessageId: undefined }, origin: ORIGIN, attachmentsDir: ATTACHMENTS_DIR,
    });
    expect(attachments).toMatchObject([{ name: "report.md", source: { kind: "delegation", delegationId: "research:exec-1" } }]);
  });

  it("a research wake that delegates and resumes uploads the file once: the resume turn sees it delivered", () => {
    const f = fixture();
    recordDelegationReceipt({
      id: "research:exec-1",
      sourceThreadId: f.threadId,
      toBotId: "scout-1",
      toBotName: "Scout",
      status: "done",
      result: "REPORT",
      attachments: [{ path: f.reportPath, filename: "report.md", mimeType: "text/markdown", kind: "file" }],
      finishedAt: FINISHED_AT,
    });
    // Turn A: the research wake, which then delegates a side question. Its
    // reply carries the report; the receipt is newer than the request cutoff.
    const wake = slackReplyAttachments({
      store: f.store, threadId: f.threadId, turnId: "wake-turn",
      terminal: { requestMessageId: undefined }, origin: ORIGIN, attachmentsDir: ATTACHMENTS_DIR,
    });
    expect(wake).toHaveLength(1);
    expect(shouldMirrorSlackReply({ awaitingTeammates: true, attachmentCount: wake.length })).toBe(true);

    // Turn B: the resumed turn for the same request. A reply was already
    // enqueued at 2_500, so the same receipt must not ride again.
    const resume = slackReplyAttachments({
      store: f.store, threadId: f.threadId, turnId: "resume-turn",
      terminal: { requestMessageId: undefined }, origin: ORIGIN, attachmentsDir: ATTACHMENTS_DIR,
      deliveredBefore: DELIVERED_AT,
    });
    expect(resume).toEqual([]);
    // The final text still posts even with nothing left to upload.
    expect(shouldMirrorSlackReply({ awaitingTeammates: false, attachmentCount: resume.length })).toBe(true);
  });

  it("keeps a turn's own attachment but not the earlier turn's", () => {
    const f = fixture();
    f.store.appendMessage(f.threadId, {
      role: "bot", kind: "text", text: "attached", turnId: "attach-turn",
      attachments: [{ kind: "file", path: f.reportPath, mime: "text/markdown", name: "report.md" }],
    });
    const resume = slackReplyAttachments({
      store: f.store, threadId: f.threadId, turnId: "resume-turn",
      terminal: { requestMessageId: undefined }, origin: ORIGIN, attachmentsDir: ATTACHMENTS_DIR,
      deliveredBefore: DELIVERED_AT,
    });
    expect(resume).toEqual([]);
  });
});

describe("shouldMirrorSlackReply", () => {
  it("posts a deliverable even while a side delegation is outstanding", () => {
    expect(shouldMirrorSlackReply({ awaitingTeammates: true, attachmentCount: 1 })).toBe(true);
    expect(shouldMirrorSlackReply({ awaitingTeammates: true, attachmentCount: 0 })).toBe(false);
    expect(shouldMirrorSlackReply({ awaitingTeammates: false, attachmentCount: 0 })).toBe(true);
  });
});
