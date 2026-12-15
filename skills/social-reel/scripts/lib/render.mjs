// Render one EDL to one MP4: resolve sources, build the single-pass
// filtergraph, stage fonts/text/logo under safe names, and encode.

import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { normalizeEdl } from "./edl.mjs";
import { buildRenderPlan } from "./filtergraph.mjs";
import { defaultFont, FFMPEG, measureLoudness, probeMedia, ReelError, requireFilters, run } from "./ffmpeg.mjs";

/** Dynamic loudnorm is a few LU off on short or mostly silent timelines.
 * Trim the error with an audio-only pass; the video stream is copied. */
function correctLoudness(outAbs, stageDir, target, truePeakTarget, duration) {
  const levels = measureLoudness(outAbs);
  if (levels.silent || levels.integrated === null) return null;
  let gain = target - levels.integrated;
  if (Math.abs(gain) <= 0.4) return null;
  if (gain > 0 && levels.truePeak !== null) {
    gain = Math.min(gain, Math.max(0, truePeakTarget - levels.truePeak));
  }
  if (Math.abs(gain) <= 0.05) return null;
  const corrected = `${outAbs}.loudness.mp4`;
  try {
    run(FFMPEG, [
      "-hide_banner", "-nostdin", "-loglevel", "error",
      "-i", outAbs,
      "-map", "0:v:0", "-map", "0:a:0",
      "-c:v", "copy",
      "-af", `volume=${gain.toFixed(2)}dB`,
      "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2",
      "-movflags", "+faststart", "-t", String(Math.round(duration * 1000) / 1000),
      "-y", corrected,
    ], { cwd: stageDir });
    renameSync(corrected, outAbs);
    return Math.round(gain * 100) / 100;
  } finally {
    rmSync(corrected, { force: true });
  }
}

export function resolveEdlForRender(cwd, edlPath) {
  const edlAbs = resolve(cwd, edlPath);
  if (!existsSync(edlAbs)) throw new ReelError(`EDL file not found: ${edlPath}`);
  let raw;
  try {
    raw = JSON.parse(readFileSync(edlAbs, "utf8"));
  } catch (error) {
    throw new ReelError(`EDL is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  const edl = normalizeEdl(raw);
  const abs = (value) => resolve(cwd, value);
  const mediaByPath = new Map();

  const scenes = edl.scenes.map((scene, index) => {
    if (scene.kind === "card") return scene;
    const absSrc = abs(scene.src);
    if (!existsSync(absSrc)) throw new ReelError(`scenes[${index}].src not found: ${scene.src}`);
    let media = mediaByPath.get(absSrc);
    if (!media) {
      media = probeMedia(absSrc);
      mediaByPath.set(absSrc, media);
    }
    if (scene.kind === "clip") {
      if (media.kind !== "video") throw new ReelError(`scenes[${index}] is a clip but ${scene.src} is an image`);
      if (scene.in > media.duration - 0.05) {
        throw new ReelError(`scenes[${index}].in (${scene.in}s) is past the end of ${scene.src} (${media.duration}s)`);
      }
      if (scene.out > media.duration + 0.05) {
        throw new ReelError(`scenes[${index}].out (${scene.out}s) is past the end of ${scene.src} (${media.duration}s)`);
      }
    } else if (media.kind !== "image") {
      throw new ReelError(`scenes[${index}] is a photo but ${scene.src} is a video; use kind "clip" with in/out`);
    }
    return { ...scene, absSrc };
  });

  const brand = { ...edl.brand };
  if (brand.font) {
    brand.fontAbs = abs(brand.font);
    if (!existsSync(brand.fontAbs)) throw new ReelError(`brand.font not found: ${brand.font}`);
  }
  if (brand.logo) {
    brand.logoAbs = abs(brand.logo);
    if (!existsSync(brand.logoAbs)) throw new ReelError(`brand.logo not found: ${brand.logo}`);
  }
  const audio = { ...edl.audio };
  if (audio.music) {
    audio.musicAbs = abs(audio.music);
    if (!existsSync(audio.musicAbs)) throw new ReelError(`audio.music not found: ${audio.music}`);
  }
  return { edl: { ...edl, scenes, brand, audio }, mediaByPath, edlAbs };
}

export function renderReel({ cwd, edlPath, outPath }) {
  if (!outPath) throw new ReelError("--out is required");
  const { edl, mediaByPath, edlAbs } = resolveEdlForRender(cwd, edlPath);
  const plan = buildRenderPlan(edl, mediaByPath);

  const requiredFilters = ["scale", "crop", "concat", "loudnorm", "trim", "tpad", "fps", "format", "setsar"];
  if (plan.needsFont) requiredFilters.push("drawtext");
  if (plan.needsLogo) requiredFilters.push("overlay", "colorchannelmixer");
  if (edl.scenes.some((scene) => scene.kind === "photo" && scene.zoom.from !== scene.zoom.to)) requiredFilters.push("zoompan");
  if (edl.audio.musicAbs) requiredFilters.push("amix");
  requireFilters(requiredFilters);

  let fontPath = null;
  if (plan.needsFont) {
    fontPath = edl.brand.fontAbs ?? defaultFont();
    if (!fontPath) throw new ReelError("no font available for text; set brand.font to a .ttf file");
  }

  const outAbs = resolve(cwd, outPath);
  mkdirSync(dirname(outAbs), { recursive: true });
  const stageDir = mkdtempSync(join(dirname(edlAbs), ".render-"));
  try {
    for (const file of plan.textFiles) writeFileSync(join(stageDir, file.name), file.text, "utf8");
    if (fontPath) copyFileSync(fontPath, join(stageDir, "font.ttf"));
    if (plan.needsLogo) copyFileSync(edl.brand.logoAbs, join(stageDir, "logo.png"));
    const args = [
      "-hide_banner", "-nostdin", "-loglevel", "error",
      ...plan.inputArgs,
      "-filter_complex", plan.filterComplex,
      ...plan.outputArgs,
      "-y", outAbs,
    ];
    run(FFMPEG, args, { cwd: stageDir });
    const loudnessAdjustedDb = correctLoudness(
      outAbs, stageDir, edl.audio.loudnessTarget, edl.audio.truePeak, plan.duration,
    );
    return {
      out: outPath,
      bytes: statSync(outAbs).size,
      duration: plan.duration,
      scenes: edl.scenes.length,
      engine: "ffmpeg",
      ...(loudnessAdjustedDb !== null ? { loudnessAdjustedDb } : {}),
    };
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}
