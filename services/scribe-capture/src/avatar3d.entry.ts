/**
 * 3D avatar entry (Broski persona-web port) — page-side glue, bundled into a
 * browser IIFE (see scripts/build-capture.mjs) and injected by the worker when
 * RELAY_SCRIBE_AVATAR_3D=1.
 *
 * Exposes the same `window.__relayAvatar` surface as the 2D avatar
 * (avatar-init.ts): play(gesture), state(), stream(). The worker's reaction
 * engine is renderer-agnostic; this entry only swaps the face behind it.
 *
 * Upstream: github.com/joeblau/broski via Developer/workshop/broski-persona-web
 * (web/ port). That source carries no license file — confirm before shipping
 * beyond this deployment.
 */
import { createPersona } from "../../../third_party/broski-persona-web/src/persona.js";

declare global {
  interface Window {
    __relayAvatar?: {
      play: (name: string) => void;
      state: () => string;
      stream: () => MediaStreamTrack | null;
    };
  }
}

/** Our reaction vocabulary -> Broski gesture clips. */
const GESTURE_MAP: Record<string, Parameters<ReturnType<typeof createPersona>["play"]>[0]> = {
  listen: "listen",
  nod: "nod",
  happy: "smile",
  surprised: "surprised",
  thinking: "think",
};

const W = 480;
const H = 270;
const FPS = 24;

// Cap ONLY the persona's own render loop (`frame`) at the capture rate.
// Software WebGL rendering every animation frame was ~165% CPU on the VM;
// Meet samples the track at FPS, so renders between samples are waste.
// A global throttle starved Meet's lobby (measured), so non-persona
// callbacks pass through untouched. Keyed by callback identity because the
// persona re-registers the same `frame` function every tick.
const origRaf = window.requestAnimationFrame.bind(window);
const lastByCb = new WeakMap<FrameRequestCallback, number>();
window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
  if (cb.name !== "frame") return origRaf(cb);
  const step = (t: number) => {
    const last = lastByCb.get(cb) ?? 0;
    if (t - last >= 1000 / FPS) {
      lastByCb.set(cb, t);
      cb(t);
    } else {
      origRaf(step);
    }
  };
  return origRaf(step);
}) as typeof window.requestAnimationFrame;

// Created lazily on the first video getUserMedia request. Creating the
// WebGL persona (GLB parse + shader compile + render loop) during page load
// starves the Meet lobby on software WebGL — the join CTA never rendered in
// time. Until then play() just records the latest gesture.
type Persona = ReturnType<typeof createPersona>;
let persona: Persona | null = null;
let current = "listen";

function ensurePersona(): Persona {
  if (!persona) {
    persona = createPersona(canvas, { width: W, height: H, pixelRatio: 1 });
    persona.setState("listening");
    const g = GESTURE_MAP[current];
    if (g && current !== "listen") persona.play(g);
  }
  return persona;
}

const canvas = document.createElement("canvas");
canvas.width = W;
canvas.height = H;

// Media: the avatar is the camera; audio is silence (the bot stays muted).
let avatarStream: MediaStream | null = null;
function videoTrack(): MediaStreamTrack | null {
  ensurePersona();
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
    if (audioCtx.state === "suspended") void audioCtx.resume().catch(() => {});
    const existing = audioDest?.stream.getAudioTracks()[0];
    if (!existing || existing.readyState === "ended") {
      audioDest = audioCtx.createMediaStreamDestination();
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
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
  play(name: string) {
    const gesture = GESTURE_MAP[name];
    if (!gesture) return;
    current = name;
    // Before first camera use the persona does not exist yet; ensurePersona
    // replays the latest gesture when it is created.
    persona?.play(gesture);
  },
  state: () => current,
  stream: videoTrack,
};
