/**
 * 3D avatar entry (Broski persona-web port) — page-side glue, bundled into a
 * browser IIFE (see scripts/build-capture.mjs) and injected by the worker when
 * RELAY_SCRIBE_AVATAR_3D=1.
 *
 * Exposes `window.__relayAvatar` = { play, state, stream, fpsStats } — the
 * same surface as the 2D avatar (avatar-init.ts) plus render diagnostics.
 * The worker's reaction engine is renderer-agnostic.
 *
 * Config arrives via `window.__relayAvatar3dConfig` (worker-injected before
 * this bundle): { width, height, fps, adaptive, forceFail }.
 *
 * Upstream: github.com/joeblau/broski via Developer/workshop/broski-persona-web
 * (web/ port). That source carries no license file — confirm before shipping
 * beyond this deployment.
 */
import { createPersona } from "../../../third_party/broski-persona-web/src/persona.js";
import { installAvatar2d, type Avatar2dHandle } from "./avatar2d.js";

export interface AvatarFpsStats {
  /** Persona frame callbacks presented to the throttle since last read. */
  callbacks: number;
  /** Renders actually executed since last read. */
  rendered: number;
  avgIntervalMs: number;
  maxIntervalMs: number;
  /** True when the throttle deferred at least one callback in this window. */
  throttleActive: boolean;
  mode: "gesture" | "listening" | "idle";
}

interface Avatar3dConfig {
  width?: number;
  height?: number;
  fps?: number;
  adaptive?: boolean;
  forceFail?: boolean;
}

declare global {
  interface Window {
    __relayAvatar3dConfig?: Avatar3dConfig;
    __relayAvatar?: {
      play: (name: string) => void;
      state: () => string;
      stream: () => MediaStreamTrack | null;
      fpsStats: () => AvatarFpsStats;
      _canvas?: HTMLCanvasElement;
    };
  }
}

const cfg: Required<Avatar3dConfig> = {
  width: window.__relayAvatar3dConfig?.width ?? 480,
  height: window.__relayAvatar3dConfig?.height ?? 270,
  fps: window.__relayAvatar3dConfig?.fps ?? 24,
  adaptive: window.__relayAvatar3dConfig?.adaptive ?? true,
  forceFail: window.__relayAvatar3dConfig?.forceFail ?? false,
};

const W = Math.max(160, Math.min(1280, Math.round(cfg.width) || 480));
const H = Math.max(90, Math.min(720, Math.round(cfg.height) || 270));
const FPS = Math.max(5, Math.min(60, Math.round(cfg.fps) || 24));

type Persona = ReturnType<typeof createPersona>;
type PersonaGesture = Parameters<Persona["play"]>[0];

/** Our reaction vocabulary -> Broski gesture clips. */
const GESTURE_MAP: Record<string, PersonaGesture> = {
  listen: "listen",
  nod: "nod",
  happy: "smile",
  surprised: "surprised",
  thinking: "think",
};

// --- Adaptive render policy -------------------------------------------------
// Gesture active: cfg.fps. Listening (recent gesture/play): 15. Idle: 12.
// Static pause is intentionally NOT implemented: freezing the engine clock
// risks a large-dt spring jump on resume, and a frozen canvas track reads as
// a stalled camera. 12fps idle keeps the track alive at low cost.
let gestureUntil = 0;
let lastPlayAt = 0;

function currentMode(now: number): "gesture" | "listening" | "idle" {
  if (!cfg.adaptive) return "gesture";
  if (now < gestureUntil) return "gesture";
  if (now - lastPlayAt < 10_000) return "listening";
  return "idle";
}

function targetFps(now: number): number {
  if (!cfg.adaptive) return FPS;
  const mode = currentMode(now);
  if (mode === "gesture") return FPS;
  if (mode === "listening") return Math.min(15, FPS);
  return Math.min(12, FPS);
}

// --- Render gate (WebGL frame level) ---------------------------------------
// Round-2 findings: gating via requestAnimationFrame does NOT engage inside
// Meet — the page replaces/wraps rAF after our bundle loads. Gating draw
// calls alone glitches: the renderer clears the canvas BEFORE drawing, so
// dropped draws still presented blank frames (figure strobing). The gate
// therefore decides at gl.clear() (the frame opener): a dropped frame drops
// clear+body+head together and the last presented frame stays on the canvas.
// Inert unless the persona is active, so Meet's own GL (if any) is untouched.
let personaActive = false;
let frameOpen = false;
let statCallbacks = 0;
let statRendered = 0;
let statIntervalSum = 0;
let statIntervalMax = 0;
let statIntervalN = 0;
let lastRenderAt = 0;

const GLproto = typeof WebGL2RenderingContext !== "undefined" ? WebGL2RenderingContext.prototype : null;
if (GLproto && !(GLproto as any).__relayGateInstalled) {
  (GLproto as any).__relayGateInstalled = true;
  const origClear = GLproto.clear;
  const origDrawArrays = GLproto.drawArrays;
  const origDrawElements = GLproto.drawElements;
  GLproto.clear = function (this: WebGL2RenderingContext, ...args: Parameters<typeof origClear>) {
    if (!personaActive) return origClear.apply(this, args);
    statCallbacks += 1;
    const now = performance.now();
    const interval = 1000 / targetFps(now);
    if (lastRenderAt > 0 && now - lastRenderAt < interval) {
      frameOpen = false;
      return;
    }
    if (lastRenderAt > 0) {
      const dt = now - lastRenderAt;
      statIntervalSum += dt;
      statIntervalMax = Math.max(statIntervalMax, dt);
      statIntervalN += 1;
    }
    lastRenderAt = now;
    statRendered += 1;
    frameOpen = true;
    return origClear.apply(this, args);
  };
  GLproto.drawArrays = function (this: WebGL2RenderingContext, ...args: Parameters<typeof origDrawArrays>) {
    if (!personaActive || frameOpen) return origDrawArrays.apply(this, args);
  };
  GLproto.drawElements = function (this: WebGL2RenderingContext, ...args: Parameters<typeof origDrawElements>) {
    if (!personaActive || frameOpen) return origDrawElements.apply(this, args);
  };
}

function fpsStats(): AvatarFpsStats {
  const stats: AvatarFpsStats = {
    callbacks: statCallbacks,
    rendered: statRendered,
    avgIntervalMs: statIntervalN ? Math.round((statIntervalSum / statIntervalN) * 10) / 10 : 0,
    maxIntervalMs: Math.round(statIntervalMax * 10) / 10,
    throttleActive: statRendered > 0 && statCallbacks > statRendered,
    mode: currentMode(performance.now()),
  };
  statCallbacks = 0;
  statRendered = 0;
  statIntervalSum = 0;
  statIntervalMax = 0;
  statIntervalN = 0;
  return stats;
}

// --- Persona lifecycle (lazy) ----------------------------------------------
const canvas = document.createElement("canvas");
canvas.width = W;
canvas.height = H;

let persona: Persona | null = null;
let personaFailed = false;
let current = "listen";

function ensurePersona(): Persona {
  if (persona) return persona;
  if (cfg.forceFail) throw new Error("forced 3D failure (RELAY_SCRIBE_AVATAR_3D_FORCE_FAIL=1)");
  persona = createPersona(canvas, {
    width: W,
    height: H,
    pixelRatio: 1,
    // Timer driver: renders in a hidden tab too (see RELAY PATCH in persona.ts).
    driver: "interval",
    fps: FPS,
  });
  personaActive = true;
  persona.setState("listening");
  const g = GESTURE_MAP[current];
  if (g && current !== "listen") persona.play(g);
  return persona;
}

// --- Media: the avatar is the camera; audio is silence (bot stays muted) ---
let avatarStream: MediaStream | null = null;
let fallback: Avatar2dHandle | null = null;

/** 3D is unusable (WebGL/GLB/init throw): swap in the shared 2D installer.
 *  Real code in this bundle, so Meet's CSP (no eval, no injected scripts) does
 *  not apply. Idempotent; returns the handle driving the camera stream. */
function useFallback(): Avatar2dHandle | null {
  if (!fallback) {
    fallback = installAvatar2d({ force: true });
    if (fallback) console.log("[avatar3d] persona unavailable; 2D fallback installed");
  }
  return fallback;
}

function videoTrack(): MediaStreamTrack | null {
  try {
    ensurePersona();
  } catch {
    personaFailed = true;
    personaActive = false;
    return useFallback()?.stream() ?? null;
  }
  if (!avatarStream) avatarStream = canvas.captureStream(FPS);
  let track = avatarStream.getVideoTracks()[0];
  // The join flow toggles the camera off, which can end the track; a stopped
  // canvas track cannot restart, so mint a fresh stream instead of reusing it.
  if (!track || track.readyState === "ended") {
    avatarStream = canvas.captureStream(FPS);
    track = avatarStream.getVideoTracks()[0];
  }
  return track ?? null;
}

let audioCtx: AudioContext | null = null;
let audioDest: MediaStreamAudioDestinationNode | null = null;
function silentAudio(): MediaStreamTrack | null {
  try {
    if (!audioCtx) {
      const AC = window.AudioContext || (window as any).webkitAudioContext;
      audioCtx = new AC();
    }
    if (audioCtx!.state === "suspended") void audioCtx!.resume().catch(() => {});
    const existing = audioDest?.stream.getAudioTracks()[0];
    if (!existing || existing.readyState === "ended") {
      audioDest = audioCtx!.createMediaStreamDestination();
      const osc = audioCtx!.createOscillator();
      const gain = audioCtx!.createGain();
      gain.gain.value = 0;
      osc.connect(gain);
      gain.connect(audioDest);
      osc.start();
    }
    return audioDest?.stream.getAudioTracks()[0] ?? null;
  } catch {
    return null;
  }
}

const media = navigator.mediaDevices;
if (media?.getUserMedia) {
  const origGum = media.getUserMedia.bind(media);
  media.getUserMedia = (constraints: MediaStreamConstraints) => {
    const wantsVideo = !!constraints?.video;
    const wantsAudio = !!constraints?.audio;
    if (!wantsVideo) {
      return origGum(constraints).catch(() => {
        const out = new MediaStream();
        const a = wantsAudio ? silentAudio() : null;
        if (a) out.addTrack(a);
        return out;
      });
    }
    const out = new MediaStream();
    const v = videoTrack();
    if (v) out.addTrack(v);
    if (wantsAudio) {
      const a = silentAudio();
      if (a) out.addTrack(a);
    }
    return Promise.resolve(out);
  };
}
if (media?.enumerateDevices) {
  const origEnum = media.enumerateDevices.bind(media);
  media.enumerateDevices = () =>
    origEnum()
      .then((devices) => {
        const list = [...devices];
        if (!list.some((d) => d.kind === "videoinput")) {
          list.push({
            deviceId: "relay-avatar-3d",
            groupId: "relay",
            kind: "videoinput",
            label: "Relay Avatar",
          } as MediaDeviceInfo);
        }
        return list;
      })
      .catch(() => [] as MediaDeviceInfo[]);
}

window.__relayAvatar = {
  // Exposed for diagnostics/probes; not part of the worker contract.
  _canvas: canvas,
  play(name: string) {
    const gesture = GESTURE_MAP[name];
    if (!gesture) return;
    current = name;
    const now = performance.now();
    lastPlayAt = now;
    gestureUntil = now + 1800;
    // Before first camera use the persona does not exist yet; ensurePersona
    // replays the latest gesture when it is created. After a failure the
    // worker-side fallback (2D) owns __relayAvatar, so this is inert.
    try {
      persona?.play(gesture);
    } catch {
      personaFailed = true;
      persona = null;
      personaActive = false;
      useFallback()?.play(name);
    }
  },
  state: () => (personaFailed ? (fallback ? "2d" : "failed") : current),
  stream: () => (personaFailed ? useFallback()?.stream() ?? null : videoTrack()),
  fpsStats,
};
