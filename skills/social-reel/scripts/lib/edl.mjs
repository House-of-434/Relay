// Edit decision list for a social video: schema, defaults and geometry.
// Pure module: no ffmpeg, no filesystem. Paths stay as written; the renderer
// resolves them against the thread working folder.

export class EdlError extends Error {
  constructor(message) {
    super(message);
    this.name = "EdlError";
  }
}

export const PRESETS = ["ultrafast", "superfast", "veryfast", "faster", "fast", "medium", "slow", "slower", "veryslow"];
const CARD_STYLES = new Set(["hook", "end", "title", "text"]);
const OVERLAY_STYLES = new Set(["lower-third", "title"]);
const HEX = /^#[0-9a-fA-F]{6}$/;
const DEFAULT_COLORS = { primary: "#111111", accent: "#FF5A1F", text: "#FFFFFF" };
const WATERMARK_POSITIONS = new Set(["bottom-right", "bottom-left", "top-right", "top-left"]);

const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const finite = (value) => typeof value === "number" && Number.isFinite(value);
const round3 = (value) => Math.round(value * 1000) / 1000;

function number(value, what, min, max) {
  if (!finite(value)) throw new EdlError(`${what} must be a number`);
  if (value < min || value > max) throw new EdlError(`${what} must be between ${min} and ${max}`);
  return value;
}

function optionalNumber(value, what, fallback, min, max) {
  if (value === undefined || value === null) return fallback;
  return number(value, what, min, max);
}

function hex(value, what, fallback) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "string" || !HEX.test(value)) throw new EdlError(`${what} must be a #RRGGBB colour`);
  return value;
}

function text(value, what, max = 400) {
  if (typeof value !== "string" || !value.trim()) throw new EdlError(`${what} must be a non-empty string`);
  const trimmed = value.trim();
  if (trimmed.length > max) throw new EdlError(`${what} must be at most ${max} characters`);
  return trimmed;
}

function filePath(value, what, required = true) {
  if (value === undefined || value === null) {
    if (required) throw new EdlError(`${what} is required`);
    return undefined;
  }
  if (typeof value !== "string" || !value.trim()) throw new EdlError(`${what} must be a file path`);
  return value.trim();
}

function focusOf(value, what) {
  if (value === undefined || value === null) return { x: 0.5, y: 0.5 };
  if (!isObject(value)) throw new EdlError(`${what}.focus must be {x, y}`);
  return {
    x: number(value.x ?? 0.5, `${what}.focus.x`, 0, 1),
    y: number(value.y ?? 0.5, `${what}.focus.y`, 0, 1),
  };
}

function overlayOf(value, what, duration) {
  if (value === undefined || value === null) return null;
  if (!isObject(value)) throw new EdlError(`${what}.overlay must be an object`);
  const style = value.style ?? "lower-third";
  if (!OVERLAY_STYLES.has(style)) throw new EdlError(`${what}.overlay.style must be lower-third or title`);
  const from = optionalNumber(value.from, `${what}.overlay.from`, 0.2, 0, duration);
  const to = optionalNumber(value.to, `${what}.overlay.to`, Math.max(from + 0.2, duration - 0.2), 0, duration);
  if (!(to > from)) throw new EdlError(`${what}.overlay needs to > from and within the scene`);
  return { text: text(value.text, `${what}.overlay.text`), style, from, to };
}

export function normalizeEdl(raw) {
  if (!isObject(raw)) throw new EdlError("EDL must be a JSON object");
  if (raw.version !== 1) throw new EdlError("EDL version must be 1");

  const outputIn = raw.output ?? {};
  if (!isObject(outputIn)) throw new EdlError("output must be an object");
  const width = Math.round(number(outputIn.width ?? 1080, "output.width", 320, 4096));
  const height = Math.round(number(outputIn.height ?? 1920, "output.height", 320, 4096));
  if (width % 2 !== 0 || height % 2 !== 0) throw new EdlError("output width and height must be even");
  const fps = number(outputIn.fps ?? 30, "output.fps", 12, 60);
  const crf = Math.round(number(outputIn.crf ?? 17, "output.crf", 10, 28));
  const preset = outputIn.preset ?? "medium";
  if (!PRESETS.includes(preset)) throw new EdlError(`output.preset must be one of ${PRESETS.join(", ")}`);

  const brandIn = raw.brand ?? {};
  if (!isObject(brandIn)) throw new EdlError("brand must be an object");
  const brand = {
    primaryColor: hex(brandIn.primaryColor, "brand.primaryColor", DEFAULT_COLORS.primary),
    accentColor: hex(brandIn.accentColor, "brand.accentColor", DEFAULT_COLORS.accent),
    textColor: hex(brandIn.textColor, "brand.textColor", DEFAULT_COLORS.text),
    font: filePath(brandIn.font, "brand.font", false),
    logo: filePath(brandIn.logo, "brand.logo", false),
    watermark: null,
  };
  if (brandIn.watermark !== undefined && brandIn.watermark !== null) {
    if (!isObject(brandIn.watermark)) throw new EdlError("brand.watermark must be an object");
    const wm = brandIn.watermark;
    const position = wm.position ?? "bottom-right";
    if (!WATERMARK_POSITIONS.has(position)) throw new EdlError(`brand.watermark.position must be one of ${[...WATERMARK_POSITIONS].join(", ")}`);
    brand.watermark = {
      enabled: wm.enabled !== false,
      position,
      width: Math.round(optionalNumber(wm.width, "brand.watermark.width", 140, 24, 800)),
      opacity: optionalNumber(wm.opacity, "brand.watermark.opacity", 0.9, 0, 1),
      margin: Math.round(optionalNumber(wm.margin, "brand.watermark.margin", 48, 0, 400)),
    };
  } else if (brand.logo) {
    brand.watermark = { enabled: true, position: "bottom-right", width: 140, opacity: 0.9, margin: 48 };
  }

  const audioIn = raw.audio ?? {};
  if (!isObject(audioIn)) throw new EdlError("audio must be an object");
  const audio = {
    music: filePath(audioIn.music, "audio.music", false),
    musicVolume: optionalNumber(audioIn.musicVolume, "audio.musicVolume", 0.18, 0, 1),
    loudnessTarget: optionalNumber(audioIn.loudnessTarget, "audio.loudnessTarget", -14, -30, -5),
    truePeak: optionalNumber(audioIn.truePeak, "audio.truePeak", -1.5, -9, -0.1),
  };

  if (!Array.isArray(raw.scenes) || raw.scenes.length === 0) throw new EdlError("scenes must be a non-empty array");
  if (raw.scenes.length > 120) throw new EdlError("an EDL may have at most 120 scenes");
  const scenes = raw.scenes.map((sceneIn, index) => {
    const what = `scenes[${index}]`;
    if (!isObject(sceneIn)) throw new EdlError(`${what} must be an object`);
    const kind = sceneIn.kind;
    if (kind === "clip") {
      const src = filePath(sceneIn.src, `${what}.src`);
      const start = number(sceneIn.in, `${what}.in`, 0, 24 * 3600);
      const end = number(sceneIn.out, `${what}.out`, 0, 24 * 3600);
      const duration = round3(end - start);
      if (duration < 0.2) throw new EdlError(`${what} needs out - in of at least 0.2s`);
      if (duration > 600) throw new EdlError(`${what} is longer than 600s`);
      return {
        kind,
        src,
        in: start,
        out: end,
        duration,
        focus: focusOf(sceneIn.focus, what),
        volume: optionalNumber(sceneIn.volume, `${what}.volume`, 1, 0, 3),
        overlay: overlayOf(sceneIn.overlay, what, duration),
      };
    }
    if (kind === "photo") {
      const src = filePath(sceneIn.src, `${what}.src`);
      const duration = round3(number(sceneIn.duration ?? 2.5, `${what}.duration`, 0.2, 60));
      const zoomIn = sceneIn.zoom ?? {};
      if (!isObject(zoomIn)) throw new EdlError(`${what}.zoom must be {from, to}`);
      return {
        kind,
        src,
        duration,
        focus: focusOf(sceneIn.focus, what),
        zoom: {
          from: optionalNumber(zoomIn.from, `${what}.zoom.from`, 1, 1, 1.6),
          to: optionalNumber(zoomIn.to, `${what}.zoom.to`, 1.05, 1, 1.6),
        },
        overlay: overlayOf(sceneIn.overlay, what, duration),
      };
    }
    if (kind === "card") {
      const style = sceneIn.style ?? "title";
      if (!CARD_STYLES.has(style)) throw new EdlError(`${what}.style must be one of ${[...CARD_STYLES].join(", ")}`);
      const duration = round3(number(sceneIn.duration ?? 2, `${what}.duration`, 0.2, 30));
      return {
        kind,
        style,
        text: text(sceneIn.text, `${what}.text`),
        kicker: sceneIn.kicker === undefined || sceneIn.kicker === null ? null : text(sceneIn.kicker, `${what}.kicker`, 120),
        duration,
        background: hex(sceneIn.background, `${what}.background`, style === "hook" ? brand.accentColor : brand.primaryColor),
        textColor: hex(sceneIn.textColor, `${what}.textColor`, style === "hook" ? brand.primaryColor : brand.textColor),
      };
    }
    throw new EdlError(`${what}.kind must be clip, photo or card`);
  });

  return { version: 1, output: { width, height, fps, crf, preset }, brand, audio, scenes };
}

export function timelineOf(edl) {
  let cursor = 0;
  return edl.scenes.map((scene, index) => {
    const start = cursor;
    cursor += scene.duration;
    return { index, kind: scene.kind, start, end: cursor, duration: scene.duration };
  });
}

export function totalDuration(edl) {
  return edl.scenes.reduce((sum, scene) => sum + scene.duration, 0);
}

/** How a source fills the output frame: cover-scale, then crop around the
 * focus point (0 = edge, 0.5 = centre, 1 = opposite edge). */
export function coverGeometry(srcWidth, srcHeight, outWidth, outHeight, focus = { x: 0.5, y: 0.5 }) {
  if (!(srcWidth > 0) || !(srcHeight > 0)) throw new EdlError("source dimensions must be positive");
  const scale = Math.max(outWidth / srcWidth, outHeight / srcHeight);
  const scaleW = Math.max(outWidth, Math.ceil(srcWidth * scale));
  const scaleH = Math.max(outHeight, Math.ceil(srcHeight * scale));
  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
  return {
    scaleW,
    scaleH,
    x: Math.round(clamp(focus.x, 0, 1) * (scaleW - outWidth)),
    y: Math.round(clamp(focus.y, 0, 1) * (scaleH - outHeight)),
  };
}

/** Greedy word wrap. Explicit newlines start a new paragraph. */
export function wrapText(value, maxChars) {
  const limit = Math.max(4, Math.floor(maxChars));
  const lines = [];
  for (const paragraph of String(value).split(/\r?\n/)) {
    const words = paragraph.trim().split(/\s+/).filter(Boolean);
    if (!words.length) {
      lines.push("");
      continue;
    }
    let line = "";
    for (const word of words) {
      if (!line) line = word;
      else if ((line + " " + word).length <= limit) line += " " + word;
      else {
        lines.push(line);
        line = word;
      }
    }
    if (line) lines.push(line);
  }
  return lines;
}

export function resolveAgainst(cwd, value) {
  if (typeof value !== "string") return value;
  if (value.startsWith("/")) return value;
  return `${cwd.replace(/\/+$/, "")}/${value.replace(/^\.\//, "")}`;
}
