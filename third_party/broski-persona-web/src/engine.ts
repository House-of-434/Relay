import { clamp, mulberry32 } from "./math.js";
import { Spring } from "./spring.js";
import {
  CLIP_DURATION,
  PoseDelta,
  writeGestureDelta,
  writeStateDelta,
  type ClipGesture,
} from "./gestures.js";
import type { PersonaGesture, PersonaState } from "./types.js";

const DEG = Math.PI / 180;
const MAX_CLIPS = 24;

export class Pose {
  yaw = 0;
  pitch = 0;
  roll = 0;
  lift = 0;
  lean = 0;
  blinkL = 0;
  blinkR = 0;
  smile = 0;
  squint = 0;
  eyeScale = 1;
  glow = 0.75;
  glowWidth = 0.5;
  eyeX = 0;
  eyeY = 0;
  breath = 0;
  bodyShift = 0;
  mouthOpen = 0;
  time = 0;
}

export interface EngineOptions {
  /** Seed for the deterministic idle-life RNG. Defaults to 1. */
  seed?: number;
}

/**
 * Pure persona simulation: springs, idle life, attention and gesture clips.
 * This module has no DOM or WebGL dependency and is safe to unit test.
 */
export class PersonaEngine {
  readonly pose = new Pose();
  attention: "idle" | "pointer" = "idle";
  isAsleep = false;
  state: PersonaState = "idle";
  mouthOpen = 0;
  time = 0;

  private readonly rng: () => number;
  private readonly springs = {
    eyeX: new Spring(),
    eyeY: new Spring(),
    yaw: new Spring(),
    pitch: new Spring(),
    roll: new Spring(),
    lift: new Spring(),
    lean: new Spring(),
    body: new Spring(),
    smile: new Spring(),
    squint: new Spring(),
    eyeScale: new Spring(1),
    glow: new Spring(0.75),
  };

  private readonly clipGesture: ClipGesture[] = new Array(MAX_CLIPS).fill("blink");
  private readonly clipStart = new Float64Array(MAX_CLIPS);
  private clipCount = 0;
  private stateStart = 0;
  private targetX = 0;
  private targetY = 0;
  private hasTarget = false;
  private targetSetAt = 0;
  private nextBlink = 1.5;
  private nextSaccade = 0.8;
  private saccadeX = 0;
  private saccadeY = 0;
  private sleepStart = 0;
  private readonly delta = new PoseDelta();
  private readonly scratch = new PoseDelta();

  constructor(options: EngineOptions = {}) {
    this.rng = mulberry32(options.seed ?? 1);
  }

  play(gesture: PersonaGesture): void {
    if (gesture === "sleep") {
      if (!this.isAsleep) this.sleep();
      return;
    }
    if (gesture === "wake") {
      this.wake();
      return;
    }
    if (this.isAsleep) {
      this.wake();
      return;
    }
    this.addClip(gesture, this.time);
  }

  setState(state: PersonaState): void {
    if (this.state === state) return;
    this.state = state;
    this.stateStart = this.time;
  }

  setAttention(x: number, y: number): void {
    if (this.isAsleep) this.wake();
    if (this.attention === "idle") this.addClip("blink", this.time);
    this.targetX = clamp(x, -1.2, 1.2);
    this.targetY = clamp(y, -1.2, 1.2);
    this.hasTarget = true;
    this.targetSetAt = this.time;
    this.attention = "pointer";
  }

  setMouthOpen(v: number): void {
    this.mouthOpen = clamp(v, 0, 1);
  }

  step(rawDt: number): void {
    const dt = clamp(rawDt, 0, 1 / 20);
    this.time += dt;
    const time = this.time;
    const motion = 1;

    if (this.attention === "pointer" && time - this.targetSetAt > 2.5) {
      this.hasTarget = false;
      this.attention = "idle";
    }

    const wanderX = Math.sin(time * 0.31) * 0.6 + Math.sin(time * 0.73 + 1.3) * 0.4;
    const wanderY = Math.sin(time * 0.23 + 0.7) * 0.5 + Math.sin(time * 0.61) * 0.3;
    let lookX = this.hasTarget ? this.targetX : wanderX * 0.22 * motion;
    let lookY = this.hasTarget ? this.targetY : wanderY * 0.22 * motion;

    this.removeExpiredClips(time);

    const d = this.delta;
    d.reset();
    writeStateDelta(this.state, time - this.stateStart, this.scratch);
    d.add(this.scratch);

    for (let i = 0; i < this.clipCount; i++) {
      writeGestureDelta(this.clipGesture[i], time - this.clipStart[i], this.scratch);
      d.add(this.scratch);
    }
    if (this.isAsleep) {
      writeGestureDelta("sleep", time - this.sleepStart, this.scratch);
      d.add(this.scratch);
    }

    if (d.lookSet && d.lookWeight > 0) {
      lookX += (d.lookX - lookX) * d.lookWeight;
      lookY += (d.lookY - lookY) * d.lookWeight;
    }

    if (!this.isAsleep && time >= this.nextBlink) {
      this.addClip(this.rng() < 0.15 ? "doubleBlink" : "blink", time);
      this.nextBlink = time + 2.2 + this.rng() * 3.3;
    }
    if (time >= this.nextSaccade) {
      this.saccadeX = (this.rng() * 0.5 - 0.25) * motion;
      this.saccadeY = (this.rng() * 0.36 - 0.18) * motion;
      this.nextSaccade = time + 0.6 + this.rng() * 1.8;
    }

    const headYaw = lookX * 34 * DEG + d.yaw;
    const headPitch = lookY * 20 * DEG + d.pitch;
    const headRoll = -lookX * 4 * DEG + d.roll + Math.sin(time * 0.5) * 1.2 * DEG * motion;
    const saccadeScale = this.hasTarget ? 0.3 : 1;
    const eyeX = clamp(lookX * 0.9 + this.saccadeX * saccadeScale, -1, 1);
    const eyeY = clamp(lookY * 0.9 + this.saccadeY * saccadeScale, -1, 1);
    const breath = Math.sin((time * 2 * Math.PI) / 4.2) * motion;

    const s = this.springs;
    const p = this.pose;
    p.eyeX = s.eyeX.step(eyeX, dt, 18);
    p.eyeY = s.eyeY.step(eyeY, dt, 18);
    p.yaw = s.yaw.step(headYaw, dt, 6.5);
    p.pitch = s.pitch.step(headPitch, dt, 6.5);
    p.roll = s.roll.step(headRoll, dt, 5.5);
    p.lift = s.lift.step(d.lift + breath * 0.006, dt, 7);
    p.lean = s.lean.step(d.lean, dt, 6);
    p.bodyShift = s.body.step(lookX * 0.022 + d.roll * 0.03, dt, 3);
    p.blinkL = clamp(Math.max(d.blinkL, 0), 0, 1);
    p.blinkR = clamp(Math.max(d.blinkR, 0), 0, 1);
    p.smile = s.smile.step(clamp(d.smile, 0, 1), dt, 12);
    p.squint = s.squint.step(clamp(d.squint, 0, 1), dt, 12);
    p.eyeScale = s.eyeScale.step(1 + d.eyeScale, dt, 16);
    p.glow = s.glow.step(clamp(0.75 + d.glow, 0, 1.6), dt, 8);
    p.glowWidth = 0.5;
    p.breath = breath;
    p.mouthOpen = this.mouthOpen;
    p.time = time;
  }

  private addClip(gesture: ClipGesture, start: number): void {
    for (let i = 0; i < this.clipCount; i++) {
      if (this.clipGesture[i] === gesture) {
        this.clipStart[i] = start;
        return;
      }
    }
    if (this.clipCount < MAX_CLIPS) {
      this.clipGesture[this.clipCount] = gesture;
      this.clipStart[this.clipCount] = start;
      this.clipCount++;
      return;
    }
    // Keep the newest clips rather than growing without bound.
    for (let i = 1; i < MAX_CLIPS; i++) {
      this.clipGesture[i - 1] = this.clipGesture[i];
      this.clipStart[i - 1] = this.clipStart[i];
    }
    this.clipGesture[MAX_CLIPS - 1] = gesture;
    this.clipStart[MAX_CLIPS - 1] = start;
  }

  private removeExpiredClips(time: number): void {
    let w = 0;
    for (let i = 0; i < this.clipCount; i++) {
      const duration = CLIP_DURATION[this.clipGesture[i]];
      if (time - this.clipStart[i] > duration) continue;
      if (w !== i) {
        this.clipGesture[w] = this.clipGesture[i];
        this.clipStart[w] = this.clipStart[i];
      }
      w++;
    }
    this.clipCount = w;
  }

  private sleep(): void {
    this.clipCount = 0;
    this.isAsleep = true;
    this.sleepStart = this.time;
  }

  private wake(): void {
    this.isAsleep = false;
    this.clipCount = 0;
    this.addClip("surprised", this.time);
    this.addClip("doubleBlink", this.time + 0.1);
  }
}
