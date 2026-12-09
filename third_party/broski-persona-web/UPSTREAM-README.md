# Broski persona — WebGL2 port

A dependency-free TypeScript/WebGL2 port of the Broski persona: the `Head.usdz`
mesh rendered with the `Shaders.metal` look (height gradient, soft silhouette,
SDF eyes) over the procedural 2D SDF body, driven by a port of `PersonaEngine`
(springs, idle life, attention, gesture clips).

Runtime dependencies: **none**. Dev dependencies: TypeScript and `@types/node`.
No fetch, no fonts, no camera, no WebGPU.

## Run the demo

```sh
cd web
npm install
npm run demo
# open http://127.0.0.1:4173/demo/
```

The demo renders at 360×360, has a button for each gesture, state buttons, a
mouth slider, and an FPS readout. It calls `canvas.captureStream(24)` on load and
exposes the stream as `window.personaStream` (live track, 360×360).

Measured in Chromium headless with SwiftShader (Vulkan software renderer),
360×360, pixel ratio 1: **~100–110 fps** (102 fps in the final 4 s run, 102 fps
after playing every gesture). Minimum requirement is 24 fps.

## Build and test

```sh
cd web
npm run build   # tsc -> dist/
npm test        # build + node --test (spring solver + gesture transitions)
npm run check   # type-check only
```

Pure logic lives in `src/spring.ts`, `src/gestures.ts`, `src/engine.ts`, and
`src/layout.ts`; rendering lives in `src/renderer.ts` and `src/persona.ts`.

## API

```ts
import { createPersona, type PersonaGesture } from "./dist/src/persona.js";

const persona = createPersona(canvas, { width: 360, height: 360, pixelRatio: 1 });

persona.play("winkR");
persona.setState("listening");
persona.setAttention(0.4, -0.2);   // normalized -1..1, +y up
persona.setMouthOpen(0.6);         // stored for future lip-sync; no mouth is drawn
persona.resize(512, 512);
persona.destroy();
```

```ts
export type PersonaGesture =
  | "blink" | "winkL" | "winkR" | "smile" | "tilt" | "nod" | "shake"
  | "lookAround" | "surprised" | "squint" | "think" | "listen" | "sleep" | "wake";

export interface PersonaHandle {
  play(gesture: PersonaGesture): void;
  setState(state: "idle" | "listening" | "thinking" | "speaking"): void;
  setAttention(x: number, y: number): void;
  setMouthOpen(v: number): void;
  resize(width: number, height: number): void;
  destroy(): void;
}

export function createPersona(
  canvas: HTMLCanvasElement,
  options?: { width?: number; height?: number; pixelRatio?: number },
): PersonaHandle;
```

`pixelRatio` is clamped to at most 1. Sizes are CSS pixels; the drawing buffer is
`round(size × pixelRatio)`. `sleep` holds until `wake` (or any other gesture,
which wakes first, matching the Swift engine). Replaying an active gesture
restarts it rather than stacking. `setAttention` expires after 2.5 s without an
update.

### Determinism

`PersonaEngine` takes `{ seed }` and uses a Mulberry32 RNG for blink/saccade
timing. A fixed `dt` sequence with a fixed seed produces an identical pose
sequence; the test suite checks this. `createPersona` uses the default seed `1`.

```ts
import { PersonaEngine } from "./dist/src/engine.js";
const engine = new PersonaEngine({ seed: 42 });
engine.step(1 / 24);
```

## Asset conversion

`scripts/usdz-to-glb.mjs` flattens `Head.usdz` with macOS `usdcat` (Xcode), reads
the USDA arrays, and writes:

- `assets/head.glb` — one mesh, `POSITION`, `NORMAL`, `COLOR_0` (the baked
  light gradient), `UNSIGNED_INT` indices: 12,513 vertices, 24,320 triangles.
- `src/generated/head.ts` — the same GLB as base64, embedded so the runtime
  never fetches anything.

```sh
node scripts/usdz-to-glb.mjs [path/to/Head.usdz]
```

Regeneration needs `usdcat`; normal use does not. The checked-in GLB/base64 are
already generated. The GLB is right-handed, +Y up, +Z forward, CCW front faces,
matching the Metal mesh orientation. The existing shader recomputes the gradient
from object-space height, so the baked `COLOR_0` is preserved in the asset but
not sampled at runtime — same as the app.

## Shader port notes

- `Shaders.metal` → GLSL ES 3.00 in `src/renderer.ts`. Uniforms are separate
  `uniform` values instead of one 16-byte-aligned struct; values and semantics
  are unchanged.
- Head: height ramps (`headLight`/`headDark`), optional Lambert shading, dark
  rim sheen, soft silhouette `smoothstep(0, 0.18, facing)`, premultiplied alpha,
  back-face culling, depth test/write. Eye SDF (`sdRoundBox`, `sdArc`, half-moon
  lower lid, blink/wink/smile/squint, glow halo, `fwidth` anti-aliasing) is a
  line-for-line port.
- Body: fullscreen oversized triangle, `gl_VertexID`, the same three
  `profileWidth` segments, breath offset, shoulder shift, soft edge, lower fade,
  light/dark palettes and premultiplied output. `gl_FragCoord` is Y-flipped with
  a resolution uniform because WebGL's origin is bottom-left.
- Projection changed from Metal's [0, 1] clip depth to WebGL's [-1, 1]; the
  camera, screen offset, pivot, eye lead/head follow/body trail and neck-tuck
  projection are otherwise unchanged.
- The engine still drives `eyeScale`, `glow`, `glowWidth`, `squint`, `gaze`,
  `breath` and `bodyShift` exactly as `Renderer.makeUniforms` did.

### Not ported faithfully / intentionally out of scope

- **Face tracking** (`FaceAttention`, Vision) is dropped. There is no camera
  access; use `setAttention` instead.
- **Audio / voice reactions** (`VoiceAttention`, `VoiceDynamics`) are dropped.
- **Real lip-sync** is not implemented. `setMouthOpen` stores a clamped value in
  the pose for a future renderer, but no mouth is drawn.
- **4× MSAA** is dropped for software-WebGL cost. The shaders keep their
  analytic anti-aliasing (`smoothstep`, `fwidth`); silhouettes may be marginally
  crisper than the Metal 4× MSAA output.
- **System dark mode** is dropped from the public API, so the renderer always
  uses the light palette. The dark branches are ported and `render(pose, dark)`
  accepts a value internally.
- **Public double-blink** is not in the requested API. Double blinks still occur
  during idle life and wake, internally.
- **The iOS/Mac app shell** is not ported.

## Operational notes

- Software-WebGL cost is dominated by the 24k-triangle head; there is one draw
  call for the body and one indexed draw for the head per frame. No per-frame
  allocations in `PersonaEngine.step` or `PersonaRenderer.render`; matrices,
  pose deltas and clip slots are preallocated.
- `destroy()` cancels the rAF loop, deletes buffers/programs/VAOs, and drops the
  WebGL context. Clip storage is fixed at 24 slots, so long runs cannot grow
  engine state.
- The source repository (`joeblau/broski`) has no license file. This directory
  is a derived work of that source; confirm licensing before redistribution.
