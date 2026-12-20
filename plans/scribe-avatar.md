# Scribe meeting avatar — handoff plan & current structure

_Authored 2026-12-09 after live VM experiments. Branch: `relay/avatar-2d-meet`
(worktree `worktrees/avatar-2d`), pushed to origin. **Not merged.** The Oracle
VM was restored to its pre-test state (`fix/agent-delivery` @ 7d47e7f, scribe
rebuilt without avatar code, avatar env flags removed). Nothing below is
deployed.*

## TL;DR

The scribe bot can publish a silent animated avatar as its Meet camera and
react to transcript keywords with gestures. Two renderers share one interface:

- **2D** (default): canvas-drawn face, ~58% scribe CPU on the 2-vCPU VM.
- **3D Broski** (opt-in): WebGL2 port of `joeblau/broski`, looks much better,
  ~162% CPU unthrottled, ~137% with a 24fps render throttle. Single-capture
  only on this VM shape.

Reaction lag (speech end → gesture): ~17s originally → ~2.6s median after the
draft + tuning changes below.

## Architecture

```
Meet audio (per-channel PCM, drained every 2s)
  → session.ts channelFeedOnce → vendored gmeet-pipeline
      → Parakeet STT (shared `stt` service)
      → sink.segment (confirmed)  ─┐
      → sink.draft   (unconfirmed) ─┴→ reactToSegment(text, segKey, segEnd, kind)
                                        → AvatarReactor (keyword rules + 4s cooldown, dedupe)
                                        → page.evaluate(window.__relayAvatar.play(gesture))

Avatar page-side (injected before navigation, addInitScript):
  2D: services/scribe-capture/src/avatar-init.ts   (string script)
  3D: services/scribe-capture/src/avatar3d.entry.ts → dist/avatar3d.bundle.js
      (esbuild IIFE via scripts/build-capture.mjs; sources in
       third_party/broski-persona-web/src, copied from
       Developer/workshop/broski-persona-web/web)
  Both: override navigator.mediaDevices.getUserMedia → canvas.captureStream(24)
        video track + silent WebAudio track; fake videoinput device;
        window.__relayAvatar = { play, state, stream }
```

Key properties:

- Same participant as the capture bot (`relay@`, authenticated). No second
  browser instance. Mic stays muted; gestures only.
- Avatar never gates capture, naming, or ingest; every failure path is
  "no gesture".
- Draft reactions are **never persisted** (confirmed segments remain the
  record). Deduped per `speaker_key:start|gesture` so a growing draft fires
  once instead of every ~4.6s.
- Fast pipeline tuning (`minAudioDuration 0.8s, submitInterval 1s,
  idleTimeoutSec 3s` vs defaults 2s/2s/15s) applies **only when avatar is
  on**; normal captures keep vendored defaults.
- Drain cadence 6s → 2s applies to all Meet/Zoom captures (spool flush and
  voice-idle checks are unaffected; downstream timers gate themselves).

## Files (branch `relay/avatar-2d-meet`)

| File | Change |
|---|---|
| `services/scribe-capture/src/avatar.ts` | Keyword→gesture reactor, cooldown, unit tests |
| `services/scribe-capture/src/avatar-init.ts` | 2D face + getUserMedia override (string script) |
| `services/scribe-capture/src/avatar3d.entry.ts` | 3D entry: lazy persona, scoped 24fps rAF throttle, same media surface |
| `third_party/broski-persona-web/` | Vendored WebGL2 port (src + generated head GLB base64, ~1 MB). **Upstream has no license file — resolve before any redistribution.** |
| `services/scribe-capture/src/session.ts` | Inject avatar before navigation; camera-on after lane start; draft+confirmed reactions; lag logging; dedupe |
| `services/scribe-capture/src/config.ts` | `RELAY_SCRIBE_AVATAR`, `RELAY_SCRIBE_AVATAR_3D`, cooldown |
| `services/scribe-capture/scripts/build-capture.mjs` | Adds `avatar3d.bundle.js` entry |
| `deploy/local/Dockerfile.scribe` | Copies broski sources into build stage |
| `compose.yaml` | Scribe env passthrough, default off |
| `services/scribe-capture/README.md` | Avatar section |

Gesture vocabulary: `nod / happy / surprised / thinking / listen`
(3D maps `happy→smile`, `thinking→think`).

## Measured numbers (Oracle VM, 2 vCPU, show playing on speaker)

All samples: `docker stats` every 10s for 2 min, single capture,
`vvt-fzhe-ipa`. Scribe CPU is % of total VM capacity (200% = 2 cores).

| Metric | 2D | 3D unthrottled | 3D @24fps throttle |
|---|---|---|---|
| Scribe CPU median | ~58% | ~162% | ~137% |
| Scribe CPU range | 47–89% (+1 spike) | 100–182% | 103–181% |
| Scribe mem | 755–867 MiB | 643–909 MiB | 630–929 MiB |
| Confirmed segments / 2 min | 47 | 15 | 13 |
| Reaction lag (draft, median) | 3.7s | 4.6s | 5.0s |

Latency evolution for isolated short phrases ("yes exactly" etc.):

- Original (confirmed-only, 6s drain, default pipeline): **~17s** median
  (16.3–17.7s, n=3). Root cause: phrases <2s audio never reached the submit
  threshold; turns flushed only at the 15s idle timeout.
- + drafts & 2s drain: drafts fire on first publish.
- + fast pipeline config (avatar-gated): **2.3–3.3s** (median 2.6s, n=3).
- Continuous speech was always ~3.5s; the idle gate only hurt short phrases.

## Gotchas discovered

1. **Global rAF throttling breaks Meet.** Throttling *all*
   `requestAnimationFrame` callbacks to 30fps starved the lobby renderer —
   join CTA never appeared in 30s. The 3D entry therefore (a) **lazy-creates**
   the persona on first video `getUserMedia`, and (b) throttles only the
   persona's own `frame` callback (name-scoped). Whether the scoped throttle
   engages in the bundle is unverified — the modest CPU delta (−15%) may
   mean Xvfb rAF was already ~30Hz. Verify with an in-page FPS counter
   before relying on it.
2. **Stale Chrome profile locks after container restart.** Killing/recreating
   scribe leaves `SingletonLock/Cookie/Socket` symlinks pointing at the dead
   container hostname; next `launchPersistentContext` fails instantly
   ("Target page, context or browser has been closed"). Fix: remove the
   three symlinks in `/data/scribe/profile/` when no Chrome is running.
   (Worth a startup guard in `start-scribe.sh` long-term.)
3. **Signed-in profile expiry.** `relay@houseof434.com` eventually hits
   Google's "Verify it's you" page; authenticated joins then stall in
   admission polling. Recovery used: temporary `x11vnc` with one-time
   password on the scribe display `:99`, bridged host→container via a small
   Python forwarder + `ssh -L` to the operator's Mac (port 15900; macOS
   Screen Sharing itself owns 5900), operator signs in via Screen Sharing,
   then VNC/forwarder/tunnel/passfile all torn down. Do not leave any of
   that running.
4. **Stop does not interrupt admission polling.** `POST /stop` sets a flag
   the admission wait doesn't check; a stuck joining session holds the
   room's dedup slot until its timeout. Restarting the container is the
   reliable reset (plus lock cleanup per #2).
5. **Draft spam.** Without dedupe, a growing draft re-fires the same gesture
   every publish (~4.6s). Dedupe key handles it; cooldown alone didn't.
6. **WebGL canvas + `<video>.play()`** stalled in local Chrome smoke tests
   (track was live; Meet consumes via WebRTC sender directly and worked).
   Don't use a `<video>` element as the health check for the 3D track.

## Recommended next steps (in order)

1. **Decide default renderer.** 2D default is safe today. For 3D on this VM:
   try 320×180 canvas + verified 24fps throttle; consider a GPU shape
   (OCI A10) if 3D becomes the face of the product. Gate 3D to
   `maxConcurrent == 1` sessions.
2. **Verify the throttle.** Add an in-page rAF-rate counter to the 3D entry
   (dev-only log) and confirm actual render fps under Xvfb; adjust scoping
   if the bundler renamed `frame`.
3. **Startup lock cleanup** in `start-scribe.sh` (see gotcha #2).
4. **License:** get Broski upstream's position, or replace with an
   in-house/Nlicensed persona before shipping beyond this deployment.
5. **Zoom/Teams parity** behind the same `__relayAvatar` surface (join flows
   differ; Meet first by design).
6. **Optional:** spoken lines (TTS → WebAudio track, unmute only while
   speaking). Note self-tile detection is still an open scribe bug
   (`plans/scribe-stt.md` §6.13.1) — fix before any speaking avatar.

## Deploy procedure (as executed)

```sh
# VM is currently restored to fix/agent-delivery. To redeploy the avatar:
cd /home/ubuntu/Relay
git fetch origin relay/avatar-2d-meet && git switch relay/avatar-2d-meet
echo "RELAY_SCRIBE_AVATAR=1" >> .env.scribe        # + RELAY_SCRIBE_AVATAR_3D=1 for 3D
docker compose build scribe
RELAY_SCRIBE_AVATAR=1 RELAY_SCRIBE_AVATAR_3D=1 docker compose up -d --force-recreate scribe
docker exec relay-scribe-1 sh -c 'rm -f /data/scribe/profile/Singleton*'
# join via the worker capability API (POST /join on :8791 inside the container),
# then watch: docker logs relay-scribe-1 | grep avatar
```

Verified locally: `pnpm --filter @relay/scribe-capture typecheck`, unit tests
73/73, `build:capture` bundle 1.0 MB. Live-verified on VM across
`avatar-test-3` … `avatar-test-12` (2D, 3D, throttled 3D).
