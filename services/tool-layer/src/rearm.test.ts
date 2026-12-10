/** Re-arm lifecycle: a finished capture can be armed again under the same
 *  instance_id without resurrecting (or polluting) its terminal row.
 *
 *  The DB trigger `transcripts.enforce_meeting_status` rejects any status change
 *  on a terminal row with check_violation (23514), which surfaced to the Scribe
 *  worker as "ingest rejected with 500" on every re-arm. The Tool Layer now
 *  retires the finished row under a derived id and starts a clean row.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { RelayDatabase } from "./infra/database.js";

interface Row {
  id: string;
  instance_id: string;
  status: string;
  updated_at: string;
  [key: string]: unknown;
}

/** Minimal PostgREST-shaped fake: enough surface for ingestMeeting. */
function fakeClient(state: { rows: Row[] }) {
  let lastUpsertError: { code?: string } | null = null;
  const chain = (resolve: () => any): any => {
    const api: any = {
      select: () => api, eq: (col: string, val: unknown) => {
        api.__filter = { col, val };
        return api;
      },
      maybeSingle: async () => {
        const f = api.__filter;
        const hit = state.rows.find((r: any) => r[f.col] === f.val) ?? null;
        return { data: hit, error: null };
      },
      update: (patch: Record<string, unknown>) => ({
        eq: async (col: string, val: unknown) => {
          const hit = state.rows.find((r: any) => r[col] === val);
          if (hit) Object.assign(hit, patch);
          return { data: null, error: null };
        },
      }),
      upsert: (row: Record<string, unknown>) => ({
        select: async () => {
          const existing = state.rows.find((r) => r.instance_id === row.instance_id);
          if (existing && ["completed", "partial", "failed", "skipped"].includes(existing.status)) {
            // The DB trigger fires: terminal row cannot change status.
            lastUpsertError = { code: "23514" };
            return { data: null, error: lastUpsertError };
          }
          if (existing) Object.assign(existing, row);
          else state.rows.push({ id: `id-${state.rows.length + 1}`, ...row } as Row);
          return { data: [{ ...(existing ?? state.rows[state.rows.length - 1]) }], error: null };
        },
      }),
      then: (ok: any) => resolve().then(ok), // oxlint-disable-line unicorn/no-thenable -- PostgREST query builders are awaitable
    };
    return api;
  };
  return {
    schema: () => ({
      from: () => chain(async () => ({ data: null, error: null })),
      rpc: async () => ({ data: null, error: null }),
    }),
    rpc: async () => ({ data: null, error: null }),
  } as any;
}

function dbWith(rows: Row[]): RelayDatabase {
  const state = { rows };
  return new RelayDatabase({} as NodeJS.ProcessEnv, new Map([["relay", fakeClient(state)]]));
}

const terminalRow = (): Row => ({
  id: "meeting-1",
  instance_id: "event-abc",
  status: "partial",
  updated_at: "2026-12-10T01:00:00.000Z",
  segment_count: 42,
  native_id: "vvt-fzhe-ipa",
});

test("a finished capture can be re-armed under the same instance_id", async () => {
  const db = dbWith([terminalRow()]);
  const saved = await db.ingestMeeting({
    instance_id: "event-abc",
    native_id: "vvt-fzhe-ipa",
    status: "joining",
    platform: "google_meet",
    segment_count: 0,
  });
  assert.equal(saved.instance_id, "event-abc");
  assert.equal(saved.status, "joining");
  assert.equal(saved.segment_count, 0, "the new session starts clean");
});

test("the finished row is preserved, with its transcript count, under a derived id", async () => {
  const rows = [terminalRow()];
  const db = dbWith(rows);
  await db.ingestMeeting({ instance_id: "event-abc", native_id: "x", status: "joining" });
  const retired = rows.find((r) => r.instance_id.startsWith("event-abc#retired-"));
  assert.ok(retired, "old row keeps its identity history");
  assert.equal(retired!.status, "partial", "terminal row is never resurrected");
  assert.equal(retired!.segment_count, 42, "old transcript ownership is untouched");
});

test("repeated stop/re-arm cycles stay isolated", async () => {
  const rows = [terminalRow()];
  const db = dbWith(rows);
  for (let cycle = 0; cycle < 3; cycle += 1) {
    const live = rows.find((r) => r.instance_id === "event-abc");
    assert.ok(["completed", "partial", "failed", "skipped"].includes(String(live?.status)), `cycle ${cycle}: previous capture finished`);
    const fresh = await db.ingestMeeting({ instance_id: "event-abc", native_id: "x", status: "joining" });
    assert.equal(fresh.instance_id, "event-abc");
    assert.equal(fresh.status, "joining");
    // Simulate the capture finishing before the next arm.
    const current = rows.find((r) => r.instance_id === "event-abc")!;
    current.status = "completed";
    current.segment_count = 10 + cycle;
    current.updated_at = `2026-12-10T0${cycle + 2}:00:00.000Z`;
  }
  const retired = rows.filter((r) => r.instance_id.includes("#retired-"));
  assert.equal(retired.length, 3, "every finished capture keeps its own row");
});
