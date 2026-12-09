# @relay/scribe-capture

The Scribe capture worker. A capability-authed endpoint that
joins a meeting as relay@, taps the remote audio, transcribes it, and writes
the meeting + segments to Supabase through the Tool Layer ingest route.

## Shape

```
monitor ──POST /join──▶ worker ──join (authenticated, persistent profile)──▶ Meet/Zoom/Teams
                          │  in-page PCM tap ──▶ STT server ──▶ segments
                          └──POST /internal/transcripts──▶ Tool Layer ──▶ Supabase
```

- `POST /join` — idempotent by `instance_id`; returns immediately, capture runs
  in the background. A descriptor with `reject_reason` (or over capacity, or a
  non-provider host) writes a `failed` row without joining.
- `POST /status` / `POST /stop` — by `instance_id`.
- `GET /healthz` — no capability.

Auth: `Authorization: Bearer $RELAY_SCRIBE_WORKER_CAPABILITY`. No loopback
requirement; the capability is the boundary.

## Lifecycle

1. `join` → status `joining`.
2. Admitted → status `active`; meeting row written with `actual_start` = capture
   time zero.
3. Capture loop drains PCM every ~6s, transcribes, buffers.
4. Flush when 50 segments or 17.5s elapsed, whichever first.
5. On stop/end → final flush, `completed`; on error → `failed`; on live-meeting
   conflict → `skipped`.

The Teams mixed lane attributes the speaker from the stage-tile observer
(`teams-hints` + `teams-attribution`); any other mixed fallback writes
`speaker: null`. The per-channel Meet lane and the per-track Zoom lane bind
the resolved speaker name per channel.

## Avatar (experimental)

With `RELAY_SCRIBE_AVATAR=1` the worker publishes a silent 2D avatar as its
camera on Google Meet. The injected face answers `getUserMedia` with a canvas
video track, and each confirmed transcript segment can trigger one gesture
(`nod`, `happy`, `surprised`, `thinking`, `listen`), at most once per
`RELAY_SCRIBE_AVATAR_COOLDOWN_MS` (default 4000). The mic stays muted, and the
avatar never gates capture, naming or ingest.

## Run

```bash
# STT server (loads Parakeet int8 once)
RELAY_STT_MODEL_DIR=/data/scribe/parakeet python3 stt/parakeet_server.py &

# worker
RELAY_SCRIBE_PROFILE_DIR=/data/scribe/profile \
RELAY_INGEST_URL=http://127.0.0.1:8787/internal/transcripts \
RELAY_STT_URL=http://127.0.0.1:8090 \
pnpm --filter @relay/scribe-capture start
```

The persistent profile must be signed in as relay@ once (see
`plans/scribe-stt.md` §7). The worker never holds a database key or BFF secret.

## Landed since slice 1

The calendar monitor (`server/scribe-monitor.ts`), failure/ready notices, the
per-channel Meet lane, the per-track Zoom lane, the compose `scribe`/`stt`
services, and the `.env.ingest` / `.env.scribe` capability wiring —
deploy/run owner is `deploy/local/README.md` (Scribe section). Remaining:
chat ingress remains unsupported (Zoom ingress removed; Teams never had it).
