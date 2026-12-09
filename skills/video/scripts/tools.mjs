// Helpers for the video skill's one entry script. The model never calls this
// file directly: `video.sh` owns the flow and the only command the person
// approves. Everything here is argument-free reading of `.video/job.json`,
// probing, planning frames, and formatting STT/OCR output.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { extname, join, sep } from "node:path";

const MAX_DURATION_SECONDS = positiveNumber(process.env.RELAY_MEDIA_MAX_DURATION_SECONDS) ?? 90 * 60;
const MEDIA_EXTENSION = /^\.(?:mp4|m4v|mov|webm|mp3|m4a|wav|ogg|oga|opus|flac|aac)$/i;

function positiveNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : undefined;
}

function fail(message, code = 2) {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

function jobPath() {
  // The shell snapshots the request once it holds the conversation lock, so a
  // concurrent rewrite can never make one run read a half-changed job.
  return process.env.RELAY_VIDEO_JOB || join(process.cwd(), ".video", "job.json");
}

function readJob() {
  const path = jobPath();
  if (!existsSync(path)) fail("write .video/job.json in this conversation's folder first (see the video skill).");
  let value;
  try {
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    fail(".video/job.json is not valid JSON.");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(".video/job.json must be an object.");
  return value;
}

function stringList(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
}

function numberList(value) {
  return Array.isArray(value)
    ? value.map(Number).filter((item) => Number.isFinite(item) && item >= 0)
    : [];
}

function hasControl(value) {
  for (const character of value) if ((character.codePointAt(0) ?? 0) < 0x20) return true;
  return false;
}

function canonicalSource(job) {
  const raw = typeof job.source === "string" ? job.source.trim() : "";
  if (!raw || !raw.startsWith("/") || hasControl(raw)) {
    fail("job.source must be an absolute path copied from the attachment tag.");
  }
  let real;
  try {
    real = realpathSync(raw);
  } catch {
    fail(`the source file does not exist: ${raw}`);
  }
  let stat;
  try {
    stat = statSync(real);
  } catch {
    fail(`the source file cannot be read: ${raw}`);
  }
  if (!stat.isFile()) fail("job.source must be a file, not a directory.");
  if (!MEDIA_EXTENSION.test(extname(real))) fail("job.source is not an audio or video file this skill handles.");
  const allowed = [process.cwd(), join(process.env.RELAY_DATA_DIR?.trim() || homedir(), ".relay", "attachments")];
  const inside = allowed.some((root) => {
    let canonical;
    try {
      canonical = realpathSync(root);
    } catch {
      return false;
    }
    return real === canonical || real.startsWith(`${canonical}${sep}`);
  });
  if (!inside) {
    fail("the source must be an attachment in Relay's store or a file in this conversation's folder.");
  }
  return real;
}

function plan(job) {
  const requested = stringList(job.actions).map((action) => action.trim().toLowerCase()).filter(Boolean);
  const actions = new Set(requested.length ? requested : ["probe"]);
  // Dependencies: you cannot OCR frames you did not extract, and you cannot
  // transcribe audio you did not extract.
  if (actions.has("transcribe")) actions.add("audio");
  if (actions.has("ocr") || actions.has("sheet")) actions.add("frames");
  actions.add("probe");
  const order = ["probe", "audio", "transcribe", "frames", "ocr", "sheet"];
  for (const action of actions) {
    if (!order.includes(action)) fail(`unknown action "${action}" in .video/job.json (use ${order.join(", ")}).`);
  }
  return order.filter((action) => actions.has(action));
}

function slugFor(job, source) {
  const requested = typeof job.slug === "string" ? job.slug : "";
  const base = requested || basename(source, extname(source));
  const slug = base.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  return slug || "recording";
}

function frameCount(job) {
  const requested = Number(job.frames);
  const count = Number.isFinite(requested) && requested > 0 ? Math.floor(requested) : 12;
  return Math.max(1, Math.min(count, 24));
}

function jobHash(job, source) {
  // Stable across reruns of the same request: formatting changes in the job
  // file must not fork the output folder.
  const canonical = JSON.stringify({
    source,
    actions: plan(job),
    at: numberList(job.at).map((value) => Math.round(value * 10) / 10),
    frames: frameCount(job),
    slug: typeof job.slug === "string" ? job.slug : "",
  });
  return createHash("sha256").update(canonical).digest("hex").slice(0, 10);
}

function timestamp(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const rest = total % 60;
  const mm = String(minutes).padStart(2, "0");
  const ss = String(rest).padStart(2, "0");
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

function probeSummary(path, announce = true) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    fail("ffprobe did not produce readable output for this file.");
  }
  const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
  const video = streams.find((stream) => stream.codec_type === "video");
  const audio = streams.find((stream) => stream.codec_type === "audio");
  const duration = Number(parsed.format?.duration ?? video?.duration ?? audio?.duration);
  if (!Number.isFinite(duration) || duration <= 0) fail("the file has no readable duration; it may be corrupt or not a media file.");
  if (duration > MAX_DURATION_SECONDS) {
    fail(
      `the recording is ${timestamp(duration)} long; this skill handles up to ${timestamp(MAX_DURATION_SECONDS)}. ` +
      "Analyze a moment with `at` frames, or ask for a shorter excerpt.",
    );
  }
  const fps = (() => {
    const raw = String(video?.r_frame_rate ?? "");
    const [numerator, denominator] = raw.split("/").map(Number);
    if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) return "";
    const value = numerator / denominator;
    return Number.isFinite(value) ? value.toFixed(2).replace(/\.?0+$/, "") : "";
  })();
  const lines = [
    `duration=${duration.toFixed(3)}`,
    `duration_human=${timestamp(duration)}`,
    `width=${Number(video?.width) || 0}`,
    `height=${Number(video?.height) || 0}`,
    `fps=${fps}`,
    `vcodec=${typeof video?.codec_name === "string" ? video.codec_name : "none"}`,
    `acodec=${typeof audio?.codec_name === "string" ? audio.codec_name : "none"}`,
    `audio=${audio ? "yes" : "no"}`,
  ];
  if (announce) process.stdout.write(`${lines.join("\n")}\n`);
  return { duration, lines };
}

function planFrames(duration, job) {
  const count = frameCount(job);
  const rows = [];
  for (let index = 1; index <= count; index += 1) {
    const seconds = (index - 0.5) * duration / count;
    rows.push(`rep\t${String(index).padStart(4, "0")}\t${seconds.toFixed(2)}`);
  }
  const ats = [...new Set(numberList(job.at).map((value) => Math.min(Math.max(0, value), Math.max(0, duration - 0.05))))];
  ats.forEach((seconds, index) => {
    rows.push(`at\t${String(index + 1).padStart(4, "0")}\t${seconds.toFixed(2)}`);
  });
  process.stdout.write(`${rows.join("\n")}\n`);
}

async function stt(chunkPath) {
  const base = (process.env.RELAY_STT_URL ?? "").trim();
  if (!base) fail("RELAY_STT_URL is not configured, so speech transcription is unavailable here.", 3);
  const body = readFileSync(chunkPath);
  let response;
  try {
    response = await fetch(`${base.replace(/\/+$/, "")}/transcribe`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body,
      signal: AbortSignal.timeout(300_000),
    });
  } catch {
    fail("the speech-to-text service could not be reached; transcription is unavailable here.", 3);
  }
  if (!response.ok) {
    fail(`the speech-to-text service rejected this audio (HTTP ${response.status}).`, 3);
  }
  let parsed;
  try {
    parsed = await response.json();
  } catch {
    fail("the speech-to-text service returned an unreadable response.", 3);
  }
  if (typeof parsed?.text !== "string") fail("the speech-to-text service returned no text.", 3);
  process.stdout.write(parsed.text.trim());
}

function mergeTranscript(inputPath, transcriptPath, timelinePath) {
  const rows = readFileSync(inputPath, "utf8").split("\n").filter(Boolean).map((line) => {
    const [start, ...rest] = line.split("\t");
    return { start: Number(start), text: rest.join("\t").replace(/\s+/g, " ").trim() };
  }).filter((row) => row.text);
  rows.sort((left, right) => left.start - right.start);
  const timeline = rows.map((row, index) => ({
    start: row.start,
    end: index + 1 < rows.length ? rows[index + 1].start : row.start + 60,
    text: row.text,
  }));
  const transcript = timeline.map((row) => `[${timestamp(row.start)}] ${row.text}`).join("\n");
  writeFileSync(transcriptPath, `${transcript}\n`);
  writeFileSync(timelinePath, `${JSON.stringify(timeline, null, 2)}\n`);
}

function mergeOcr(inputPath, outputPath) {
  const rows = readFileSync(inputPath, "utf8").split("\n").filter(Boolean).flatMap((line) => {
    const tab = line.indexOf("\t");
    if (tab < 0) return [];
    const seconds = Number(line.slice(0, tab));
    const text = line.slice(tab + 1).replace(/\s+/g, " ").trim();
    return Number.isFinite(seconds) && text ? [{ seconds, text }] : [];
  }).sort((left, right) => left.seconds - right.seconds);
  const merged = [];
  for (const row of rows) {
    const last = merged[merged.length - 1];
    if (last && last.text === row.text) continue;
    merged.push(row);
  }
  writeFileSync(
    outputPath,
    merged.length ? `${merged.map((row) => `[${timestamp(row.seconds)}] ${row.text}`).join("\n")}\n` : "",
  );
  process.stdout.write(String(merged.length));
}

const command = process.argv[2];
const job = ["hash", "actions", "slug", "frames", "source", "plan"].includes(command) ? readJob() : undefined;

switch (command) {
  case "source":
    process.stdout.write(canonicalSource(job));
    break;
  case "actions":
    process.stdout.write(plan(job).join("\n"));
    break;
  case "slug":
    process.stdout.write(slugFor(job, canonicalSource(job)));
    break;
  case "frames":
    process.stdout.write(String(frameCount(job)));
    break;
  case "hash":
    process.stdout.write(jobHash(job, canonicalSource(job)));
    break;
  case "probe":
    probeSummary(process.argv[3]);
    break;
  case "duration": {
    const { duration } = probeSummary(process.argv[3], false);
    process.stdout.write(duration.toFixed(3));
    break;
  }
  case "plan": {
    const duration = Number(process.argv[3]);
    if (!Number.isFinite(duration) || duration <= 0) fail("plan needs a positive duration.");
    planFrames(duration, job);
    break;
  }
  case "ts":
    process.stdout.write(timestamp(process.argv[3]));
    break;
  case "stt":
    await stt(process.argv[3]);
    break;
  case "merge-transcript":
    mergeTranscript(process.argv[3], process.argv[4], process.argv[5]);
    break;
  case "merge-ocr":
    mergeOcr(process.argv[3], process.argv[4]);
    break;
  default:
    fail(`unknown tools command: ${command ?? "(none)"}`);
}
