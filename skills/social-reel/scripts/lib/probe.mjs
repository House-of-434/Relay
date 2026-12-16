// Probe downloaded media into an index plus contact sheets the agent can look
// at: one overview sheet for everything, per-clip strips for shortlisted clips.

import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

import { defaultFont, FFMPEG, formatNumber as n, hasFilter, probeMedia, ReelError, run } from "./ffmpeg.mjs";

export const TILE_W = 320;
export const TILE_H = 400;
const OVERVIEW_COLS = 4;
const OVERVIEW_ROWS = 3;
const OVERVIEW_PER_SHEET = OVERVIEW_COLS * OVERVIEW_ROWS;
const STRIP_COLS = 3;
const STRIP_ROWS = 2;

export function timecode(seconds) {
  const safe = Math.max(0, Number(seconds) || 0);
  const minutes = Math.floor(safe / 60);
  const rest = safe - minutes * 60;
  return `${String(minutes).padStart(2, "0")}:${rest.toFixed(1).padStart(4, "0")}`;
}

export function parseSceneCuts(stdout, duration) {
  const raw = [];
  for (const match of String(stdout).matchAll(/pts_time:([0-9.]+)/g)) {
    const t = Number(match[1]);
    if (t > 0.25 && t < duration - 0.25) raw.push(t);
  }
  raw.sort((a, b) => a - b);
  const cuts = [];
  for (const t of raw) {
    if (!cuts.length || t - cuts[cuts.length - 1] >= 0.8) cuts.push(Math.round(t * 100) / 100);
  }
  return cuts;
}

export function shotsFromCuts(cuts, duration) {
  const bounds = [0, ...cuts, Math.round(duration * 1000) / 1000];
  const shots = [];
  for (let i = 0; i < bounds.length - 1; i++) {
    if (bounds[i + 1] > bounds[i]) shots.push({ start: bounds[i], end: bounds[i + 1] });
  }
  return shots;
}

export function heroTime(shots) {
  if (!shots?.length) return 0;
  const longest = shots.reduce((best, shot) => (shot.end - shot.start > best.end - best.start ? shot : best), shots[0]);
  return Math.round(((longest.start + longest.end) / 2) * 10) / 10;
}

export function chooseStripTimes(duration, shots) {
  if (shots.length >= 2 && shots.length <= STRIP_COLS * STRIP_ROWS) {
    return shots.map((shot) => Math.round(((shot.start + shot.end) / 2) * 10) / 10);
  }
  const count = duration < 4 ? 3 : STRIP_COLS * STRIP_ROWS;
  const times = [];
  for (let i = 0; i < count; i++) times.push(Math.round((duration * (i + 0.5)) / count * 10) / 10);
  return times;
}

function extractTile(src, time, outName, stageDir, targetW = TILE_W, targetH = TILE_H) {
  const args = ["-y", "-hide_banner", "-nostdin", "-loglevel", "error"];
  if (time !== null && time !== undefined) args.push("-ss", n(time));
  args.push(
    "-i", src,
    "-frames:v", "1",
    "-vf", `scale=${targetW}:${targetH}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${targetW}:${targetH}:(ow-iw)/2:(oh-ih)/2:color=0x111111`,
    "-q:v", "3",
    outName,
  );
  run(FFMPEG, args, { cwd: stageDir });
}

function composeSheet({ tiles, cols, stageDir, outPath, withLabels }) {
  const inputs = [];
  const steps = [];
  tiles.forEach((tile, index) => {
    inputs.push("-i", tile.file);
    if (withLabels) {
      writeFileSync(join(stageDir, `label-${index}.txt`), tile.label, "utf8");
      steps.push(`[${index}:v]drawtext=fontfile=font.ttf:textfile=label-${index}.txt:expansion=none:fontsize=22:fontcolor=0xFFFFFF:x=10:y=h-th-12:box=1:boxcolor=0x000000@0.72:boxborderw=7[t${index}]`);
    } else {
      steps.push(`[${index}:v]null[t${index}]`);
    }
  });
  const layout = tiles.map((_, index) => `${(index % cols) * TILE_W}_${Math.floor(index / cols) * TILE_H}`).join("|");
  const stackInputs = tiles.map((_, index) => `[t${index}]`).join("");
  steps.push(`${stackInputs}xstack=inputs=${tiles.length}:layout=${layout}:fill=0x111111[out]`);
  run(FFMPEG, [
    "-y", "-hide_banner", "-nostdin", "-loglevel", "error",
    ...inputs,
    "-filter_complex", steps.join(";"),
    "-map", "[out]",
    "-frames:v", "1",
    "-q:v", "3",
    outPath,
  ], { cwd: stageDir });
}

function readAssets(assetsPath) {
  const parsed = JSON.parse(readFileSync(assetsPath, "utf8"));
  const list = Array.isArray(parsed) ? parsed : parsed?.assets;
  if (!Array.isArray(list)) throw new ReelError("assets.json must be an array or {assets: [...]}");
  return list;
}

export function probeAssets({ cwd, assetsPath, workDir, log = () => {} }) {
  const assetsAbs = resolve(cwd, assetsPath);
  const workAbs = resolve(cwd, workDir);
  if (!existsSync(assetsAbs)) throw new ReelError(`assets file not found: ${assetsPath}`);
  const entries = readAssets(assetsAbs);
  if (!entries.length) throw new ReelError("assets.json is empty");

  const sheetsDir = join(workAbs, "sheets");
  const sheetPrefix = workDir.startsWith("/") ? sheetsDir : `${workDir.replace(/\/+$/, "")}/sheets`;
  mkdirSync(sheetsDir, { recursive: true });
  for (const name of readdirSync(sheetsDir)) {
    if (/^(overview-\d+|clip-[A-Za-z0-9_-]+|full-[A-Za-z0-9_-]+)\.jpg$/.test(name)) rmSync(join(sheetsDir, name));
  }

  const stageDir = mkdtempSync(join(tmpdir(), "reel-probe-"));
  const font = defaultFont();
  const labels = Boolean(font) && hasFilter("drawtext");
  if (font && labels) copyFileSync(font, join(stageDir, "font.ttf"));

  const assets = [];
  const tilesByAsset = new Map();
  const videos = [];
  try {
    entries.forEach((entry, index) => {
      const id = typeof entry.id === "string" && entry.id.trim() ? entry.id.trim() : `A${String(index + 1).padStart(2, "0")}`;
      const givenPath = typeof entry.path === "string" ? entry.path.trim() : "";
      const name = typeof entry.name === "string" && entry.name.trim()
        ? entry.name.trim()
        : basename(givenPath) || id;
      const record = {
        id,
        name,
        ...(entry.fileId ? { fileId: String(entry.fileId) } : {}),
        path: givenPath,
        kind: "unknown",
      };
      if (!givenPath) {
        record.error = "path is missing";
        assets.push(record);
        return;
      }
      const abs = resolve(cwd, givenPath);
      try {
        if (!existsSync(abs)) throw new ReelError(`file not found: ${givenPath}`);
        const media = probeMedia(abs);
        record.kind = media.kind;
        record.width = media.width;
        record.height = media.height;
        if (media.createdTime) record.createdTime = media.createdTime;
        if (media.kind === "image") {
          const tileFile = join(stageDir, `tile-${assets.length}.jpg`);
          extractTile(abs, null, tileFile, stageDir);
          const previewName = `full-${id}.jpg`;
          run(FFMPEG, [
            "-y", "-hide_banner", "-nostdin", "-loglevel", "error",
            "-i", abs,
            "-frames:v", "1",
            "-vf", "scale=720:1280:force_original_aspect_ratio=decrease:flags=lanczos",
            "-q:v", "3",
            resolve(sheetsDir, previewName),
          ]);
          record.preview = `${sheetPrefix}/${previewName}`;
          tilesByAsset.set(id, { file: tileFile, label: `${id} ${name}`.slice(0, 28) });
        } else {
          record.duration = media.duration;
          record.fps = media.fps;
          record.hasAudio = media.hasAudio;
          // Scene detection decodes every frame, which is slow for long 4K
          // event clips on a small box. Short clips still get shot cuts; long
          // clips are sampled evenly, keeping probe to a few fast seeks.
          let cuts = [];
          if (media.duration <= 45) {
            try {
              const { stdout } = run(FFMPEG, [
                "-hide_banner", "-nostdin", "-loglevel", "error",
                "-i", abs,
                "-vf", "scale=320:-2,select='gt(scene,0.30)',metadata=print:file=-",
                "-an", "-f", "null", "-",
              ], { timeout: 30_000 });
              cuts = parseSceneCuts(stdout, media.duration);
            } catch {
              cuts = [];
            }
          }
          const shots = shotsFromCuts(cuts, media.duration);
          record.shots = shots;
          const hero = heroTime(shots);
          const tileFile = join(stageDir, `tile-${assets.length}.jpg`);
          extractTile(abs, hero, tileFile, stageDir);
          tilesByAsset.set(id, { file: tileFile, label: `${id} ${timecode(hero)}` });
          const times = chooseStripTimes(media.duration, shots);
          const stripTiles = times.map((time, tileIndex) => {
            const file = join(stageDir, `strip-${assets.length}-${tileIndex}.jpg`);
            extractTile(abs, time, file, stageDir);
            return { file, label: `${id} ${timecode(time)}` };
          });
          videos.push({ id, times, tiles: stripTiles });
        }
      } catch (error) {
        record.error = error instanceof Error ? error.message : String(error);
        log(`warning: ${id} ${name}: ${record.error}`);
      }
      assets.push(record);
    });

    const sheetNames = [];
    const overviewAssets = assets.filter((asset) => tilesByAsset.has(asset.id));
    for (let batch = 0; batch * OVERVIEW_PER_SHEET < overviewAssets.length; batch++) {
      const slice = overviewAssets.slice(batch * OVERVIEW_PER_SHEET, (batch + 1) * OVERVIEW_PER_SHEET);
      const fileName = `overview-${String(batch + 1).padStart(2, "0")}.jpg`;
      composeSheet({
        tiles: slice.map((asset) => tilesByAsset.get(asset.id)),
        cols: OVERVIEW_COLS,
        stageDir,
        outPath: join(sheetsDir, fileName),
        withLabels: labels,
      });
      slice.forEach((asset, tileIndex) => {
        asset.overview = { sheet: `${sheetPrefix}/${fileName}`, tile: tileIndex };
      });
      sheetNames.push(`${sheetPrefix}/${fileName}`);
    }

    for (const video of videos) {
      const fileName = `clip-${video.id}.jpg`;
      composeSheet({
        tiles: video.tiles,
        cols: STRIP_COLS,
        stageDir,
        outPath: join(sheetsDir, fileName),
        withLabels: labels,
      });
      const asset = assets.find((entry) => entry.id === video.id);
      if (asset) asset.strip = { sheet: `${sheetPrefix}/${fileName}`, times: video.times };
      sheetNames.push(`${sheetPrefix}/${fileName}`);
    }

    const index = {
      version: 1,
      generatedAt: new Date().toISOString(),
      labels: labels ? "burned" : "none",
      assets: assets.map((asset) => ({
        id: asset.id,
        name: asset.name,
        ...(asset.fileId ? { fileId: asset.fileId } : {}),
        path: asset.path,
        kind: asset.kind,
        ...(asset.width ? { width: asset.width, height: asset.height } : {}),
        ...(asset.duration !== undefined ? { duration: asset.duration, fps: asset.fps, hasAudio: asset.hasAudio } : {}),
        ...(asset.createdTime ? { createdTime: asset.createdTime } : {}),
        ...(asset.shots ? { shots: asset.shots } : {}),
        ...(asset.overview ? { overview: asset.overview } : {}),
        ...(asset.strip ? { strip: asset.strip } : {}),
        ...(asset.preview ? { preview: asset.preview } : {}),
        ...(asset.error ? { error: asset.error } : {}),
      })),
      sheets: sheetNames,
    };
    const indexPath = join(workAbs, "index.json");
    writeFileSync(indexPath, `${JSON.stringify(index, null, 2)}\n`, "utf8");
    return {
      index: `${workDir.replace(/\/+$/, "")}/index.json`,
      labels: index.labels,
      assets: index.assets.map((asset) => ({
        id: asset.id,
        name: asset.name,
        kind: asset.kind,
        ...(asset.duration !== undefined ? { duration: asset.duration } : {}),
        ...(asset.error ? { error: asset.error } : {}),
      })),
      sheets: sheetNames,
    };
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}
