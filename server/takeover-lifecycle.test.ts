import { afterEach, describe, expect, it, vi } from "vitest";

import {
  TAKEOVER_EXPIRY_PROBE_RETRY_MS,
  TAKEOVER_RELEASE_RETRY_MS,
  TAKEOVER_SCREENSHOT_GRACE_MS,
  TakeoverLifecycle,
  type TakeoverCardRecord,
} from "./takeover-lifecycle.ts";
import type { TakeoverCardData } from "../shared/wire.ts";

const pendingCard = (over: Partial<TakeoverCardData> = {}): TakeoverCardData => ({
  kind: "browser_takeover",
  sessionId: "session-1",
  generation: 1,
  title: "x.com",
  status: "pending",
  expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
  ...over,
});

function harness(options: {
  card?: TakeoverCardData;
  release?: () => Promise<boolean>;
  handBack?: () => Promise<{ handedBack: boolean }>;
  settled?: TakeoverCardRecord | null;
  queued?: boolean;
  lease?: () => Promise<{ active: boolean; expiresAt?: number }>;
}) {
  let card = options.card ?? pendingCard();
  const calls = {
    resume: [] as Array<{ botId: string; threadId: string; messageId: string; note?: string }>,
    marked: [] as string[],
    consumed: [] as string[],
    release: 0,
    handBack: 0,
    lease: 0,
  };
  const cardRecord = (): TakeoverCardRecord => ({ messageId: "m1", botId: "bot-1", card });
  const lifecycle = new TakeoverLifecycle({
    getCard: () => card,
    patchCard: (_threadId, _messageId, next) => {
      card = next;
    },
    latestSettled: () => (options.settled === undefined ? cardRecord() : options.settled),
    actorFor: () => ({
      userId: "user-1",
      botId: "bot-1",
      threadId: "thread-1",
      agent: "scout",
    }),
    client: {
      release: async () => {
        calls.release += 1;
        return options.release ? options.release() : true;
      },
      handBack: async () => {
        calls.handBack += 1;
        return options.handBack ? options.handBack() : { handedBack: true };
      },
    },
    leaseStatus: async () => {
      calls.lease += 1;
      return options.lease ? options.lease() : { active: false };
    },
    resume: (botId, threadId, messageId, note) => {
      calls.resume.push({ botId, threadId, messageId, ...(note ? { note } : {}) });
      card = { ...card, resumed: true };
    },
    markResumeInFlight: (_threadId, messageId) => calls.marked.push(messageId),
    isResumeQueued: () => options.queued === true,
    consumeResumeInFlight: (_threadId, messageId) => {
      calls.consumed.push(messageId);
      return true;
    },
    logger: { info: () => {}, warn: () => {} },
  });
  return { lifecycle, calls, card: () => card };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("takeover lifecycle", () => {
  it("resumes only after Done", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(0));
    const done = harness({});
    const result = await done.lifecycle.terminal("bot-1", "thread-1", "m1", "done", "finished");
    expect(result).toMatchObject({ status: "done", resumed: true, changed: true });
    expect(done.calls.handBack).toBe(1);
    expect(done.calls.release).toBe(0);
    expect(done.calls.resume).toEqual([
      { botId: "bot-1", threadId: "thread-1", messageId: "m1", note: "finished" },
    ]);
    expect(done.calls.marked).toEqual(["m1"]);

    const dismissed = harness({});
    const settled = await dismissed.lifecycle.terminal("bot-1", "thread-1", "m1", "dismissed");
    expect(settled).toMatchObject({ status: "dismissed", resumed: false, changed: true });
    expect(dismissed.calls.resume).toEqual([]);

    const expired = harness({});
    const gone = await expired.lifecycle.terminal("bot-1", "thread-1", "m1", "expired");
    expect(gone).toMatchObject({ status: "expired", resumed: false, changed: true });
    expect(expired.calls.resume).toEqual([]);
  });

  it("re-arms instead of expiring while the tool-layer lease is active", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(0));
    const run = harness({
      card: pendingCard({ expiresAt: new Date(1_000).toISOString() }),
      lease: (() => {
        let call = 0;
        return async () => {
          call += 1;
          return call === 1 ? { active: true, expiresAt: 61_000 } : { active: false };
        };
      })(),
    });
    run.lifecycle.scheduleExpiry("bot-1", "thread-1", "m1");
    await vi.advanceTimersByTimeAsync(1_000);
    await Promise.resolve();

    expect(run.calls.lease).toBe(1);
    expect(run.calls.release).toBe(0);
    expect(run.calls.resume).toEqual([]);
    expect(run.card().status).toBe("pending");
    expect(run.card().expiresAt).toBe(new Date(61_000).toISOString());

    // The next check asks again; now the lease is gone, so it settles.
    await vi.advanceTimersByTimeAsync(60_000);
    await Promise.resolve();
    expect(run.calls.lease).toBe(2);
    expect(run.calls.release).toBe(1);
    expect(run.card().status).toBe("expired");
  });

  it("expires when the lease is inactive", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(0));
    const run = harness({
      card: pendingCard({ expiresAt: new Date(1_000).toISOString() }),
      lease: async () => ({ active: false }),
    });
    run.lifecycle.scheduleExpiry("bot-1", "thread-1", "m1");
    await vi.advanceTimersByTimeAsync(1_000);
    await Promise.resolve();
    expect(run.calls.release).toBe(1);
    expect(run.card().status).toBe("expired");
    expect(run.calls.resume).toEqual([]);
  });

  it("retries an unreachable probe, then expires without moving expiresAt", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(0));
    const expiresAt = new Date(1_000).toISOString();
    const run = harness({
      card: pendingCard({ expiresAt }),
      lease: async () => {
        throw new Error("tool layer down");
      },
    });
    run.lifecycle.scheduleExpiry("bot-1", "thread-1", "m1");
    for (const delay of [1_000, ...TAKEOVER_EXPIRY_PROBE_RETRY_MS]) {
      await vi.advanceTimersByTimeAsync(delay);
      await Promise.resolve();
    }
    expect(run.calls.lease).toBe(1 + TAKEOVER_EXPIRY_PROBE_RETRY_MS.length);
    expect(run.card().expiresAt).toBe(expiresAt);
    expect(run.card().status).toBe("expired");
    expect(run.calls.release).toBe(1);
  });

  it("retries a failed release with bounded backoff, then settles expired", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(0));
    const run = harness({ release: async () => { throw new Error("tool layer down"); } });

    await run.lifecycle.terminal("bot-1", "thread-1", "m1", "expired").catch(() => {});
    expect(run.calls.release).toBe(1);
    expect(run.card().status).toBe("pending");

    for (const delay of TAKEOVER_RELEASE_RETRY_MS) {
      await vi.advanceTimersByTimeAsync(delay);
    }
    expect(run.calls.release).toBe(1 + TAKEOVER_RELEASE_RETRY_MS.length);
    expect(run.card().status).toBe("expired");
    expect(run.card().resumed).toBe(false);
  });

  it("never mutates expiresAt while retrying a release", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(0));
    const run = harness({ release: async () => { throw new Error("down"); } });
    const expiresAt = run.card().expiresAt;
    await run.lifecycle.terminal("bot-1", "thread-1", "m1", "expired").catch(() => {});
    await vi.advanceTimersByTimeAsync(TAKEOVER_RELEASE_RETRY_MS[0]!);
    expect(run.card().expiresAt).toBe(expiresAt);
  });

  it("skips release while a continuation is queued and consumes the in-flight marker", () => {
    const queued = harness({ queued: true, settled: { messageId: "m1", botId: "bot-1", card: pendingCard({ status: "done" }) } });
    queued.lifecycle.releaseSettled("bot-1", "thread-1");
    expect(queued.calls.release).toBe(0);
    expect(queued.calls.consumed).toEqual([]);

    const admitted = harness({ settled: { messageId: "m1", botId: "bot-1", card: pendingCard({ status: "done" }) } });
    admitted.lifecycle.releaseSettled("bot-1", "thread-1");
    expect(admitted.calls.consumed).toEqual(["m1"]);
    expect(admitted.calls.release).toBe(1);
  });

  it("keeps the preview on the settled card, then drops it after the grace", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(0));
    const run = harness({});
    run.lifecycle.rememberScreenshot("m1", "data:image/png;base64,AAAA", "session-1", 1);
    expect(run.lifecycle.screenshot("m1")).toBe("data:image/png;base64,AAAA");
    await run.lifecycle.terminal("bot-1", "thread-1", "m1", "expired");
    expect(run.lifecycle.screenshot("m1")).toBe("data:image/png;base64,AAAA");
    await vi.advanceTimersByTimeAsync(TAKEOVER_SCREENSHOT_GRACE_MS);
    expect(run.lifecycle.screenshot("m1")).toBeNull();
  });
});
