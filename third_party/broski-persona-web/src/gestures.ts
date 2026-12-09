import { easeInOut } from "./math.js";

/** Internal clip names. `doubleBlink` is used by idle life and wake(), not exposed. */
export type ClipGesture =
  | "blink"
  | "doubleBlink"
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
  | "sleep";

export const CLIP_DURATION: Record<ClipGesture, number> = {
  blink: 0.22,
  doubleBlink: 0.55,
  winkL: 0.75,
  winkR: 0.75,
  smile: 1.8,
  tilt: 1.7,
  nod: 1.2,
  shake: 1.3,
  lookAround: 3.0,
  surprised: 1.4,
  squint: 1.6,
  think: 2.6,
  listen: 3.0,
  sleep: Infinity,
};

const DEG = Math.PI / 180;

/** What a clip adds to the pose at one instant. Angles are radians. */
export class PoseDelta {
  yaw = 0;
  pitch = 0;
  roll = 0;
  lift = 0;
  lean = 0;
  blinkL = 0;
  blinkR = 0;
  smile = 0;
  squint = 0;
  eyeScale = 0;
  glow = 0;
  lookX = 0;
  lookY = 0;
  lookSet = false;
  lookWeight = 0;

  reset(): void {
    this.yaw = 0;
    this.pitch = 0;
    this.roll = 0;
    this.lift = 0;
    this.lean = 0;
    this.blinkL = 0;
    this.blinkR = 0;
    this.smile = 0;
    this.squint = 0;
    this.eyeScale = 0;
    this.glow = 0;
    this.lookSet = false;
    this.lookWeight = 0;
  }

  setLook(x: number, y: number, weight: number): void {
    this.lookX = x;
    this.lookY = y;
    this.lookSet = true;
    this.lookWeight = weight;
  }

  add(o: PoseDelta): void {
    this.yaw += o.yaw;
    this.pitch += o.pitch;
    this.roll += o.roll;
    this.lift += o.lift;
    this.lean += o.lean;
    if (o.blinkL > this.blinkL) this.blinkL = o.blinkL;
    if (o.blinkR > this.blinkR) this.blinkR = o.blinkR;
    if (o.smile > this.smile) this.smile = o.smile;
    if (o.squint > this.squint) this.squint = o.squint;
    this.eyeScale += o.eyeScale;
    this.glow += o.glow;
    if (o.lookSet && o.lookWeight >= this.lookWeight) {
      this.lookX = o.lookX;
      this.lookY = o.lookY;
      this.lookSet = true;
      this.lookWeight = o.lookWeight;
    }
  }
}

/** 0 -> 1 -> 0 over t in 0..1, with ease-in attack and ease-out release. */
export function envelope(t: number, attack = 0.2, release = 0.25): number {
  if (t <= 0 || t >= 1) return 0;
  if (t < attack) return easeInOut(t / attack);
  if (t > 1 - release) return easeInOut((1 - t) / release);
  return 1;
}

/** A quick lid close-and-open centred at `at` seconds, lasting `length`. */
export function blinkPulse(time: number, at: number, length = 0.2): number {
  const x = (time - at) / length;
  if (x <= 0 || x >= 1) return 0;
  return x < 0.4 ? easeInOut(x / 0.4) : easeInOut((1 - x) / 0.6);
}

/** Writes the clip's contribution `time` seconds after it started into `d`. */
export function writeGestureDelta(gesture: ClipGesture, time: number, d: PoseDelta): void {
  d.reset();
  const t = time / CLIP_DURATION[gesture];

  switch (gesture) {
    case "blink": {
      const b = blinkPulse(time, 0, CLIP_DURATION.blink);
      d.blinkL = b;
      d.blinkR = b;
      break;
    }
    case "doubleBlink": {
      const b = Math.max(blinkPulse(time, 0, 0.2), blinkPulse(time, 0.28, 0.22));
      d.blinkL = b;
      d.blinkR = b;
      break;
    }
    case "winkL":
    case "winkR": {
      const e = envelope(t, 0.18, 0.35);
      if (gesture === "winkL") d.blinkL = e;
      else d.blinkR = e;
      d.roll = (gesture === "winkL" ? 1 : -1) * 7 * DEG * e;
      d.smile = 0.25 * e;
      d.lift = 0.01 * e;
      break;
    }
    case "smile": {
      const e = envelope(t, 0.15, 0.25);
      d.smile = e;
      d.pitch = 5 * DEG * e;
      d.roll = 4 * DEG * Math.sin(time * 3.0) * e;
      d.lift = 0.015 * e;
      d.glow = 0.15 * e;
      break;
    }
    case "tilt": {
      const e = envelope(t, 0.25, 0.3);
      d.roll = 17 * DEG * e;
      d.yaw = -6 * DEG * e;
      d.pitch = 3 * DEG * e;
      d.eyeScale = 0.06 * e;
      break;
    }
    case "nod": {
      const e = envelope(t, 0.1, 0.25);
      d.pitch = -11 * DEG * Math.sin(time * 2 * Math.PI * 2.0) * e;
      d.blinkL = 0.15 * e;
      d.blinkR = 0.15 * e;
      break;
    }
    case "shake": {
      const e = envelope(t, 0.1, 0.3);
      d.yaw = 16 * DEG * Math.sin(time * 2 * Math.PI * 2.2) * e;
      d.squint = 0.3 * e;
      break;
    }
    case "lookAround": {
      let x: number;
      if (time < 0.4) x = -easeInOut(time / 0.4);
      else if (time < 1.2) x = -1;
      else if (time < 1.7) x = -1 + 2 * easeInOut((time - 1.2) / 0.5);
      else if (time < 2.5) x = 1;
      else x = 1 - easeInOut((time - 2.5) / 0.5);
      d.setLook(x * 0.85, 0.05, envelope(t, 0.05, 0.12));
      d.blinkL = blinkPulse(time, 1.25, 0.2);
      d.blinkR = d.blinkL;
      break;
    }
    case "surprised": {
      const e = envelope(t, 0.06, 0.45);
      d.eyeScale = 0.32 * e;
      d.pitch = 8 * DEG * e;
      d.lift = 0.035 * e;
      d.lean = -0.06 * e;
      d.glow = 0.6 * e;
      break;
    }
    case "squint": {
      const e = envelope(t, 0.2, 0.3);
      d.squint = 0.85 * e;
      d.pitch = -4 * DEG * e;
      d.yaw = 7 * DEG * e;
      d.lean = 0.05 * e;
      break;
    }
    case "think": {
      const e = envelope(t, 0.18, 0.2);
      d.setLook(0.55, 0.65, e);
      d.roll = -6 * DEG * e;
      d.squint = 0.3 * e;
      d.glow = (0.25 + 0.25 * Math.sin(time * 6)) * e;
      break;
    }
    case "listen": {
      const e = envelope(t, 0.15, 0.2);
      d.lean = 0.08 * e;
      d.roll = 8 * DEG * e;
      d.eyeScale = 0.05 * e;
      d.glow = (0.2 + 0.35 * (0.5 + 0.5 * Math.sin(time * 5))) * e;
      break;
    }
    case "sleep": {
      const e = easeInOut(time / 1.2);
      d.blinkL = e;
      d.blinkR = e;
      d.pitch = -14 * DEG * e + 2 * DEG * Math.sin(time * 1.1) * e;
      d.roll = 6 * DEG * e;
      d.lift = -0.02 * e;
      d.glow = -0.55 * e;
      break;
    }
  }
}

/** Continuous pose bias for `setState`, layered under gesture clips. */
export function writeStateDelta(
  state: "idle" | "listening" | "thinking" | "speaking",
  time: number,
  d: PoseDelta,
): void {
  d.reset();
  switch (state) {
    case "idle":
      break;
    case "listening": {
      d.lean = 0.05;
      d.roll = 5 * DEG;
      d.eyeScale = 0.06;
      d.glow = 0.2 + 0.1 * Math.sin(time * 2.1);
      break;
    }
    case "thinking": {
      d.setLook(0.55, 0.6, 0.6);
      d.roll = -5 * DEG;
      d.squint = 0.25;
      d.glow = 0.25 + 0.2 * Math.sin(time * 2.4);
      break;
    }
    case "speaking": {
      d.pitch = 2 * DEG * Math.sin(time * 7.0);
      d.lift = 0.006 * Math.sin(time * 6.0);
      d.glow = 0.15 + 0.1 * Math.sin(time * 3.3);
      break;
    }
  }
}
