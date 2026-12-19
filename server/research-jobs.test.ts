import { describe, expect, it } from "vitest";

import {
  PendingResearchJobs,
  ResearchJobError,
  researchDisplay,
} from "./research-jobs.ts";

const BOT = "bot-scout";
const THREAD = "thread-1";
const PROPOSAL = {
  title: "Verify Electron claims",
  brief: "Investigate smallest.ai Electron: verify four headline claims with cited sources.",
};

function jobs(now = 1_000_000) {
  let at = now;
  return new PendingResearchJobs(() => at);
}

describe("research job proposals", () => {
  it("rejects invalid proposals without creating jobs", () => {
    const pending = jobs();
    expect(() => pending.submit({ title: "", brief: "b", botId: BOT, threadId: THREAD }))
      .toThrowError(ResearchJobError);
    expect(() => pending.submit({ title: "t", brief: "", botId: BOT, threadId: THREAD }))
      .toThrowError(ResearchJobError);
    expect(() => pending.submit({ title: "t", brief: "b", timeoutMinutes: 2, botId: BOT, threadId: THREAD }))
      .toThrowError(ResearchJobError);
  });

  it("resubmits with the same idempotency key return the live job", () => {
    const pending = jobs();
    const first = pending.submit({ ...PROPOSAL, idempotencyKey: "key-1", botId: BOT, threadId: THREAD });
    const second = pending.submit({ ...PROPOSAL, idempotencyKey: "key-1", botId: BOT, threadId: THREAD });
    expect(second.researchId).toBe(first.researchId);
    expect(first.status).toBe("proposed");
  });

  it("reuses a live job only when the idempotency key and source thread both match", () => {
    const pending = jobs();
    const a = pending.submit({ ...PROPOSAL, idempotencyKey: "key-1", botId: BOT, threadId: THREAD, sourceThreadId: "thread-A" });
    // Asking again from a different Slack thread must be its own card: the
    // old job stays where it is, and B's retry finds B.
    const b = pending.submit({ ...PROPOSAL, idempotencyKey: "key-1", botId: BOT, threadId: THREAD, sourceThreadId: "thread-B" });
    expect(b.researchId).not.toBe(a.researchId);
    expect(b.sourceThreadId).toBe("thread-B");
    expect(a.status).toBe("proposed");
    // Retrying in B returns B's job, never A's.
    const retry = pending.submit({ ...PROPOSAL, idempotencyKey: "key-1", botId: BOT, threadId: THREAD, sourceThreadId: "thread-B" });
    expect(retry.researchId).toBe(b.researchId);
    expect(retry.researchId).not.toBe(a.researchId);
    // Without Slack context there is no source thread to compare: the
    // original key-only behaviour is unchanged.
    const noContext = pending.submit({ ...PROPOSAL, idempotencyKey: "key-1", botId: BOT, threadId: THREAD });
    expect(noContext.researchId).toBe(a.researchId);
  });

  it("caps pending proposals per thread", () => {
    const pending = jobs();
    for (let i = 0; i < 10; i++) {
      pending.submit({ ...PROPOSAL, title: `job ${i}`, botId: BOT, threadId: THREAD });
    }
    expect(() => pending.submit({ ...PROPOSAL, title: "one more", botId: BOT, threadId: THREAD }))
      .toThrowError(ResearchJobError);
  });
});

describe("research job lifecycle", () => {
  it("enforces proposed -> confirmed -> running, claiming the thread exactly once", () => {
    const pending = jobs();
    const job = pending.submit({ ...PROPOSAL, botId: BOT, threadId: THREAD });
    // Cannot claim a thread before confirmation.
    expect(pending.start(job.researchId, "exec-1")).toBeUndefined();
    expect(pending.confirm(job.researchId)?.status).toBe("confirmed");
    // Confirming again is idempotent, not new work.
    expect(pending.confirm(job.researchId)?.status).toBe("confirmed");
    expect(pending.start(job.researchId, "exec-1")?.status).toBe("running");
    // A second start never launches duplicate execution.
    expect(pending.start(job.researchId, "exec-2")).toBeUndefined();
    expect(pending.peek(job.researchId)?.executionThreadId).toBe("exec-1");
  });

  it("recognizes its own execution thread, and only that thread", () => {
    const pending = jobs();
    const job = pending.submit({ ...PROPOSAL, botId: BOT, threadId: THREAD });
    expect(pending.isResearchExecutionThread("exec-1")).toBe(false);
    pending.confirm(job.researchId);
    pending.start(job.researchId, "exec-1");
    expect(pending.isResearchExecutionThread("exec-1")).toBe(true);
    // The proposing conversation is not itself an execution thread.
    expect(pending.isResearchExecutionThread(THREAD)).toBe(false);
    expect(pending.isResearchExecutionThread("other")).toBe(false);
  });

  it("cancels a proposed job and replays the outcome", () => {
    const pending = jobs();
    const job = pending.submit({ ...PROPOSAL, botId: BOT, threadId: THREAD });
    expect(pending.cancel(job.researchId)?.status).toBe("cancelled");
    expect(pending.confirm(job.researchId)).toBeUndefined();
    expect(pending.settledOutcome(job.researchId)).toEqual({ outcome: "cancelled", executionThreadId: undefined });
  });

  it("an unknown researchId resolves to nothing", () => {
    const pending = jobs();
    expect(pending.peek("missing")).toBeUndefined();
    expect(pending.confirm("missing")).toBeUndefined();
    expect(pending.start("missing", "exec-1")).toBeUndefined();
    expect(pending.settledOutcome("missing")).toBeUndefined();
    expect(pending.isResearchExecutionThread("missing")).toBe(false);
  });
});

describe("researchDisplay", () => {
  it("shows the plan preview without scheduling language", () => {
    const pending = jobs();
    const job = pending.submit({ ...PROPOSAL, botId: BOT, threadId: THREAD });
    const display = researchDisplay(job);
    expect(display.title).toMatch(/research/i);
    expect(display.subtitle).toBe(PROPOSAL.title);
    expect(display.detail).toMatch(/once/);
  });

  it("shows a session-only model override and keeps it on the job", () => {
    const pending = jobs();
    const modelSelection = { instanceId: "claude", model: "claude-sonnet-5-5" };
    const job = pending.submit({ ...PROPOSAL, modelSelection, botId: BOT, threadId: THREAD });
    expect(job.modelSelection).toEqual(modelSelection);
    const display = researchDisplay(job);
    expect(display.detail).toContain("claude/claude-sonnet-5-5");
    expect(display.detail).toContain("this run only");
    expect(display.detail).toContain("default model is unchanged");
    expect(job.idempotencyKey).toBeUndefined();
  });
});
