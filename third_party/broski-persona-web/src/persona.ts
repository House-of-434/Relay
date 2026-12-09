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

  let raf = 0;
  let last = 0;
  let destroyed = false;

  const frame = (now: number): void => {
    if (destroyed) return;
    const dt = last === 0 ? 1 / 60 : (now - last) / 1000;
    last = now;
    engine.step(dt);
    renderer.render(engine.pose);
    raf = requestAnimationFrame(frame);
  };
  raf = requestAnimationFrame(frame);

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
      cancelAnimationFrame(raf);
      renderer.destroy();
    },
  };
}
