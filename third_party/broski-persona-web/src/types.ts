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
