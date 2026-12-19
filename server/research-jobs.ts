import { z } from "zod";

import { newId } from "./contracts.ts";
import { EFFORT_LEVELS, type ModelSelection } from "../shared/wire.ts";

/**
 * One-shot deep-research jobs. A research request is a bounded operation
 * with a beginning, a result, and a deliverable — not a scheduling
 * commitment — so it lives here instead of the routine scheduler. No
 * Routine record is created, no schedule ticks, and the calendar (which
 * lists routines, never runs) stays clean.
 *
 * Like connector actions, the card the user sees is display-only: the
 * pending job lives here, keyed by researchId, and the resolve path looks
 * it up instead of trusting anything on the wire.
 *
 * Lifecycle (server-enforced, the client never transitions state):
 *   proposed -> confirmed -> running
 * `running` means the confirmation claimed a dedicated research thread. The
 * registry stops there: the thread is the record, so no terminal run state is
 * tracked here (a user's Stop and the thread transcript own completion).
 * Cancellation before confirmation settles the job without a thread.
 */

export const RESEARCH_JOB_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_PENDING_PER_THREAD = 10;
const MAX_TITLE = 200;
const MAX_BRIEF = 24_000;

const researchModelSelectionSchema = z.object({
  instanceId: z.string().trim().min(1),
  model: z.string().trim().min(1),
  effort: z.enum(EFFORT_LEVELS).optional(),
  variant: z.string().trim().min(1).optional(),
}).strict();

const researchProposalSchema = z.object({
  title: z.string().trim().min(1).max(MAX_TITLE),
  brief: z.string().trim().min(1).max(MAX_BRIEF),
  timeoutMinutes: z.number().int().min(5).max(1_440).optional(),
  modelSelection: researchModelSelectionSchema.optional(),
}).strict();

export type ResearchStatus =
  | "proposed"
  | "confirmed"
  | "running"
  | "completed"
  | "failed"
  | "cancelled";

export interface ResearchJob {
  researchId: string;
  /** Client-supplied idempotency key: resubmits return the live job. */
  idempotencyKey: string | undefined;
  title: string;
  brief: string;
  botId: string;
  threadId: string;
  /** Conversation the proposal was made in (the person's Slack thread when
   * the card was mirrored there): the result is relayed back and its owner
   * woken on completion. Captured at submit time, while the delegating
   * turn — and its slackMirrorVia — is still live. */
  sourceThreadId: string | undefined;
  sourceBotId: string | undefined;
  /** Originating Slack request message id captured at proposal creation;
   * threaded into the completion wake so its reply posts to Slack. */
  sourceRequestId: string | undefined;
  timeoutMinutes: number | undefined;
  /** Model override for this one research thread only. The bot's default
   * model selection is never changed. */
  modelSelection: ModelSelection | undefined;
  /** What the run is configured to use. The executed report must record
   * the actual provider (and any fallback) in its methodology section. */
  requestedProvider: "tinyfish";
  status: ResearchStatus;
  /** The dedicated research thread claimed on confirmation. Claiming is the
   * terminal act of this registry: the thread's own transcript is the durable
   * record of execution, so nothing here tracks run progress. */
  executionThreadId: string | undefined;
  createdAt: number;
  updatedAt: number;
}

export class ResearchJobError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "ResearchJobError";
    this.status = status;
  }
}

export function researchDisplay(job: ResearchJob): { title: string; subtitle: string; detail: string } {
  const plan = job.brief.length > MAX_DISPLAY_BRIEF
    ? `${job.brief.slice(0, MAX_DISPLAY_BRIEF)}\n\n…(truncated for display; the run uses the full brief)`
    : job.brief;
  const model = job.modelSelection
    ? `\n\nRun model: ${job.modelSelection.instanceId}/${job.modelSelection.model} (this run only; the bot's default model is unchanged).`
    : "";
  return {
    title: "Confirm deep research",
    subtitle: job.title,
    detail: `${plan}${model}\n\nConfirming runs this investigation once and delivers a cited report. Nothing is scheduled.`,
  };
}
const MAX_DISPLAY_BRIEF = 2_000;

/** Pending jobs, server-side only. A researchId that is missing, expired,
 * or already consumed resolves to nothing, so a stale or replayed card can
 * never start execution. */
export class PendingResearchJobs {
  private readonly jobs = new Map<string, ResearchJob>();
  /** What a consumed request already did. A repeated tap on Confirm must
   * return this instead of falling through to a generic resolver. */
  private readonly settled = new Map<string, { outcome: string; executionThreadId: string | undefined }>();
  private readonly settledAt = new Map<string, number>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  submit(args: {
    title: unknown;
    brief: unknown;
    timeoutMinutes?: unknown;
    modelSelection?: unknown;
    idempotencyKey?: unknown;
    botId: string;
    threadId: string;
    sourceThreadId?: string;
    sourceBotId?: string;
    sourceRequestId?: string;
  }): ResearchJob {
    const parsed = researchProposalSchema.safeParse({
      title: args.title,
      brief: args.brief,
      timeoutMinutes: args.timeoutMinutes,
      modelSelection: args.modelSelection,
    });
    if (!parsed.success) throw new ResearchJobError("invalid research proposal", 400);
    const key = typeof args.idempotencyKey === "string" && args.idempotencyKey.trim()
      ? args.idempotencyKey.trim().slice(0, 128)
      : undefined;

    this.evictExpired();
    const live = [...this.jobs.values()].filter((job) => job.threadId === args.threadId);
    // An idempotent resubmit is not new work — but only within the same
    // asking conversation. A proposal made from Slack thread A must not be
    // reused from thread B: B's card would be invisible and unconfirmable
    // there, and its confirm would relay the report back to A. Searching
    // the (key, source thread) pair lets B's retry find B's own card. With
    // no Slack context there is no source thread to compare, so the
    // original key-only behaviour stands.
    if (key) {
      const sourceThreadId = args.sourceThreadId;
      const existing = live.find((job) =>
        job.idempotencyKey === key &&
        ["proposed", "confirmed", "running"].includes(job.status) &&
        (sourceThreadId === undefined || job.sourceThreadId === sourceThreadId));
      if (existing) return existing;
    }
    if (live.filter((job) => job.status === "proposed").length >= MAX_PENDING_PER_THREAD) {
      throw new ResearchJobError("too many pending research proposals on this conversation", 429);
    }

    const job: ResearchJob = {
      researchId: newId(),
      idempotencyKey: key,
      title: parsed.data.title,
      brief: parsed.data.brief,
      botId: args.botId,
      threadId: args.threadId,
      sourceThreadId: args.sourceThreadId,
      sourceBotId: args.sourceBotId,
      sourceRequestId: args.sourceRequestId,
      timeoutMinutes: parsed.data.timeoutMinutes,
      modelSelection: parsed.data.modelSelection ? structuredClone(parsed.data.modelSelection) : undefined,
      requestedProvider: "tinyfish",
      status: "proposed",
      executionThreadId: undefined,
      createdAt: this.now(),
      updatedAt: this.now(),
    };
    this.jobs.set(job.researchId, job);
    return job;
  }

  peek(researchId: string): ResearchJob | undefined {
    this.evictExpired();
    return this.jobs.get(researchId);
  }

  /** proposed -> confirmed. Idempotent: confirming an already-confirmed job
   * returns it unchanged and never creates follow-on work. */
  confirm(researchId: string): ResearchJob | undefined {
    this.evictExpired();
    const job = this.jobs.get(researchId);
    if (!job || job.status === "cancelled") return undefined;
    if (job.status !== "proposed" && job.status !== "confirmed") return undefined;
    job.status = "confirmed";
    job.updatedAt = this.now();
    return job;
  }

  /** confirmed -> running. Consume-once: only the first start claims a
   * thread; every later call returns undefined so a retry or double-tap can
   * never launch duplicate execution. */
  start(researchId: string, executionThreadId: string): ResearchJob | undefined {
    this.evictExpired();
    const job = this.jobs.get(researchId);
    if (!job || job.status !== "confirmed") return undefined;
    job.status = "running";
    job.executionThreadId = executionThreadId;
    job.updatedAt = this.now();
    return job;
  }

  /** Whether this thread is a claimed research execution. The one proposal
   * that must not run from inside it is another deep-research proposal, which
   * would nest a confirmation whose thread then waits on a busy bot. Scoped
   * here to the research path only: normal bot-to-bot delegation stays open. */
  isResearchExecutionThread(threadId: string): boolean {
    this.evictExpired();
    return [...this.jobs.values()].some((job) => job.status === "running" && job.executionThreadId === threadId);
  }

  /** proposed | confirmed -> cancelled. The user declined the card. */
  cancel(researchId: string): ResearchJob | undefined {
    this.evictExpired();
    const job = this.jobs.get(researchId);
    if (!job || (job.status !== "proposed" && job.status !== "confirmed")) return undefined;
    job.status = "cancelled";
    job.updatedAt = this.now();
    this.settle(researchId, "cancelled", undefined);
    return job;
  }

  /** Record the outcome of a consumed request, so an identical repeat is
   * answered from history instead of being treated as a stranger's request. */
  settle(researchId: string, outcome: string, executionThreadId: string | undefined): void {
    this.settled.set(researchId, { outcome, executionThreadId });
    this.settledAt.set(researchId, this.now());
  }

  settledOutcome(researchId: string): { outcome: string; executionThreadId: string | undefined } | undefined {
    this.evictExpired();
    return this.settled.get(researchId);
  }

  private evictExpired(): void {
    // A claimed job is only needed while its thread is new enough to guard
    // against re-proposal; nothing tracks its progress, so it ages out too.
    const cutoff = this.now() - RESEARCH_JOB_TTL_MS;
    for (const [id, job] of this.jobs) {
      if (job.updatedAt <= cutoff) this.jobs.delete(id);
    }
    // Keep a consumed request replayable a little longer than it was open.
    const replayCutoff = this.now() - RESEARCH_JOB_TTL_MS * 2;
    for (const [id] of this.settled) {
      if (!this.jobs.has(id)) {
        const at = this.settledAt.get(id);
        if (at !== undefined && at <= replayCutoff) {
          this.settled.delete(id);
          this.settledAt.delete(id);
        }
      }
    }
  }
}
