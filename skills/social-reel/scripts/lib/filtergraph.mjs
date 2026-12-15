// Turn a normalized EDL into one ffmpeg filtergraph and one encode.
// Every scene is standardized to the output size/fps/pix_fmt/audio format,
// then concatenated, overlaid and loudness-normalized in a single pass.

import { coverGeometry, totalDuration, wrapText } from "./edl.mjs";
import { ffColor, formatNumber as n, ReelError } from "./ffmpeg.mjs";

const FONT_FILE = "font.ttf";

function drawtext({ textFile, fontSize, color, x, y, lineSpacing, box, boxColor, shadow, enable }) {
  const parts = [
    `fontfile=${FONT_FILE}`,
    `textfile=${textFile}`,
    "expansion=none",
    `fontsize=${Math.round(fontSize)}`,
    `fontcolor=${ffColor(color)}`,
    `x=${x}`,
    `y=${y}`,
    `line_spacing=${Math.round(lineSpacing)}`,
  ];
  if (box) parts.push("box=1", `boxcolor=${boxColor}`, `boxborderw=${Math.round(box.border)}`);
  if (shadow) parts.push("shadowcolor=0x000000@0.65", "shadowx=3", "shadowy=3");
  if (enable) parts.push(`enable='between(t,${n(enable.from)},${n(enable.to)})'`);
  return `drawtext=${parts.join(":")}`;
}

export function buildRenderPlan(edl, mediaByPath) {
  const { width: W, height: H, fps: F } = edl.output;
  const inputArgs = [];
  let inputCount = 0;
  const addInput = (args) => {
    inputArgs.push(...args);
    return inputCount++;
  };
  const filters = [];
  const textFiles = [];
  let textSeq = 0;
  const writeText = (value) => {
    const name = `text-${String(++textSeq).padStart(3, "0")}.txt`;
    textFiles.push({ name, text: value });
    return name;
  };
  const margin = Math.round(W * 0.06);
  let needsFont = false;
  let needsLogo = false;

  const pushVideo = (inputLabel, baseFilters, overlayFilters, outLabel) => {
    if (!overlayFilters.length) {
      filters.push(`[${inputLabel}]${baseFilters.join(",")}[${outLabel}]`);
      return;
    }
    let current = `tmp_${outLabel}_base`;
    filters.push(`[${inputLabel}]${baseFilters.join(",")}[${current}]`);
    overlayFilters.forEach((filter, index) => {
      const next = index === overlayFilters.length - 1 ? outLabel : `tmp_${outLabel}_${index + 1}`;
      filters.push(`[${current}]${filter}[${next}]`);
      current = next;
    });
  };

  const overlayFiltersFor = (overlay) => {
    needsFont = true;
    const enable = { from: overlay.from, to: overlay.to };
    if (overlay.style === "title") {
      const fontSize = Math.max(30, Math.round(W * 0.08));
      const lines = wrapText(overlay.text, Math.floor((W * 0.86) / (fontSize * 0.55)));
      const textFile = writeText(lines.join("\n"));
      return [drawtext({
        textFile, fontSize, color: "#FFFFFF",
        x: "(w-text_w)/2", y: String(Math.round(H * 0.18)),
        lineSpacing: fontSize * 0.2, shadow: true, enable,
      })];
    }
    const fontSize = Math.max(26, Math.round(W * 0.045));
    const barWidth = Math.max(6, Math.round(W * 0.008));
    const textX = margin + barWidth + 18;
    const maxChars = Math.floor((W - textX - margin - 40) / (fontSize * 0.52));
    const lines = wrapText(overlay.text, maxChars);
    const textFile = writeText(lines.join("\n"));
    const textY = Math.round(H * 0.70);
    const boxHeight = Math.round(lines.length * fontSize * 1.28 + 36);
    return [
      `drawbox=x=${margin}:y=${textY - 12}:w=${barWidth}:h=${boxHeight}:color=${ffColor(edl.brand.accentColor)}:t=fill:enable='between(t,${n(enable.from)},${n(enable.to)})'`,
      drawtext({
        textFile, fontSize, color: "#FFFFFF", x: String(textX), y: String(textY),
        lineSpacing: fontSize * 0.22, box: { border: 16 }, boxColor: ffColor("#000000", 0.62), enable,
      }),
    ];
  };

  const addSilentAudio = (sceneIndex, duration) => {
    const idx = addInput(["-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=48000"]);
    filters.push(`[${idx}:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,atrim=0:${n(duration)},asetpts=PTS-STARTPTS[a${sceneIndex}]`);
  };

  edl.scenes.forEach((scene, index) => {
    const duration = scene.duration;
    if (scene.kind === "clip") {
      const media = mediaByPath.get(scene.absSrc);
      if (!media) throw new ReelError(`missing probe data for ${scene.src}`);
      const geo = coverGeometry(media.width, media.height, W, H, scene.focus);
      const idx = addInput(["-ss", n(scene.in), "-t", n(duration), "-i", scene.absSrc]);
      const base = [
        `fps=${F}`,
        `scale=${geo.scaleW}:${geo.scaleH}:flags=lanczos`,
        `crop=${W}:${H}:${geo.x}:${geo.y}`,
        "setsar=1",
        "format=yuv420p",
        "tpad=stop_mode=clone:stop_duration=1",
        `trim=duration=${n(duration)}`,
        "setpts=PTS-STARTPTS",
      ];
      const overlays = scene.overlay ? overlayFiltersFor(scene.overlay) : [];
      pushVideo(`${idx}:v`, base, overlays, `v${index}`);
      if (media.hasAudio) {
        filters.push(`[${idx}:a]aresample=48000:async=1:first_pts=0,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,volume=${n(scene.volume)},apad=whole_dur=${n(duration)},atrim=0:${n(duration)},asetpts=PTS-STARTPTS[a${index}]`);
      } else {
        addSilentAudio(index, duration);
      }
      return;
    }

    if (scene.kind === "photo") {
      const media = mediaByPath.get(scene.absSrc);
      if (!media) throw new ReelError(`missing probe data for ${scene.src}`);
      const moving = scene.zoom.from !== scene.zoom.to;
      let base;
      if (moving) {
        const frames = Math.max(1, Math.round(duration * F));
        const doubleGeo = coverGeometry(media.width, media.height, W * 2, H * 2, scene.focus);
        const idx = addInput(["-i", scene.absSrc]);
        const span = Math.max(1, frames - 1);
        base = [
          `scale=${doubleGeo.scaleW}:${doubleGeo.scaleH}:flags=lanczos`,
          `crop=${W * 2}:${H * 2}:${doubleGeo.x}:${doubleGeo.y}`,
          "setsar=1",
          `zoompan=z='${scene.zoom.from}+(${scene.zoom.to}-${scene.zoom.from})*on/${span}':x='(iw-iw/zoom)/2':y='(ih-ih/zoom)/2':d=${frames}:s=${W}x${H}:fps=${F}`,
          "format=yuv420p",
          `trim=duration=${n(duration)}`,
          "setpts=PTS-STARTPTS",
        ];
        const overlays = scene.overlay ? overlayFiltersFor(scene.overlay) : [];
        pushVideo(`${idx}:v`, base, overlays, `v${index}`);
      } else {
        const geo = coverGeometry(media.width, media.height, W, H, scene.focus);
        const idx = addInput(["-loop", "1", "-framerate", String(F), "-t", n(duration), "-i", scene.absSrc]);
        base = [
          `fps=${F}`,
          `scale=${geo.scaleW}:${geo.scaleH}:flags=lanczos`,
          `crop=${W}:${H}:${geo.x}:${geo.y}`,
          "setsar=1",
          "format=yuv420p",
          "tpad=stop_mode=clone:stop_duration=1",
          `trim=duration=${n(duration)}`,
          "setpts=PTS-STARTPTS",
        ];
        const overlays = scene.overlay ? overlayFiltersFor(scene.overlay) : [];
        pushVideo(`${idx}:v`, base, overlays, `v${index}`);
      }
      addSilentAudio(index, duration);
      return;
    }

    // card
    const idx = addInput(["-f", "lavfi", "-i", `color=c=${ffColor(scene.background)}:s=${W}x${H}:r=${F}:d=${n(duration)}`]);
    needsFont = true;
    const style = scene.style;
    const fontSize = style === "hook" ? Math.round(W * 0.095)
      : style === "text" ? Math.round(W * 0.055)
        : Math.round(W * 0.075);
    const maxChars = Math.floor((W * (style === "title" ? 0.82 : 0.84)) / (fontSize * 0.56));
    const lines = wrapText(scene.text, maxChars);
    const textFile = writeText(lines.join("\n"));
    const cardFilters = [];
    if (scene.kicker) {
      const kickerSize = Math.max(20, Math.round(W * 0.032));
      const kickerLines = wrapText(scene.kicker, Math.floor((W * 0.8) / (kickerSize * 0.56)));
      const kickerFile = writeText(kickerLines.join("\n"));
      cardFilters.push(drawtext({
        textFile: kickerFile, fontSize: kickerSize, color: scene.textColor,
        x: "(w-text_w)/2", y: String(Math.round(H * 0.31)),
        lineSpacing: kickerSize * 0.2,
      }));
    }
    const centered = style !== "title";
    cardFilters.push(drawtext({
      textFile, fontSize, color: scene.textColor,
      x: centered ? "(w-text_w)/2" : String(margin),
      y: centered ? "(h-text_h)/2" : String(Math.round(H * 0.38)),
      lineSpacing: fontSize * 0.2,
    }));
    cardFilters.push("setsar=1", "format=yuv420p", `trim=duration=${n(duration)}`, "setpts=PTS-STARTPTS");
    pushVideo(`${idx}:v`, cardFilters, [], `v${index}`);
    addSilentAudio(index, duration);
  });

  const total = totalDuration(edl);
  const concatInputs = edl.scenes.map((_, index) => `[v${index}][a${index}]`).join("");
  filters.push(`${concatInputs}concat=n=${edl.scenes.length}:v=1:a=1[vcat][acat]`);

  let videoOut = "vcat";
  if (edl.brand.logoAbs && edl.brand.watermark?.enabled) {
    needsLogo = true;
    const wm = edl.brand.watermark;
    const logoIdx = addInput(["-loop", "1", "-framerate", String(F), "-t", n(total), "-i", "logo.png"]);
    filters.push(`[${logoIdx}:v]scale=${wm.width}:-2:flags=lanczos,format=rgba,colorchannelmixer=aa=${n(wm.opacity)}[wm]`);
    const x = wm.position.endsWith("right") ? `W-w-${wm.margin}` : String(wm.margin);
    const y = wm.position.startsWith("bottom") ? `H-h-${wm.margin}` : String(wm.margin);
    filters.push(`[${videoOut}][wm]overlay=x=${x}:y=${y}:eof_action=repeat[vwm]`);
    videoOut = "vwm";
  }

  // Full-range JPEG/HEIC frames otherwise survive into a yuvj420p encode.
  filters.push(`[${videoOut}]scale=in_range=auto:out_range=tv:out_color_matrix=bt709,format=yuv420p[vfinal]`);
  videoOut = "vfinal";

  let audioOut = "acat";
  if (edl.audio.musicAbs) {
    const musicIdx = addInput(["-stream_loop", "-1", "-i", edl.audio.musicAbs]);
    filters.push(`[${musicIdx}:a]aresample=48000,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,volume=${n(edl.audio.musicVolume)},atrim=0:${n(total)},asetpts=PTS-STARTPTS[music]`);
    filters.push(`[acat][music]amix=inputs=2:duration=first:normalize=0[amixed]`);
    audioOut = "amixed";
  }
  filters.push(`[${audioOut}]loudnorm=I=${n(edl.audio.loudnessTarget)}:TP=${n(edl.audio.truePeak)}:LRA=11[aout]`);

  const outputArgs = [
    "-map", `[${videoOut}]`,
    "-map", "[aout]",
    "-c:v", "libx264",
    "-preset", edl.output.preset,
    "-crf", String(edl.output.crf),
    "-profile:v", "high",
    "-pix_fmt", "yuv420p",
    "-r", String(F),
    "-c:a", "aac",
    "-b:a", "192k",
    "-ar", "48000",
    "-ac", "2",
    "-movflags", "+faststart",
    "-color_primaries", "bt709",
    "-color_trc", "bt709",
    "-colorspace", "bt709",
    "-color_range", "tv",
    "-threads", "4",
    "-t", n(total),
  ];

  return {
    inputArgs,
    filterComplex: filters.join(";"),
    outputArgs,
    duration: total,
    textFiles,
    needsFont,
    needsLogo,
  };
}
