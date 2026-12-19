import { PersonaEngine } from "./engine.js";
import { HEAD_GLB_BASE64 } from "./generated/head.js";
import { parseHeadGlb } from "./parseGlb.js";
import { PersonaRenderer } from "./renderer.js";
import type { PersonaGesture, PersonaHandle, PersonaOptions, PersonaState } from "./types.js";

export type { PersonaGesture, PersonaHandle, PersonaOptions, PersonaState } from "./types.js";

function initialSize(
  explicit: number | undefined,
  cssSize: number,
  attrSize: number,
): number {
  if (explicit !== undefined) return explicit;
  if (cssSize > 0) return cssSize;
  if (attrSize > 0) return attrSize;
  return 360;
}

/**
 * Creates a persona rendered into `canvas`. The module is self-contained:
 * the head GLB is embedded, there is no fetch, no font, and no runtime
 * dependency beyond WebGL2.
 */
export function createPersona(
  canvas: HTMLCanvasElement,
  options: PersonaOptions = {},
): PersonaHandle {
  const pixelRatio = Math.min(1, Math.max(0, options.pixelRatio ?? 1)) || 1;
  const width = initialSize(options.width, canvas.clientWidth, canvas.width);
  const height = initialSize(options.height, canvas.clientHeight, canvas.height);

  const engine = new PersonaEngine();
  const renderer = new PersonaRenderer(canvas, parseHeadGlb(HEAD_GLB_BASE64), width, height);
  renderer.resize(width, height, pixelRatio);

  // RELAY PATCH (avatar3d.entry): timer-driven loop. Chromium throttles
  // requestAnimationFrame in hidden tabs to ~1 fps (measured 1.3–1.5 fps in the
  // background of two concurrent captures), while setInterval keeps firing
  // because Playwright launches with --disable-background-timer-throttling.
  // Driving from a timer makes the avatar render identically in both tabs.
  // Upstream behaviour is unchanged when `driver` is omitted.
  const driver = options.driver ?? "raf";
  const fps = Math.max(1, Math.min(60, options.fps ?? 30));
  let timer: ReturnType<typeof setInterval> | 0 = 0;
  let raf = 0;
  let last = 0;
  let destroyed = false;

  const tick = (): void => {
    if (destroyed) return;
    const now = performance.now();
    const dt = last === 0 ? 1 / fps : Math.min(0.25, (now - last) / 1000);
    last = now;
    engine.step(dt);
    renderer.render(engine.pose);
  };

  const frame = (now: number): void => {
    if (destroyed) return;
    const dt = last === 0 ? 1 / fps : Math.min(0.25, (now - last) / 1000);
    last = now;
    engine.step(dt);
    renderer.render(engine.pose);
    raf = requestAnimationFrame(frame);
  };

  if (driver === "interval") timer = setInterval(tick, Math.round(1000 / fps));
  else raf = requestAnimationFrame(frame);

  return {
    play(gesture: PersonaGesture): void {
      engine.play(gesture);
    },
    setState(state: PersonaState): void {
      engine.setState(state);
    },
    setAttention(x: number, y: number): void {
      engine.setAttention(x, y);
    },
    setMouthOpen(v: number): void {
      engine.setMouthOpen(v);
    },
    resize(nextWidth: number, nextHeight: number): void {
      renderer.resize(nextWidth, nextHeight, pixelRatio);
    },
    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      if (timer) clearInterval(timer);
      cancelAnimationFrame(raf);
      renderer.destroy();
    },
  };
}
