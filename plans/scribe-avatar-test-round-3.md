# Scribe Avatar — Round 3: Reliability Validation

_Status: in progress — live sections filled as runs complete._

**Branch:** `relay/avatar-2d-meet`
**Commit under test:** `59d9526`
**VM baseline to restore:** `main` @ `cda2bfd`

## 1. Commit tested

| | |
|---|---|
| Branch | `relay/avatar-2d-meet` |
| Round-3 changes | `59d9526` — timer-driven persona + capture re-arm |
| Prior round-2 tip | `89d4e30` |
| Worktree | `worktrees/avatar-2d` |

## 2. Background-tab rendering (P0)

### Cause

Chromium throttles `requestAnimationFrame` in hidden tabs. Both Scribe captures
share one browser context (one page per meeting), so only the active tab got
60 Hz ticks; the background tab fell to 1.3–1.5 fps in round 2 — while CPU
stayed at 98 % of the 2-vCPU budget, so it was scheduling, not saturation.

### Fix

The vendored persona loop now takes a `driver` option (`"raf"` default,
`"interval"` opt-in) and the avatar entry passes `driver: "interval"`,
`fps: <configured>`. Timers keep firing in hidden tabs because Playwright
already launches Chromium with `--disable-background-timer-throttling`,
`--disable-renderer-backgrounding`, `--disable-backgrounding-occluded-windows`.

No global browser scheduling override was introduced: the change is confined to
the persona's own loop; Meet's textures, video pipeline and rAF are untouched.
The frame gate still applies on top (it drops `gl.clear` + draws together), so
the configured FPS cap and adaptive tiers keep working.

Patch is marked `RELAY PATCH` in `third_party/broski-persona-web/src/persona.ts`;
upstream behaviour is unchanged when `driver` is omitted.

### Measured (local Chromium, two pages, one foreground + one background)

| Phase | Foreground | Background |
|---|---|---|
| Before swap | 11.9 → 11.2 fps | **11.9 → 11.5 fps** |
| After swapping focus | 11.2 fps (now background) | 10.8 fps (now foreground) |

Background/foreground parity within ~1 fps, independent of tab visibility, at
320×180 adaptive (idle/listening tiers). Target of ≥10 fps in both sessions is
met locally; production measurement is in §3.

## 3. Two-session 3D on the VM

_Pending live run._

## 4. Thirty-minute stability

_Pending live run._

## 5. `instance_id` reuse (P1)

### Root cause

`transcripts.enforce_meeting_status` (migration `0007_service_actors.sql`) makes
a terminal row immutable:

```sql
if old.status in ('completed','partial','failed','skipped')
   and new.status <> old.status then
  raise exception 'meeting status % is terminal; cannot change to %' ...
     using errcode = 'check_violation';
end if;
```

Re-arming the same calendar event reuses its `instance_id`, so the first
`/internal/transcripts` POST tried to flip a terminal row back to `joining` →
`23514` → the ingest route's generic 500 → the Scribe worker treated it as a
fatal join error and tore the session down.

### Fix (Tool Layer, `services/tool-layer/src/infra/database.ts`)

On `23514` from the upsert, when the incoming status is non-terminal, the Tool
Layer **retires** the finished row under a derived identity
(`<instance_id>#retired-<updated_at stamp>`) and retries the upsert once. The
old row keeps its status, timings, transcript count and segments; the new
capture gets a clean row under the original `instance_id`.

Why this shape:

- the terminal-row immutability guarantee is preserved (never resurrected);
- `instance_id` stays stable for the worker, receipts, notices and status calls;
- room deduplication is untouched (the live unique index only sees live rows);
- history is preserved rather than deleted or overwritten.

### Regression tests (`services/tool-layer/src/rearm.test.ts`)

| Test | Result |
|---|---|
| a finished capture can be re-armed under the same instance_id | pass |
| the finished row is preserved, with its transcript count, under a derived id | pass |
| repeated stop/re-arm cycles stay isolated (3 cycles, 3 retired rows) | pass |

## 6. Concurrency architecture

Deferred per instruction. Decision point: if §3 shows ≥10 fps in both sessions,
the existing worker-wide configuration is sufficient and no per-session renderer
selection is needed.

## 7. Licensing

**Status: not cleared. Blocking for use outside this internal deployment.**

- `GET /repos/joeblau/broski` → `"license": null`
- `GET /repos/joeblau/broski/license` → HTTP 404 (no LICENSE file)

With no license, default copyright applies: no right to copy, modify, or
redistribute. `third_party/broski-persona-web` is a derivative work of both the
head mesh (`Head.usdz`) and the ported `Shaders.metal` / `PersonaEngine`, so
shipping it — internally or otherwise — needs explicit permission.

Options, cheapest first:

1. **Written permission from the upstream author** (MIT/Apache-2.0 grant, or a
   scoped "may use within Relay"). Only option that keeps the current look
   without rework.
2. **Clean-room replacement**: CC0 geometry (e.g. Blender Human Base Meshes or a
   Poly Haven bust) plus an independently written renderer and gesture engine.
   The five gestures we use are small; the SDF eye shader would be rewritten,
   not copied. Cost: a few days, and the result will look somewhat different.
3. **2D only** until 1 or 2 lands.

### Decision (2026-12-10)

**Option 1 — request an MIT grant from the upstream author** (`joeblau/broski`).
Nothing is distributed with the Broski assets until that grant is on record
(written, in the repo's issue tracker or an email), at which point
`third_party/broski-persona-web` should carry the licence text plus a NOTICE
naming the upstream commit it was derived from.

Until then: internal testing only; do not publish, do not ship to customers, do
not push these assets to any public branch or registry.

## 8. Remaining risks

_Pending live results._

## 9. Recommendation

_Pending live results._
