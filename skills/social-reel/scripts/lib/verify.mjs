// Check a rendered MP4 against its EDL: streams, duration, audio, container
// faststart, black/freeze spans, and integrated loudness.

import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { resolve } from "node:path";

import { normalizeEdl, timelineOf, totalDuration } from "./edl.mjs";
import { FFMPEG, ffprobeJson, ReelError, run } from "./ffmpeg.mjs";

export function parseBlackIntervals(stderr) {
  const intervals = [];
  for (const match of String(stderr).matchAll(/black_start:([\d.]+)\s+black_end:([\d.]+)/g)) {
    intervals.push({ start: Number(match[1]), end: Number(match[2]) });
  }
  return intervals;
}

export function parseFreezeIntervals(stderr, total) {
  const intervals = [];
  let open = null;
  for (const line of String(stderr).split(/\r?\n/)) {
    const start = /freeze_start:\s*([\d.]+)/.exec(line);
    if (start) {
      if (open !== null) intervals.push({ start: open, end: Number(start[1]) });
      open = Number(start[1]);
      continue;
    }
    const end = /freeze_end:\s*([\d.]+)/.exec(line);
    if (end && open !== null) {
      intervals.push({ start: open, end: Number(end[1]) });
      open = null;
    }
  }
  if (open !== null) intervals.push({ start: open, end: total });
  return intervals.filter((interval) => interval.end > interval.start);
}

function overlap(aStart, aEnd, bStart, bEnd) {
  return Math.max(0, Math.min(aEnd, bEnd) - Math.max(aStart, bStart));
}

export function outsideDuration(start, end, allowed) {
  let covered = 0;
  for (const interval of allowed) covered += overlap(start, end, interval.start, interval.end);
  return Math.max(0, (end - start) - covered);
}

export function isFaststart(file) {
  const fd = openSync(file, "r");
  try {
    const size = statSync(file).size;
    let offset = 0;
    let moov = null;
    let mdat = null;
    const header = Buffer.alloc(16);
    while (offset + 8 <= size) {
      const read = readSync(fd, header, 0, 16, offset);
      if (read < 8) break;
      let boxSize = header.readUInt32BE(0);
      const type = header.toString("ascii", 4, 8);
      let headerSize = 8;
      if (boxSize === 1) {
        if (read < 16) break;
        boxSize = Number(header.readBigUInt64BE(8));
        headerSize = 16;
      } else if (boxSize === 0) {
        boxSize = size - offset;
      }
      if (boxSize < headerSize) break;
      if (type === "moov" && moov === null) moov = offset;
      if (type === "mdat" && mdat === null) mdat = offset;
      if (moov !== null && mdat !== null) break;
      offset += boxSize;
    }
    return moov !== null && (mdat === null || moov < mdat);
  } finally {
    closeSync(fd);
  }
}

export function parseLoudness(stderr) {
  const integrated = [...String(stderr).matchAll(/I:\s+(-?[\d.]+)\s+LUFS/g)].map((match) => Number(match[1]));
  const peaks = [...String(stderr).matchAll(/Peak:\s+(-?[\d.]+)\s+dBFS/g)].map((match) => Number(match[1]));
  return {
    integrated: integrated.length ? integrated[integrated.length - 1] : null,
    truePeak: peaks.length ? peaks[peaks.length - 1] : null,
  };
}

function frameRate(stream) {
  const value = stream?.avg_frame_rate ?? stream?.r_frame_rate ?? "";
  if (typeof value !== "string" || !value.includes("/")) return Number(value) || 0;
  const [num, den] = value.split("/").map(Number);
  return den ? num / den : 0;
}

export function verifyOutput({ cwd, edlPath, outPath }) {
  if (!outPath) throw new ReelError("--out is required");
  const edlAbs = resolve(cwd, edlPath);
  if (!existsSync(edlAbs)) throw new ReelError(`EDL file not found: ${edlPath}`);
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(edlAbs, "utf8"));
  } catch (error) {
    throw new ReelError(`EDL is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  const edl = normalizeEdl(parsed);
  const outAbs = resolve(cwd, outPath);
  if (!existsSync(outAbs)) throw new ReelError(`output file not found: ${outPath}`);

  const checks = [];
  const issues = [];
  const add = (name, ok, detail) => {
    checks.push({ name, ok: Boolean(ok), detail });
    if (!ok) issues.push(`${name}: ${detail}`);
  };

  const raw = ffprobeJson(outAbs);
  const video = (raw.streams ?? []).find((stream) => stream.codec_type === "video");
  const audio = (raw.streams ?? []).find((stream) => stream.codec_type === "audio");
  const formatDuration = Number(raw.format?.duration ?? 0);
  const expected = totalDuration(edl);
  const { width: W, height: H, fps: F } = edl.output;

  add("video stream", video?.codec_name === "h264", video ? `codec=${video.codec_name}` : "no video stream");
  add("resolution", video?.width === W && video?.height === H, video ? `${video.width}x${video.height}, expected ${W}x${H}` : "missing video");
  const measuredFps = frameRate(video);
  add("frame rate", Math.abs(measuredFps - F) <= 0.05, `${Math.round(measuredFps * 1000) / 1000} fps, expected ${F}`);
  add("pixel format", video?.pix_fmt === "yuv420p", `pix_fmt=${video?.pix_fmt}`);
  add("audio stream", audio?.codec_name === "aac" && Number(audio?.sample_rate) === 48000 && Number(audio?.channels) === 2,
    audio ? `codec=${audio.codec_name} rate=${audio.sample_rate} channels=${audio.channels}` : "no audio stream");
  add("duration", Math.abs(formatDuration - expected) <= 0.25, `${formatDuration.toFixed(2)}s, expected ${expected.toFixed(2)}s`);
  const videoDuration = Number(video?.duration ?? formatDuration);
  const audioDuration = Number(audio?.duration ?? formatDuration);
  add("audio covers video", audioDuration >= videoDuration - 0.05, `audio ${audioDuration.toFixed(2)}s, video ${videoDuration.toFixed(2)}s`);
  add("faststart", isFaststart(outAbs), "moov atom must precede mdat");

  const timeline = timelineOf(edl);
  const cardIntervals = timeline.filter((entry) => entry.kind === "card");
  const stillIntervals = timeline.filter((entry) => entry.kind === "card" || entry.kind === "photo");

  const blackRun = run(FFMPEG, ["-hide_banner", "-nostdin", "-i", outAbs, "-vf", "blackdetect=d=0.3:pix_th=0.10", "-an", "-f", "null", "-"]);
  const black = parseBlackIntervals(blackRun.stderr);
  const unexpectedBlack = black.filter((interval) => outsideDuration(interval.start, interval.end, cardIntervals) > 0.15);
  add("no unexpected black", unexpectedBlack.length === 0,
    black.length ? `black spans ${black.map((span) => `${span.start.toFixed(2)}-${span.end.toFixed(2)}`).join(", ")}` : "none");

  const freezeRun = run(FFMPEG, ["-hide_banner", "-nostdin", "-i", outAbs, "-vf", "freezedetect=n=-60dB:d=1.0", "-an", "-f", "null", "-"]);
  const freezes = parseFreezeIntervals(freezeRun.stderr, formatDuration);
  const unexpectedFreeze = freezes.filter((interval) => outsideDuration(interval.start, interval.end, stillIntervals) > 0.2);
  add("no unexpected freeze", unexpectedFreeze.length === 0,
    freezes.length ? `freeze spans ${freezes.map((span) => `${span.start.toFixed(2)}-${span.end.toFixed(2)}`).join(", ")}` : "none");

  const volumeRun = run(FFMPEG, ["-hide_banner", "-nostdin", "-i", outAbs, "-af", "volumedetect", "-vn", "-f", "null", "-"]);
  const maxVolumeMatch = /max_volume:\s*(-?[\d.]+) dB/.exec(volumeRun.stderr);
  const maxVolume = maxVolumeMatch ? Number(maxVolumeMatch[1]) : null;
  const silent = maxVolume === null || maxVolume <= -60;
  const loudnessRun = run(FFMPEG, ["-hide_banner", "-nostdin", "-i", outAbs, "-af", "ebur128=peak=true", "-vn", "-f", "null", "-"]);
  const loudness = parseLoudness(loudnessRun.stderr);
  if (silent) {
    add("loudness", true, "audio is silent; loudness not evaluated");
  } else {
    add("loudness", loudness.integrated !== null && Math.abs(loudness.integrated - edl.audio.loudnessTarget) <= 2,
      loudness.integrated === null ? "could not measure integrated loudness" : `${loudness.integrated} LUFS, target ${edl.audio.loudnessTarget} ± 2`);
    add("true peak", loudness.truePeak !== null && loudness.truePeak <= edl.audio.truePeak + 0.7,
      loudness.truePeak === null ? "could not measure true peak" : `${loudness.truePeak} dBFS, limit ${edl.audio.truePeak + 0.7}`);
  }

  return {
    ok: issues.length === 0,
    output: outPath,
    checks,
    issues,
    summary: {
      duration: Math.round(formatDuration * 1000) / 1000,
      width: video?.width,
      height: video?.height,
      fps: Math.round(measuredFps * 1000) / 1000,
      integratedLufs: silent ? null : loudness.integrated,
      truePeakDbfs: silent ? null : loudness.truePeak,
    },
  };
}
