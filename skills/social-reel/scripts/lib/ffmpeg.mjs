// Thin ffmpeg/ffprobe wrappers: process execution, media facts and fonts.

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

export const FFMPEG = process.env.REEL_FFMPEG?.trim() || "ffmpeg";
export const FFPROBE = process.env.REEL_FFPROBE?.trim() || "ffprobe";

export class ReelError extends Error {
  constructor(message, details) {
    super(message);
    this.name = "ReelError";
    this.details = details;
  }
}

export function run(bin, args, options = {}) {
  const result = spawnSync(bin, args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    cwd: options.cwd,
    env: process.env,
    timeout: options.timeout ?? 0,
  });
  if (result.error) {
    const hint = result.error.code === "ENOENT" ? ` (${bin} is not installed or not on PATH)` : "";
    throw new ReelError(`${bin} could not start${hint}: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const stderr = (result.stderr || "").trim();
    throw new ReelError(`${bin} exited with code ${result.status}: ${stderr.slice(-2400)}`, {
      stdout: result.stdout ?? "",
      stderr,
    });
  }
  return { stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

export function ffprobeJson(file) {
  const { stdout } = run(FFPROBE, ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", file]);
  try {
    return JSON.parse(stdout);
  } catch {
    throw new ReelError(`ffprobe did not return JSON for ${file}`);
  }
}

const IMAGE_EXTS = new Set([".jpg", ".jpeg", ".png", ".webp", ".bmp", ".tif", ".tiff", ".heic", ".heif"]);
const IMAGE_CODECS = new Set(["mjpeg", "png", "webp", "bmp", "tiff"]);
const MOV_CONTAINERS = ["mov", "mp4", "matroska", "webm", "avi", "mpegts", "flv"];

function extensionOf(file) {
  const match = /\.([a-z0-9]+)$/i.exec(file);
  return match ? `.${match[1].toLowerCase()}` : "";
}

function rotationOf(stream) {
  const sideData = Array.isArray(stream?.side_data_list) ? stream.side_data_list : [];
  const rotation = sideData.find((entry) => entry && typeof entry.rotation === "number")?.rotation
    ?? Number(stream?.tags?.rotate ?? 0);
  if (!Number.isFinite(rotation)) return 0;
  return ((Math.round(rotation) % 360) + 360) % 360;
}

function parseRate(value) {
  if (typeof value !== "string" || !value.includes("/")) return Number(value) || 0;
  const [num, den] = value.split("/").map(Number);
  if (!num || !den) return 0;
  return num / den;
}

/** Facts the renderer and probe need about one media file. */
export function probeMedia(file) {
  const raw = ffprobeJson(file);
  const video = (raw.streams ?? []).find((stream) => stream.codec_type === "video");
  const audio = (raw.streams ?? []).find((stream) => stream.codec_type === "audio");
  if (!video) throw new ReelError(`no video or image stream in ${file}`);
  const rotation = rotationOf(video);
  let width = Number(video.width) || 0;
  let height = Number(video.height) || 0;
  if (rotation === 90 || rotation === 270) [width, height] = [height, width];
  if (!(width > 0) || !(height > 0)) throw new ReelError(`could not read dimensions of ${file}`);
  const formatNames = String(raw.format?.format_name ?? "").split(",").filter(Boolean);
  const image = IMAGE_EXTS.has(extensionOf(file))
    || (!formatNames.some((name) => MOV_CONTAINERS.includes(name)) && IMAGE_CODECS.has(video.codec_name));
  const duration = Number(raw.format?.duration ?? video.duration ?? 0) || 0;
  const fps = image ? 0 : parseRate(video.avg_frame_rate) || parseRate(video.r_frame_rate) || 30;
  const createdTime = raw.format?.tags?.creation_time ?? video.tags?.creation_time ?? null;
  return {
    kind: image ? "image" : "video",
    width,
    height,
    duration: image ? 0 : duration,
    fps: image ? 0 : Math.round(fps * 1000) / 1000,
    hasAudio: Boolean(audio),
    codec: video.codec_name ? String(video.codec_name) : "unknown",
    createdTime,
    rotation,
  };
}

const filterCache = new Map();

export function hasFilter(name) {
  if (filterCache.has(name)) return filterCache.get(name);
  const result = spawnSync(FFMPEG, ["-hide_banner", "-filters"], { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
  const present = result.status === 0 && new RegExp(`\\s${name}\\s`).test(result.stdout || "");
  filterCache.set(name, present);
  return present;
}

export function requireFilters(names) {
  const missing = [...new Set(names)].filter((name) => !hasFilter(name));
  if (missing.length) {
    throw new ReelError(`this ffmpeg build is missing required filters: ${missing.join(", ")}. Install an ffmpeg with libfreetype/libass support.`);
  }
}

const FONT_CANDIDATES = [
  "/usr/share/fonts/truetype/freefont/FreeSansBold.ttf",
  "/usr/share/fonts/truetype/freefont/FreeSans.ttf",
  "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
  "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
  "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
  "/System/Library/Fonts/Supplemental/Arial.ttf",
];

export function defaultFont() {
  const configured = process.env.REEL_FONT?.trim();
  if (configured && existsSync(configured)) return configured;
  return FONT_CANDIDATES.find((candidate) => existsSync(candidate)) ?? null;
}

/** Measure an encoded file's audio: silent flag, integrated loudness (LUFS)
 * and true peak (dBFS). Two ffmpeg passes, audio only. */
export function measureLoudness(file) {
  const volumeRun = run(FFMPEG, ["-hide_banner", "-nostdin", "-i", file, "-af", "volumedetect", "-vn", "-f", "null", "-"]);
  const maxMatch = /max_volume:\s*(-?[\d.]+) dB/.exec(volumeRun.stderr);
  const maxVolume = maxMatch ? Number(maxMatch[1]) : null;
  if (maxVolume === null || maxVolume <= -60) return { silent: true, integrated: null, truePeak: null, maxVolume };
  const loudnessRun = run(FFMPEG, ["-hide_banner", "-nostdin", "-i", file, "-af", "ebur128=peak=true", "-vn", "-f", "null", "-"]);
  const integrated = [...loudnessRun.stderr.matchAll(/I:\s+(-?[\d.]+)\s+LUFS/g)].map((match) => Number(match[1]));
  const peaks = [...loudnessRun.stderr.matchAll(/Peak:\s+(-?[\d.]+)\s+dBFS/g)].map((match) => Number(match[1]));
  return {
    silent: false,
    integrated: integrated.length ? integrated[integrated.length - 1] : null,
    truePeak: peaks.length ? peaks[peaks.length - 1] : null,
    maxVolume,
  };
}

export function ffColor(hex, alpha) {
  if (typeof hex !== "string" || !/^#[0-9a-fA-F]{6}$/.test(hex)) throw new ReelError(`invalid colour ${hex}`);
  return `0x${hex.slice(1).toUpperCase()}${alpha === undefined ? "" : `@${alpha}`}`;
}

export function formatNumber(value) {
  return String(Math.round(value * 1000) / 1000);
}
