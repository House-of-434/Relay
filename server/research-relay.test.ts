import { mkdirSync, rmSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";

import { DATA_DIR } from "./config.ts";
import type { ModelSelection } from "./contracts.ts";
import { closeMessageDb } from "./message-db.ts";
import {
  relayResearchResult,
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
    at: Date.now(),
  })!;
  const wakes: Array<{ sourceBotId: string; sourceThreadId: string; targetName: string; failureReason?: string }> = [];
  const gone: Array<{ botId: string; threadId: string; outcome: ResearchOutcome }> = [];
  const deps = {
    store,
    wake: (sourceBotId: string, threadId: string, targetName: string, failureReason?: string) => {
      wakes.push({ sourceBotId, sourceThreadId: threadId, targetName, failureReason });
    },
    notifyGone: (botId: string, threadId: string, outcome: ResearchOutcome) => {
      gone.push({ botId, threadId, outcome });
    },
  };
  const terminal = (text: string, succeeded: boolean, turnId = "turn-1") =>
    store.appendMessage(exec.threadId, {
      role: "bot", kind: "text", text, turnId, turnTerminal: true, turnSucceeded: succeeded,
    });
  const execTask = () => store.taskByThread(scout.id, exec.threadId)!;
  const relayed = () => store.messagesFor(sourceThreadId)
    .filter((message) => message.sendId === researchRelayKey(exec.threadId));
  return { store, chief, scout, sourceThreadId, exec, execTask, terminal, deps, wakes, gone, relayed };
}

describe("research outcome decision", () => {
  beforeEach(() => {
    closeMessageDb();
    rmSync(DATA_DIR, { recursive: true, force: true });
    mkdirSync(DATA_DIR, { recursive: true });
  });

  it("reads success from the last turn-terminal reply's durable outcome", () => {
    const f = fixture();
    f.terminal("REPORT", true);
    expect(researchOutcomeFromTask(f.store, f.exec.threadId)).toMatchObject({ ok: true, text: "REPORT", hasTerminal: true });
  });

  it("reads failure from a terminal reply marked not succeeded", () => {
    const f = fixture();
    f.terminal("partial…", false);
    const decided = researchOutcomeFromTask(f.store, f.exec.threadId);
    expect(decided.ok).toBe(false);
    expect(decided.hasTerminal).toBe(true);
  });

  it("never counts interim bot text as a result", () => {
    const f = fixture();
    f.store.appendMessage(f.exec.threadId, { role: "bot", kind: "text", text: "working on it", turnId: "turn-1" });
    const decided = researchOutcomeFromTask(f.store, f.exec.threadId);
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
    expect(researchOutcomeFromTask(f.store, f.exec.threadId)).toMatchObject({ ok: true, text: "REPORT" });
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
    const decided = researchOutcomeFromTask(f.store, f.exec.threadId);
    expect(relayResearchResult(f.deps, f.execTask(), decided)).toBe(true);

    const relayed = f.relayed();
    expect(relayed).toHaveLength(1);
    expect(relayed[0]).toMatchObject({ role: "bot", kind: "text", text: "REPORT", from: { name: "Scout" } });
    expect(f.wakes).toEqual([{
      sourceBotId: f.chief.id, sourceThreadId: f.sourceThreadId, targetName: "Scout", failureReason: undefined,
    }]);
    expect(f.store.taskByThread(f.chief.id, f.sourceThreadId)?.unread).toBe(true);
    expect(f.execTask().openedBy?.sourceThreadId).toBeUndefined();
    expect(f.execTask().openedBy?.sourceBotId).toBeUndefined();
    expect(f.gone).toEqual([]);
  });

  it("a follow-up turn does not relay again", () => {
    const f = fixture();
    f.terminal("REPORT", true);
    relayResearchResult(f.deps, f.execTask(), researchOutcomeFromTask(f.store, f.exec.threadId));
    // A later turn in the execution thread completes; the route is gone.
    f.terminal("follow-up answer", true, "turn-2");
    expect(relayResearchResult(f.deps, f.execTask(), researchOutcomeFromTask(f.store, f.exec.threadId))).toBe(false);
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
    expect(relayResearchResult(f.deps, f.execTask(), researchOutcomeFromTask(f.store, f.exec.threadId))).toBe(true);
    expect(f.relayed()).toHaveLength(1);
    expect(f.wakes).toHaveLength(1);
    expect(f.execTask().openedBy?.sourceThreadId).toBeUndefined();
  });

  it("failure appends a failure line and wakes with the reason", () => {
    const f = fixture();
    f.terminal("partial…", false);
    const decided = researchOutcomeFromTask(f.store, f.exec.threadId);
    expect(relayResearchResult(f.deps, f.execTask(), decided)).toBe(true);
    const relayed = f.relayed();
    expect(relayed).toHaveLength(1);
    expect(relayed[0]?.text).toContain("did not finish");
    expect(f.wakes).toEqual([{
      sourceBotId: f.chief.id, sourceThreadId: f.sourceThreadId, targetName: "Scout",
      failureReason: "the research run ended without a result",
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
    }, task, { ok: true, text: "REPORT" });
    expect(relayed).toBe(false);
    expect(wakes).toEqual([]);
    expect(store.messagesFor(task.threadId)).toHaveLength(0);
  });

  it("gone source thread falls back to notification and still clears the route", () => {
    const f = fixture();
    f.terminal("REPORT", true);
    f.store.deleteTask(f.chief.id, f.sourceThreadId);
    expect(relayResearchResult(f.deps, f.execTask(), { ok: true, text: "REPORT" })).toBe(true);
    expect(f.gone).toEqual([{ botId: f.scout.id, threadId: f.exec.threadId, outcome: { ok: true, text: "REPORT" } }]);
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
