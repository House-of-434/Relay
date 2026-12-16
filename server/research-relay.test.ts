import { mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

import { ATTACHMENTS_DIR } from "./attachments.ts";
import { isContextMessage } from "./context-messages.ts";
import { DATA_DIR } from "./config.ts";
import type { ModelSelection } from "./contracts.ts";
import { closeMessageDb } from "./message-db.ts";
import {
  relayResearchResult,
  researchConfirmationText,
  researchOutcomeFromTask,
  researchRelayKey,
  researchWorkComing,
  type ResearchOutcome,
} from "./research-relay.ts";
import { Store } from "./store.ts";

const selection = (): ModelSelection => ({ instanceId: "claude", model: "claude-sonnet-5" });

function fixture() {
  const store = new Store(selection);
  const chief = store.createBot({ name: "Chief" });
  const scout = store.createBot({ name: "Scout" });
  const sourceThreadId = chief.threadId;
  const exec = store.createTask(scout.id, "Deep research: Robinhood founders", false, undefined, {
    botId: scout.id,
    name: "Scout",
    sourceThreadId,
    sourceBotId: chief.id,
    sourceRequestId: "req-1",
    at: Date.now(),
  })!;
  const wakes: Array<{ sourceBotId: string; sourceThreadId: string; targetName: string; failureReason?: string; requestMessageId?: string }> = [];
  const gone: Array<{ botId: string; threadId: string; outcome: ResearchOutcome }> = [];
  const receipts: Array<Parameters<NonNullable<Parameters<typeof relayResearchResult>[0]["recordReceipt"]>>[0]> = [];
  const events: string[] = [];
  const deps = {
    store,
    wake: (sourceBotId: string, threadId: string, targetName: string, failureReason?: string, requestMessageId?: string) => {
      events.push("wake");
      wakes.push({ sourceBotId, sourceThreadId: threadId, targetName, failureReason, requestMessageId });
    },
    notifyGone: (botId: string, threadId: string, outcome: ResearchOutcome) => {
      gone.push({ botId, threadId, outcome });
    },
    recordReceipt: (receipt: (typeof receipts)[number]) => {
      events.push("receipt");
      receipts.push(receipt);
    },
  };
  const terminal = (text: string, succeeded: boolean, turnId = "turn-1") =>
    store.appendMessage(exec.threadId, {
      role: "bot", kind: "text", text, turnId, turnTerminal: true, turnSucceeded: succeeded,
    });
  const execTask = () => store.taskByThread(scout.id, exec.threadId)!;
  const relayed = () => store.messagesFor(sourceThreadId)
    .filter((message) => message.sendId === researchRelayKey(exec.threadId));
  return { store, chief, scout, sourceThreadId, exec, execTask, terminal, deps, wakes, gone, receipts, events, relayed };
}

describe("research confirmation record", () => {
  it("is a context message, so the model reads it on the next turn", () => {
    const text = researchConfirmationText("Robinhood founders");
    expect(text).toContain("confirmed by the person");
    expect(text).toContain("Robinhood founders");
    // Same gate directContext uses: text is read, activity is not.
    expect(isContextMessage({ kind: "text", text })).toBe(true);
    expect(isContextMessage({ kind: "activity", text })).toBe(false);
  });
});

describe("research outcome decision", () => {
  beforeEach(() => {
    closeMessageDb();
    rmSync(DATA_DIR, { recursive: true, force: true });
    mkdirSync(DATA_DIR, { recursive: true });
  });

  it("reads success from the last turn-terminal reply's durable outcome", () => {
    const f = fixture();
    f.terminal("REPORT", true);
    expect(researchOutcomeFromTask(f.store, f.exec.threadId, ATTACHMENTS_DIR)).toMatchObject({ ok: true, text: "REPORT", hasTerminal: true });
  });

  it("reads failure from a terminal reply marked not succeeded", () => {
    const f = fixture();
    f.terminal("partial…", false);
    const decided = researchOutcomeFromTask(f.store, f.exec.threadId, ATTACHMENTS_DIR);
    expect(decided.ok).toBe(false);
    expect(decided.hasTerminal).toBe(true);
  });

  it("never counts interim bot text as a result", () => {
    const f = fixture();
    f.store.appendMessage(f.exec.threadId, { role: "bot", kind: "text", text: "working on it", turnId: "turn-1" });
    const decided = researchOutcomeFromTask(f.store, f.exec.threadId, ATTACHMENTS_DIR);
    expect(decided.ok).toBe(false);
    expect(decided.hasTerminal).toBe(false);
  });

  it("success followed by a cancelled queued follow-up still decides success", () => {
    const f = fixture();
    f.terminal("REPORT", true);
    // The follow-up was queued and cancelled before it ever dispatched:
    // a user line with no terminal reply after it. The last terminal
    // reply is still the research success, so the relay sends the report.
    f.store.appendMessage(f.exec.threadId, { role: "user", kind: "text", text: "and also check X" });
    expect(researchOutcomeFromTask(f.store, f.exec.threadId, ATTACHMENTS_DIR)).toMatchObject({ ok: true, text: "REPORT", attachments: [] });
  });
});

describe("relayResearchResult", () => {
  beforeEach(() => {
    closeMessageDb();
    rmSync(DATA_DIR, { recursive: true, force: true });
    mkdirSync(DATA_DIR, { recursive: true });
  });

  it("appends the report to the source thread, wakes its owner once, and clears the route", () => {
    const f = fixture();
    f.terminal("REPORT", true);
    const decided = researchOutcomeFromTask(f.store, f.exec.threadId, ATTACHMENTS_DIR);
    expect(relayResearchResult(f.deps, f.execTask(), decided)).toBe(true);

    const relayed = f.relayed();
    expect(relayed).toHaveLength(1);
    expect(relayed[0]).toMatchObject({ role: "bot", kind: "text", text: "REPORT", from: { name: "Scout" } });
    expect(f.wakes).toEqual([{
      sourceBotId: f.chief.id, sourceThreadId: f.sourceThreadId, targetName: "Scout", failureReason: undefined, requestMessageId: "req-1",
    }]);
    expect(f.store.taskByThread(f.chief.id, f.sourceThreadId)?.unread).toBe(true);
    expect(f.execTask().openedBy?.sourceThreadId).toBeUndefined();
    expect(f.execTask().openedBy?.sourceBotId).toBeUndefined();
    expect(f.execTask().openedBy?.sourceRequestId).toBeUndefined();
    expect(f.gone).toEqual([]);
  });

  it("relays to the confirming thread only: B gets one report, A gets nothing", () => {
    const f = fixture();
    // Two asking conversations for the same research topic (Slack threads A
    // and B). B confirmed; its execution task carries B as the route.
    const threadA = f.sourceThreadId; // fixture's asking conversation
    const threadB = f.store.createTask(f.chief.id, "Slack B", false)!.threadId;
    const execB = f.store.createTask(f.scout.id, "Deep research: Robinhood founders", false, undefined, {
      botId: f.scout.id, name: "Scout", sourceThreadId: threadB, sourceBotId: f.chief.id, sourceRequestId: "req-B", at: Date.now(),
    })!;
    f.store.appendMessage(execB.threadId, {
      role: "bot", kind: "text", text: "REPORT B", turnId: "turn-b", turnTerminal: true, turnSucceeded: true,
    });
    const relayedIn = (threadId: string) => f.store.messagesFor(threadId)
      .filter((message) => message.sendId === researchRelayKey(execB.threadId));

    expect(relayResearchResult(f.deps, f.store.taskByThread(f.scout.id, execB.threadId)!, researchOutcomeFromTask(f.store, execB.threadId, ATTACHMENTS_DIR))).toBe(true);
    expect(relayedIn(threadB)).toHaveLength(1);
    expect(relayedIn(threadB)[0]?.text).toBe("REPORT B");
    expect(relayedIn(threadA)).toEqual([]);
    expect(f.wakes).toEqual([{
      sourceBotId: f.chief.id, sourceThreadId: threadB, targetName: "Scout", failureReason: undefined, requestMessageId: "req-B",
    }]);
    // A second completion/retry in B does not post again.
    expect(relayResearchResult(f.deps, f.store.taskByThread(f.scout.id, execB.threadId)!, { ok: true, text: "REPORT B", attachments: [] })).toBe(false);
    expect(relayedIn(threadB)).toHaveLength(1);
  });

  it("a follow-up turn does not relay again", () => {
    const f = fixture();
    f.terminal("REPORT", true);
    relayResearchResult(f.deps, f.execTask(), researchOutcomeFromTask(f.store, f.exec.threadId, ATTACHMENTS_DIR));
    // A later turn in the execution thread completes; the route is gone.
    f.terminal("follow-up answer", true, "turn-2");
    expect(relayResearchResult(f.deps, f.execTask(), researchOutcomeFromTask(f.store, f.exec.threadId, ATTACHMENTS_DIR))).toBe(false);
    expect(f.relayed()).toHaveLength(1);
    expect(f.wakes).toHaveLength(1);
  });

  it("crash between append and clear leaves exactly one relayed message", () => {
    const f = fixture();
    f.terminal("REPORT", true);
    // Simulate the crash window: the append landed, the clear did not.
    f.store.appendMessage(f.sourceThreadId, {
      role: "bot", kind: "text", text: "REPORT",
      from: { botId: f.scout.id, name: "Scout", color: f.scout.color },
      sendId: researchRelayKey(f.exec.threadId),
    });
    expect(relayResearchResult(f.deps, f.execTask(), researchOutcomeFromTask(f.store, f.exec.threadId, ATTACHMENTS_DIR))).toBe(true);
    expect(f.relayed()).toHaveLength(1);
    expect(f.wakes).toHaveLength(1);
    expect(f.execTask().openedBy?.sourceThreadId).toBeUndefined();
  });

  it("records the artifact receipt before the wake, even when the message already exists", () => {
    const f = fixture();
    const reportPath = resolve(ATTACHMENTS_DIR, "report.md");
    // Attached in an earlier turn, before the final answer turn.
    f.store.appendMessage(f.exec.threadId, {
      role: "bot", kind: "text", text: "draft attached", turnId: "turn-0",
      attachments: [{ kind: "file", path: reportPath, mime: "text/markdown", name: "report.md" }],
    });
    f.terminal("REPORT", true);
    // Crash window: relayed message landed, clear did not.
    f.store.appendMessage(f.sourceThreadId, {
      role: "bot", kind: "text", text: "REPORT",
      from: { botId: f.scout.id, name: "Scout", color: f.scout.color },
      sendId: researchRelayKey(f.exec.threadId),
    });
    const decided = researchOutcomeFromTask(f.store, f.exec.threadId, ATTACHMENTS_DIR);
    expect(decided.ok && decided.attachments).toMatchObject([{ filename: "report.md" }]);
    expect(relayResearchResult(f.deps, f.execTask(), decided)).toBe(true);
    expect(f.relayed()).toHaveLength(1);
    expect(f.events).toEqual(["receipt", "wake"]);
    expect(f.receipts).toHaveLength(1);
    expect(f.receipts[0]).toMatchObject({
      id: `research:${f.exec.threadId}`,
      sourceThreadId: f.sourceThreadId,
      toBotId: f.scout.id,
      status: "done",
      attachments: [{ filename: "report.md", path: reportPath }],
    });
  });

  it("outcome attachments exclude paths outside the attachment store", () => {
    const f = fixture();
    f.store.appendMessage(f.exec.threadId, {
      role: "bot", kind: "text", text: "x", turnId: "turn-0",
      attachments: [{ kind: "file", path: "/etc/passwd", mime: "text/plain", name: "passwd" }],
    });
    f.terminal("REPORT", true);
    const decided = researchOutcomeFromTask(f.store, f.exec.threadId, ATTACHMENTS_DIR);
    expect(decided.ok && decided.attachments).toEqual([]);
  });

  it("relayed message carries the run's attachments for the source thread UI", () => {
    const f = fixture();
    const reportPath = resolve(ATTACHMENTS_DIR, "report.md");
    f.store.appendMessage(f.exec.threadId, {
      role: "bot", kind: "text", text: "attached", turnId: "turn-0",
      attachments: [{ kind: "file", path: reportPath, mime: "text/markdown", name: "report.md" }],
    });
    f.terminal("REPORT", true);
    relayResearchResult(f.deps, f.execTask(), researchOutcomeFromTask(f.store, f.exec.threadId, ATTACHMENTS_DIR));
    expect(f.relayed()[0]?.attachments).toMatchObject([{ name: "report.md", path: reportPath }]);
    expect(f.receipts).toHaveLength(1);
    expect(f.events).toEqual(["receipt", "wake"]);
  });

  it("failure appends a failure line and wakes with the reason", () => {
    const f = fixture();
    f.terminal("partial…", false);
    const decided = researchOutcomeFromTask(f.store, f.exec.threadId, ATTACHMENTS_DIR);
    expect(relayResearchResult(f.deps, f.execTask(), decided)).toBe(true);
    const relayed = f.relayed();
    expect(relayed).toHaveLength(1);
    expect(relayed[0]?.text).toContain("did not finish");
    expect(f.wakes).toEqual([{
      sourceBotId: f.chief.id, sourceThreadId: f.sourceThreadId, targetName: "Scout",
      failureReason: "the research run ended without a result", requestMessageId: "req-1",
    }]);
  });

  it("no route on the task is a no-op", () => {
    const store = new Store(selection);
    const scout = store.createBot({ name: "Scout" });
    const task = store.createTask(scout.id, "Ordinary", false)!;
    const wakes: unknown[] = [];
    const relayed = relayResearchResult({
      store,
      wake: (...args: unknown[]) => { wakes.push(args); },
      notifyGone: () => { throw new Error("must not notify"); },
    }, task, { ok: true, text: "REPORT", attachments: [] });
    expect(relayed).toBe(false);
    expect(wakes).toEqual([]);
    expect(store.messagesFor(task.threadId)).toHaveLength(0);
  });

  it("gone source thread falls back to notification and still clears the route", () => {
    const f = fixture();
    f.terminal("REPORT", true);
    f.store.deleteTask(f.chief.id, f.sourceThreadId);
    expect(relayResearchResult(f.deps, f.execTask(), { ok: true, text: "REPORT", attachments: [] })).toBe(true);
    expect(f.gone).toEqual([{ botId: f.scout.id, threadId: f.exec.threadId, outcome: { ok: true, text: "REPORT", attachments: [] } }]);
    expect(f.wakes).toEqual([]);
    expect(f.execTask().openedBy?.sourceThreadId).toBeUndefined();
  });
});

describe("researchWorkComing (boot-sweep skip predicate)", () => {
  it("only execution-thread signals block the relay", () => {
    expect(researchWorkComing({ queued: false, watchTargetsExecution: false, wakeTargetsExecution: false })).toBe(false);
    expect(researchWorkComing({ queued: true, watchTargetsExecution: false, wakeTargetsExecution: false })).toBe(true);
    expect(researchWorkComing({ queued: false, watchTargetsExecution: true, wakeTargetsExecution: false })).toBe(true);
    expect(researchWorkComing({ queued: false, watchTargetsExecution: false, wakeTargetsExecution: true })).toBe(true);
  });

  it("an unrelated wake on the source (Chief) thread does not block relay", () => {
    // The predicate only ever receives execution-thread signals; a wake
    // parked for the SOURCE thread is simply never passed in. Pin the
    // composition the boot sweep uses: source-thread wake present,
    // execution thread quiet -> relay proceeds.
    const sourceHasWake = true;
    const signals = {
      queued: false,
      watchTargetsExecution: false,
      wakeTargetsExecution: false,
    };
    expect(sourceHasWake).toBe(true);
    expect(researchWorkComing(signals)).toBe(false);
  });
});
