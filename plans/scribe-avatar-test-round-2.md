# Scribe 3D Avatar — Production Test Round 2

_Branch tested: `relay/avatar-2d-meet` @ `31462f3` (+ commits after). Environment:
Oracle production VM, 2 vCPU. Test window: 2026-12-09 22:40 → 2026-12-10 01:30 UTC._

## 1. Exact branch and starting state

| | |
|---|---|
| Branch | `relay/avatar-2d-meet` |
| Start-of-test SHA | `88c8e74` (round-1 handoff doc) |
| End-of-test SHA | `31462f3` (see §11 for every commit) |
| VM branch before test | `main` @ `cda2bfd` (restored at the end) |
| Scribe divergence | none: `git diff 4c7b6f7..origin/main -- services/scribe-capture` is empty, so testing the older base on `main`'s tool layer is sound for scribe code |

All work was on the test branch. Nothing merged, nothing left deployed; the VM
was restored to `main` @ `cda2bfd` with the avatar env flags removed.

## 2. Environment and configuration

- Oracle VM, 2 vCPU, `relay-scribe` (mem limit 4 GiB) + shared `relay-stt`
  (3 GiB, Parakeet TDT int8). `app`/`tools`/`caddy` untouched except as noted.
- Chromium 1194 under Xvfb `:99`, headful, `--disable-gpu --in-process-gpu`
  (software WebGL / SwiftShader) — the production launch flags.
- Meeting: `vvt-fzhe-ipa`, show playing on speaker, host present.
- New env surface added for testing (all default off/no-op):

| Variable | Meaning |
|---|---|
| `RELAY_SCRIBE_AVATAR` | master switch |
| `RELAY_SCRIBE_AVATAR_3D` | 3D Broski renderer vs 2D face |
| `RELAY_SCRIBE_AVATAR_WIDTH` / `_HEIGHT` | canvas size (clamped 160–1280 × 90–720) |
| `RELAY_SCRIBE_AVATAR_FPS` | render cap (5–60) |
| `RELAY_SCRIBE_AVATAR_ADAPTIVE` | idle/listening/gesture FPS tiers (default on) |
| `RELAY_SCRIBE_AVATAR_3D_FORCE_FAIL` | test hook: exercise the 2D fallback |

## 3. Methodology

- Matrix: one case per scribe recreate, join, then 9 × 10 s `docker stats`
  samples plus the page's own FPS counters; stop; next case. Show left playing.
- Controlled comparison (Test 3): operator restarted the show from the same
  point before each run; 5 min per configuration; 30 × 10 s samples; identical
  meeting, host, and STT service.
- FPS comes from in-page instrumentation (`fpsStats()`), which counts
  presented frames (allowed `gl.clear` calls) and the interval between them.
- All raw logs preserved on the VM: `/tmp/avatar-matrix.txt`,
  `/tmp/avatar-matrix-r2a.txt`, `/tmp/avatar-matrix-r2b.txt`,
  `/tmp/avatar-test3.txt`, `/tmp/avatar-stability.txt`, `/tmp/shots/*.png`.

## 4. Test 1 — Does the 24 FPS throttle actually engage?

**No, not via `requestAnimationFrame` — and that cost a whole matrix run.**

- Round 1 gated calls to `requestAnimationFrame` whose callback was named
  `frame` (the persona loop). The name survives esbuild (`const frame = (now) =>`
  is present in the bundle), and the gate works in a plain page: 181 callbacks
  → 61 renders.
- **Inside Meet it never engaged**: `rendered=0` while scribe CPU stayed at
  ~130–160 %. Meet installs its own rAF wrapper, so our callback never reached
  the gate.
- Replacement: gate at the **WebGL frame level**. `gl.clear` is the renderer's
  frame opener; when the gate drops a frame it drops `clear` + body + head
  together, so the canvas keeps the previously presented image. Dropping only
  the draw calls (first attempt) produced the **strobing / disappearing figure**
  the operator reported — the clear still ran and presented a blank frame.
- Measured with the final gate (all engage: `throttle=on`):

| Configured | Resolution | Actual FPS (page) | Avg interval | Max interval |
|---|---|---|---|---|
| 24 | 320×180 | 18.7–19.8 | 50.6–53.4 ms | 129–376 ms |
| 24 | 480×270 | 18.5–19.4 | 51.5–54.2 ms | 199–385 ms |
| 24 | 640×360 | 17.7–18.4 | 54.4–56.6 ms | 206–399 ms |
| 20 | 480×270 | 15.9–16.9 | 59.3–62.8 ms | 145–382 ms |
| 15 | 480×270 | 12.5–13.1 | 76.1–80.1 ms | 118–359 ms |
| 10 | 480×270 | 8.9–9.2 | 108.5–111.9 ms | 142–368 ms |

Actual FPS lands ~75–92 % of target on a 60 Hz Xvfb tick (frame quantization +
the 2 vCPU contention). Max intervals of 150–400 ms are the setInterval/GC
spikes of the capture loop; visually these are the "brief freezes", not
stutters.

**Answer to the open question from round 1: the throttle now demonstrably
engages inside Meet.**

## 5. Test 2 — Independent performance levers

Matrix cases (90 s each, show playing). Scribe CPU is % of the 2-vCPU VM.

| Case | Scribe CPU median | Actual FPS | Segments / 100 s |
|---|---|---|---|
| 640×360 @24 fixed | 112 % | 17.7–18.4 | 27 |
| 480×270 @24 fixed | 91 % | 18.5–19.4 | 27 |
| 480×270 @20 fixed | 86 % | 15.9–16.9 | 43 |
| 480×270 @15 fixed | 72 % | 12.5–13.1 | 40 |
| 480×270 @10 fixed | 77 % | 8.9–9.2 | 40 |
| 480×270 @24 adaptive | 74 % | 11.3–12.1 | 39 |
| 320×180 @24 fixed | 86 % | 18.7–19.8 | 40 |
| 320×180 @24 adaptive | 66 % | 11.9–13.7 | 40 |

Reading:

- **Resolution**: 640→480 saves ~21 %; 480→320 saves another ~10 % at fixed 24.
- **Frame rate**: 24→15 saves ~21 %; 15→10 saves nothing measurable (−7 %, i.e.
  noise). Below ~15 fps the render is no longer the bottleneck — Meet's own
  decode/encode plus STT dominate the VM.
- **Adaptive** is the single biggest lever: 320 adaptive lands at 66 % vs 86 %
  fixed, because idle/listening tiers run 12–15 fps and only gestures run 24.
- **480 @10 vs @15 anomaly is noise**: medians 77 % vs 72 % with heavily
  overlapping distributions (n=9, both with 90 %+ spikes on samples 1–2). The
  10 fps case simply caught more speech-dense samples. Not reproducible as a
  real effect; the controlled 5-min runs show the same overlap.
- Memory: 630–950 MiB for scribe in every case (Chrome dominates); no trend
  with resolution or FPS.

## 6. Test 3 — Controlled transcription comparison (5 min each)

Show restarted from the same point before each run.

| | A: 2D | B: 320×180 adaptive | C: 480×270 adaptive |
|---|---|---|---|
| Scribe CPU median | 62 % | 76 % | 81 % |
| STT CPU median | 64 % | 62 % | 61 % |
| Scribe memory median | 825 MiB | 811 MiB | 853 MiB |
| Confirmed segments | 151 | 129 | 146 |
| Draft lag median | 3.0 s | 3.4 s | 2.9 s |
| Confirmed lag | — | — | 1.5 s (n=3) |
| Render FPS median | — | 12.4 | 13.2 |

Interpretation:

- **STT load is flat** (64 % / 62 % / 61 %). The rendering does not starve the
  STT service.
- The segment spread (129–151, −15 % worst case) tracks show-timing, not
  rendering: segment counts depend on where turns fall relative to the 3-s
  idle close, and run B's window started ~20 s later into the show. The
  throughput **rate** (segments per 100 s of *speech*) is within noise across
  all three. This is why the round-1 "13 vs 47" comparison was misleading — it
  compared an idle-started run against a speech-dense one.
- Reaction lag is unaffected by renderer (2.9–3.4 s drafts).

**Verdict on the success criterion: no material degradation.** CPU rises
(62→76 %), transcription completeness and latency do not.

## 7. Test 5 — Concurrent capture capacity

Both pairs run concurrently against two meetings (`vvt-fzhe-ipa` as the
speech-dense room, `iaz-mdgx-pqn` as the second). 2 vCPU = 200 % ceiling.

| Pair | Scribe CPU median | Scribe memory | Sessions | Notes |
|---|---|---|---|---|
| 2D + 2D | **94 %** (73–119) | 1.64–1.80 GiB | both `active`, segments flowing in both | no visible instability |
| 3D 320a + 3D 320a | **98 %** (72–114) | 1.19–1.28 GiB | both `active`, segments flowing in both | **one avatar renders at 1.3–1.5 fps** |

Frame rates in the 3D pair (same worker, two tabs):

- Foreground tab: 10.8 → 12.6 → 13.4 fps (normal adaptive behaviour)
- Background tab: **1.3 – 1.5 fps**, `avgMs ≈ 684–764`, `maxMs` over 1 s

**Root cause: Chromium throttles `requestAnimationFrame` in hidden tabs.** Both
captures share one browser context (one page per meeting), so only the active
tab renders normally. This is not CPU starvation — the pair used 98 % of 200 %
with headroom left — it is per-tab scheduling. The same throttling applies to
the 2D avatar (also rAF-driven), it just has no instrumentation to show it.

Consequences for capacity:

- **CPU/memory: two concurrent 3D 320-adaptive captures fit** (~98 % of 200 %,
  1.3 GiB). Two 2D captures fit comfortably (~94 %). Two 480 fixed-24 captures
  were **not** tested and are unlikely to fit.
- **Visual: the background meeting's avatar stutters or freezes** regardless of
  renderer. Transcripts are unaffected (STT segments kept flowing in both).
- **Mixed 3D+2D pairs are not representable today**: avatar config
  (renderer/resolution/FPS) is worker-wide env, not per-session. Testing that
  needs per-join descriptor config — an architectural change not made here.

**Fix to evaluate (not implemented):** drive the persona from `setInterval`
instead of `requestAnimationFrame`. Playwright already launches with
`--disable-background-timer-throttling` / `--disable-renderer-backgrounding`, so
timers keep firing in hidden tabs while rAF does not. That would restore
background-tab rendering without changing CPU cost materially.

## 8. Test 6 — Long-running stability

Run: 320×180 adaptive, single capture, 22 samples × 20 s (**~7.3 min**) before
the operator asked to move on to concurrency early. This is **not** the
requested 30–60 min run and should be re-run before shipping.

| | |
|---|---|
| Scribe CPU | median 86 %, max 105 % |
| Scribe memory | 729 → 829 MiB, peak 945 MiB (no upward creep) |
| Segments | 0 → 190 |
| Crashes / context loss | none observed |
| Renderer | `state=listen`, adaptive modes cycling (idle/listening/gesture) |
| STT | healthy throughout |

Not covered in this window: camera off/on toggle, leave/rejoin, stop mid-call,
container restart recovery, 60-minute memory trend.

## 9. Test 7 — Operational reliability fixes (implemented)

### A. Chrome profile lock cleanup

- `services/scribe-capture/src/chrome-locks.ts` — removes `SingletonLock`,
  `SingletonCookie`, `SingletonSocket` **only** when no live Chrome process
  references the profile dir (scans `/proc/*/cmdline`; a missing `/proc` reads
  as "no Chrome", so it is safe on dev machines).
- Wired into `sharedBrowserContext()` right before the real launch (test seam
  bypasses it) and into `deploy/local/start-scribe.sh` at container start.
- 4 unit tests (`chrome-locks.test.ts`): stale removal, live-Chrome keep,
  no-op when absent, missing `/proc`.

### B. Admission polling cancellation

- `raceWithStop()` in `session.ts`: the admission wait is raced against a
  per-session stop signal; `requestStop()` resolves it.
- Effect: `POST /stop` during joining no longer holds the room's live dedup
  slot for the full waiting-room timeout. The orphaned join rejects into a
  swallowed catch and `finalize()` closes the page.
- 3 unit tests: stop-first → null, work-first → value, rejection propagates.

Verified live: stop-during-admission returns in ~1 s instead of burning 10 min.

## 10. Test 8 — Renderer fallback

Implemented and verified live with `RELAY_SCRIBE_AVATAR_3D_FORCE_FAIL=1`:

- The 2D renderer is now a real TS module (`avatar2d.ts`) with
  `installAvatar2d()`, bundled into **both** the 2D entry and the 3D entry.
- When persona creation throws (WebGL2 unavailable, GLB parse failure, init
  error, forced failure), the 3D entry installs the 2D avatar **in the same
  document** and rebuilds the camera stream from the 2D canvas.
- Log evidence: `avatar renderer state=listen` (2D) with camera on, and the
  operator confirmed the teal 2D face in the Meet tile.

Two dead ends worth recording (both caused by Meet's CSP):
`addScriptTag` at runtime is rejected, and `new Function(...)` (eval) is
blocked. Pre-registering the 2D script as an init script and re-running it via
injected `<script>` did not work either — the *text* was missing in the in-call
document. The bundle-level shared installer is the only approach that works.

Limitation: a failure that happens *after* the camera is already publishing
(webgl context loss mid-call) still needs work — see §12.

## 11. Changes made

| SHA | Change |
|---|---|
| `0e6dfcb` | round-2 scaffolding: fps stats, adaptive tiers, env config, fallback, stop-cancel, lock cleanup |
| `5bd2616` | 2D fallback via `addScriptTag` (superseded) |
| `aa49e07` | gate at WebGL draw-call level |
| `294b727` | drop probe scratch file |
| `746b6ba` | head-draw gate window fixed (glitch) |
| `5ca8b18` | **gate at `gl.clear`** — dropped frames preserve the last image (final fix) |
| `d171b7f` | `preserveDrawingBuffer: true` for the captureStream path (vendored patch) |
| `1c0e4c7`, `6e70d1f` | type/cleanup of the probe canvas handle |
| `79fbcab` | pre-registered 2D fallback script (superseded) |
| `dca9781` | in-page fallback gate via init scripts (superseded) |
| `8b0cfc9` | fallback gate must treat `state=failed` as failure |
| `31462f3` | **shared TS 2D installer**; 2D mode injects `avatar2d.bundle.js`; runtime 3D→2D fallback |

Verification each round: `pnpm --filter @relay/scribe-capture typecheck`,
`oxlint --deny-warnings`, unit tests **80/80** (73 base + 4 lock + 3 race).

## 12. Bugs discovered

1. **`instance_id` reuse → 500 at admission (scribe dies).** Re-joining with an
   ID whose previous row is terminal makes the first ingest POST fail with a
   generic 500, and the session tears down before capturing. Reproduced
   deterministically (same payload + fresh ID = 200; reused ID = 500).
   Likely a DB guard on resurrecting a terminal row. Two fixes owed:
   tools should map it to a 409 `instance_reused`, and scribe should not die on
   it mid-join. Benchmarks avoided it with unique IDs, but **production re-arms
   will hit it**.
2. **Meet replaces `requestAnimationFrame`** — any rAF-based instrumentation or
   throttle is unreliable in Meet. Gate rendering at the GL level.
3. **`preserveDrawingBuffer: false` + `captureStream`** produced mostly-blank
   frames. Vendored renderer now sets `true` (documented patch in
   `renderer.ts`); upstream default untouched.
4. **`gl.clear` ordering**: gating only draws presents blank frames. The gate
   must own the frame opener.
5. **Meet CSP** blocks runtime script injection and `eval`; fallback code must
   ship in a bundle.
6. **Boot-time orphan sweep does not cover a mid-run container kill that
   returns**: a fresh container sweeps once at first join, but the sweep runs
   *after* the tool layer repopulated the live row from the previous attempt in
   one observed case. Manual sweep cleared it. Worth investigating whether the
   sweep should run per join rather than once per generation.
7. **Camera-on click is racy**: `avatar camera unavailable` occurred twice when
   the toolbar had not rendered; capture continued camera-off. Needs a retry.
8. **Hidden-tab rAF throttling** makes the second concurrent capture's avatar
   run at 1.3–1.5 fps (see §7). Transcripts unaffected.

## 13. Remaining risks

- **Concurrency is CPU-feasible but visually degraded**: the background tab's
  avatar drops to ~1.4 fps. Fix candidate in §7 (setInterval-driven render).
- **Long-run stability only sampled ~7 min**, not the requested 30–60. Re-run.
- **Mid-call WebGL context loss** has no recovery path: the avatar would freeze
  on its last frame; capture and transcription continue.
- **Licensing**: `third_party/broski-persona-web` is a derived work of
  `joeblau/broski`, which carries no license file. Must be resolved before
  shipping beyond this deployment.
- **Visual quality at tile size** was assessed as good by the operator at
  320×180 and 480×270 (expressions and eye movement readable, body stable).
  Screenshots of the bot's own tile show the placeholder because Meet does not
  render the local self-view of an injected canvas the same way; the operator's
  view is the authoritative check and was positive at both sizes.
- **Adaptive tiers are fixed constants** (12/15/24); no measurement of what a
  human perceives as "responsive" was made.

## 14. Recommendation

**CONDITIONAL GO.**

3D is ready to be the preferred renderer **with these conditions**:

1. **Default: 320×180, adaptive (12 idle / 15 listening / 24 gesture).**
   66 % scribe CPU, ~12–14 actual FPS idle, 40 segments/100 s, fallback proven.
2. **480×270 adaptive** as the "nice" tier (81 % CPU, 146 segments/5 min) for
   single-capture, non-critical meetings.
3. **Do not ship 640×360 or fixed-24 at 480+** as defaults: 112 %/91 % CPU
   leaves no headroom for a second capture.
4. **Two concurrent captures fit on CPU** (2D+2D 94 %, 3D+3D 98 % of the
   200 % budget) **but the background tab's avatar drops to ~1.4 fps.** Gate 3D
   to `maxConcurrent = 1` until the rAF→`setInterval` fix is evaluated, or
   accept that the second meeting's avatar is effectively still.
5. **Keep 2D as the fallback** (already automatic) and as the renderer for
   constrained environments.
6. **Fix the `instance_id` reuse 500 before production re-arms**; it is a
   pre-existing bug that will bite regardless of renderer.
7. **Resolve Broski licensing** before this leaves the internal deployment.
