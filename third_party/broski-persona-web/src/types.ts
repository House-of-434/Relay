/** The gestures accepted by the public handle. */
export type PersonaGesture =
  | "blink"
  | "winkL"
  | "winkR"
  | "smile"
  | "tilt"
  | "nod"
  | "shake"
  | "lookAround"
  | "surprised"
  | "squint"
  | "think"
  | "listen"
  | "sleep"
  | "wake";

/** Continuous behaviour set, layered underneath gesture clips. */
export type PersonaState = "idle" | "listening" | "thinking" | "speaking";

export interface PersonaOptions {
  width?: number;
  height?: number;
  pixelRatio?: number;
  /** RELAY PATCH: render driver. "raf" (upstream default) or "interval",
   *  which keeps rendering in a background tab (Chromium throttles rAF). */
  driver?: "raf" | "interval";
  /** Frames per second for the interval driver (and dt on the first tick). */
  fps?: number;
}

export interface PersonaHandle {
  play(gesture: PersonaGesture): void;
  setState(state: PersonaState): void;
  /** Normalized -1..1, +y up. */
  setAttention(x: number, y: number): void;
  /** 0..1. Stored for future lip-sync; the port does not draw a mouth. */
  setMouthOpen(v: number): void;
  resize(width: number, height: number): void;
  destroy(): void;
}
