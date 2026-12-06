#!/usr/bin/env bash
# One entry point for the video skill. It deliberately takes NO arguments:
# Relay's command approval is keyed on the exact command, working directory and
# engine, so a stable invocation means one approval covers every video in that
# conversation. The request comes from .video/job.json, written by the model.
#
# Outputs (normal thread files, listed in Files):
#   video-<slug>-<hash>/probe.txt · probe.json
#   video-<slug>-<hash>/transcript.txt · timeline.json
#   video-<slug>-<hash>/frames/frame-NNNN-at-mm-ss.jpg · at-mm-ss.jpg
#   video-<slug>-<hash>/ocr.txt · sheet.jpg
# Temporary WAVs, chunks and raw extracts live under .video/runs/<hash>/ (a
# dot-directory the Files library skips) and are removed on exit.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TOOLS="$ROOT/tools.mjs"
NODE="${NODE:-node}"
WORK="$PWD"
JOB="$WORK/.video/job.json"

die() { printf '%s\n' "$1" >&2; exit 2; }

command -v "$NODE" >/dev/null 2>&1 || die "node is required for the video skill but was not found."
command -v ffmpeg >/dev/null 2>&1 || die "ffmpeg is not installed in this Relay runtime, so video analysis is unavailable."
command -v ffprobe >/dev/null 2>&1 || die "ffprobe is not installed in this Relay runtime, so video analysis is unavailable."
[ -f "$JOB" ] || die "write .video/job.json in this conversation's folder first (see the video skill)."

# Per-platform timeout. macOS has no coreutils `timeout` by default; a missing
# guard must not break the run, only drop the ceiling.
if command -v timeout >/dev/null 2>&1; then
  run_timeout() { local secs="$1"; shift; timeout "$secs" "$@"; }
else
  run_timeout() { shift; "$@"; }
fi

SRC=""
SLUG=""
HASH=""
OUT=""
RUN=""

# Take the conversation lock before reading the request: one run per
# conversation, and the snapshot below is what this run works from.
mkdir -p "$WORK/.video"
LOCK="$WORK/.video/.lock"
if ! mkdir "$LOCK" 2>/dev/null; then
  die "another video job is already running in this conversation; wait for it to finish."
fi
JOB_RUN=""
cleanup() {
  if [ -n "$RUN" ]; then rm -rf "$RUN"; fi
  if [ -n "$JOB_RUN" ]; then rm -f "$JOB_RUN"; fi
  rmdir "$LOCK" 2>/dev/null || true
}
trap cleanup EXIT
JOB_RUN="$WORK/.video/job.running.json"
cp "$JOB" "$JOB_RUN"
export RELAY_VIDEO_JOB="$JOB_RUN"

SRC="$("$NODE" "$TOOLS" source)"
SLUG="$("$NODE" "$TOOLS" slug)"
HASH="$("$NODE" "$TOOLS" hash)"
OUT="$WORK/video-$SLUG-$HASH"
RUN="$WORK/.video/runs/$HASH"

# A rewrite that landed while the lock was being taken would make the actions
# and the source come from different requests; refuse rather than mix them.
cmp -s "$JOB" "$JOB_RUN" || die "the job file changed while this run started; write it again and rerun."

mkdir -p "$OUT/frames"
# A crashed previous run for this same job left temp files; they are ours.
rm -rf "$RUN"
mkdir -p "$RUN"

DUR=""
ACTIONS="$("$NODE" "$TOOLS" actions)"
PROBED=0

do_probe() {
  if [ "$PROBED" -eq 1 ]; then return 0; fi
  run_timeout 120 ffprobe -v error -print_format json -show_format -show_streams "$SRC" > "$RUN/probe.json"
  "$NODE" "$TOOLS" probe "$RUN/probe.json" > "$OUT/probe.txt"
  cp "$RUN/probe.json" "$OUT/probe.json"
  DUR="$("$NODE" "$TOOLS" duration "$RUN/probe.json")"
  PROBED=1
  printf 'probe: %s · %sx%s\n' \
    "$(sed -n 's/^duration_human=//p' "$OUT/probe.txt")" \
    "$(sed -n 's/^width=//p' "$OUT/probe.txt")" \
    "$(sed -n 's/^height=//p' "$OUT/probe.txt")"
}

while IFS= read -r action; do
  [ -n "$action" ] || continue
  case "$action" in
    probe)
      do_probe
      ;;
    audio)
      do_probe
      if ! grep -q '^audio=yes$' "$OUT/probe.txt"; then
        printf 'audio: this recording has no audio track\n'
        continue
      fi
      run_timeout 900 ffmpeg -nostdin -y -loglevel error -i "$SRC" -vn -ac 1 -ar 16000 -c:a pcm_s16le "$RUN/audio.wav"
      ;;
    transcribe)
      do_probe
      if [ -s "$OUT/transcript.txt" ] && [ -s "$OUT/timeline.json" ]; then
        printf 'transcribe: reusing %s\n' "$OUT/transcript.txt"
        continue
      fi
      if [ ! -f "$RUN/audio.wav" ]; then
        if ! grep -q '^audio=yes$' "$OUT/probe.txt" 2>/dev/null; then
          printf 'transcribe: skipped, no audio track\n'
          continue
        fi
        run_timeout 900 ffmpeg -nostdin -y -loglevel error -i "$SRC" -vn -ac 1 -ar 16000 -c:a pcm_s16le "$RUN/audio.wav"
      fi
      mkdir -p "$RUN/chunks"
      run_timeout 900 ffmpeg -nostdin -y -loglevel error -i "$RUN/audio.wav" -f segment -segment_time 60 -reset_timestamps 1 "$RUN/chunks/chunk-%03d.wav"
      : > "$RUN/segments.tsv"
      stt_failed=0
      for chunk in "$RUN"/chunks/chunk-*.wav; do
        [ -e "$chunk" ] || continue
        base="$(basename "$chunk" .wav)"
        index="${base#chunk-}"
        index="${index#0}"
        [ -n "$index" ] || index=0
        start=$((10#$index * 60))
        if text="$("$NODE" "$TOOLS" stt "$chunk" 2>"$RUN/stt.err")"; then
          text="$(printf '%s' "$text" | tr '\r\t\n' '   ' | tr -s ' ')"
          if [ -n "$text" ]; then
            printf '%s\t%s\n' "$start" "$text" >> "$RUN/segments.tsv"
          fi
        else
          cat "$RUN/stt.err" >&2
          stt_failed=1
          break
        fi
      done
      if [ -s "$RUN/segments.tsv" ]; then
        "$NODE" "$TOOLS" merge-transcript "$RUN/segments.tsv" "$OUT/transcript.txt" "$OUT/timeline.json"
        printf 'transcribe: %s\n' "$OUT/transcript.txt"
      else
        printf 'transcribe: no speech was transcribed\n'
      fi
      [ "$stt_failed" -eq 0 ] || printf 'transcribe: stopped at the first unavailable chunk (see above)\n'
      ;;
    frames)
      do_probe
      rm -rf "$RUN/rep" "$RUN/at"
      mkdir -p "$RUN/rep" "$RUN/at"
      : > "$RUN/frames.tsv"
      while IFS=$'\t' read -r kind idx secs; do
        [ -n "$kind" ] || continue
        if [ "$kind" = "rep" ]; then
          target="$RUN/rep/frame-$idx.jpg"
        else
          target="$RUN/at/at-$idx.jpg"
        fi
        run_timeout 180 ffmpeg -nostdin -y -loglevel error -ss "$secs" -i "$SRC" -frames:v 1 -vf "scale='min(1280,iw)':-2" -q:v 3 "$target"
        printf '%s\t%s\t%s\t%s\n' "$kind" "$idx" "$secs" "$target" >> "$RUN/frames.tsv"
      done < <("$NODE" "$TOOLS" plan "$DUR")
      while IFS=$'\t' read -r kind idx secs path; do
        [ -n "$kind" ] || continue
        stamp="$("$NODE" "$TOOLS" ts "$secs" | tr ':' '-')"
        if [ "$kind" = "rep" ]; then
          cp "$path" "$OUT/frames/frame-$idx-at-$stamp.jpg"
        else
          cp "$path" "$OUT/frames/at-$stamp.jpg"
        fi
      done < "$RUN/frames.tsv"
      printf 'frames: %s\n' "$OUT/frames"
      ;;
    ocr)
      if ! command -v tesseract >/dev/null 2>&1; then
        printf 'ocr: tesseract is not installed in this Relay runtime; skipping screen text\n'
        continue
      fi
      if [ -s "$OUT/ocr.txt" ]; then
        printf 'ocr: reusing %s\n' "$OUT/ocr.txt"
        continue
      fi
      [ -s "$RUN/frames.tsv" ] || continue
      : > "$RUN/ocr.tsv"
      while IFS=$'\t' read -r kind idx secs path; do
        [ -n "$kind" ] || continue
        text="$(run_timeout 120 tesseract "$path" stdout --psm 3 2>/dev/null | tr '\r' ' ' | tr '\n' ' ' | tr '\t' ' ' | tr -s ' ' || true)"
        printf '%s\t%s\n' "$secs" "$text" >> "$RUN/ocr.tsv"
      done < "$RUN/frames.tsv"
      "$NODE" "$TOOLS" merge-ocr "$RUN/ocr.tsv" "$OUT/ocr.txt" >/dev/null
      printf 'ocr: %s\n' "$OUT/ocr.txt"
      ;;
    sheet)
      if [ -s "$OUT/sheet.jpg" ]; then
        printf 'sheet: reusing %s\n' "$OUT/sheet.jpg"
        continue
      fi
      count="$(find "$RUN/rep" -name 'frame-*.jpg' -type f 2>/dev/null | wc -l | tr -d ' ')"
      if [ "${count:-0}" -eq 0 ]; then
        printf 'sheet: no representative frames were extracted\n'
        continue
      fi
      cols=4
      if [ "$count" -lt 4 ]; then cols="$count"; fi
      rows=$(((count + cols - 1) / cols))
      run_timeout 180 ffmpeg -nostdin -y -loglevel error -i "$RUN/rep/frame-%04d.jpg" -vf "scale=320:-1,tile=${cols}x${rows}:padding=8:margin=8" -frames:v 1 "$OUT/sheet.jpg"
      printf 'sheet: %s\n' "$OUT/sheet.jpg"
      ;;
    *)
      die "unknown action: $action"
      ;;
  esac
done <<< "$ACTIONS"

printf 'done: %s\n' "$OUT"
