import type { Pose } from "./engine.js";
import { PersonaLayout } from "./layout.js";
import {
  clipOffset,
  headModel,
  multiply,
  perspective,
  transform4,
  translation,
} from "./matrix.js";
import type { HeadMesh } from "./parseGlb.js";

const BODY_VS = `#version 300 es
precision highp float;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const BODY_FS = `#version 300 es
precision highp float;

uniform vec4 uEyes;    // lEyeBlink, rEyeBlink, smileEyes, glow
uniform vec4 uLook;    // glowWidth, shading, dark, eyeScale
uniform vec4 uBody;    // neckTop.x, bodyShift.x, breath, neckTop.y
uniform vec4 uCanvas;  // block centre x/y (px), block size (px), 1/block size
uniform vec2 uResolution;

out vec4 fragColor;

float saturate(float x) { return clamp(x, 0.0, 1.0); }

float profileWidth(float y, vec2 a, vec2 b, float slopeA, float slopeB) {
  float span = b.x - a.x;
  float t = saturate((y - a.x) / span);
  return mix(a.y, b.y, t * t * (3.0 - 2.0 * t))
       + span * t * (1.0 - t) * ((1.0 - t) * slopeA - t * slopeB);
}

void main() {
  // Block space: origin at the block centre, y down, 1 unit = block size.
  vec2 fc = vec2(gl_FragCoord.x, uResolution.y - gl_FragCoord.y);
  vec2 p = (fc - uCanvas.xy) / uCanvas.z;
  float dark = uLook.z;
  float neckX = uBody.x;
  float shift = uBody.y;
  float breath = uBody.z;
  float headY = uBody.w;

  p.y -= breath * 0.004 * smoothstep(headY, 0.15, p.y);

  vec2 neckTop = vec2(neckX, headY);
  vec2 collar = vec2(0.070, 0.089);
  vec2 shoulder = vec2(0.193, 0.282);
  vec2 outerEdge = vec2(0.310, 0.382);
  float width;
  if (p.y < collar.x) {
    width = profileWidth(p.y, vec2(min(headY, collar.x - 0.01), 0.081), collar, 0.0, 0.20);
  } else if (p.y < shoulder.x) {
    width = profileWidth(p.y, collar, shoulder, 0.20, 2.2);
  } else {
    width = profileWidth(p.y, shoulder, outerEdge, 2.2, 0.0);
  }
  width *= mix(0.55, 1.0, smoothstep(headY, headY + 0.085, p.y));
  float bodyCenter = mix(neckX, shift, smoothstep(headY, outerEdge.x, p.y));
  float d = max(abs(p.x - bodyCenter) - width, headY - p.y);
  float softness = mix(0.002, 0.040, smoothstep(0.22, 0.46, p.y)) + uCanvas.w;
  float alpha = 1.0 - smoothstep(-softness, softness, d);
  float fadeY = p.y + 0.045 * pow(saturate(abs(p.x - bodyCenter) / width), 2.0);
  alpha *= 1.0 - smoothstep(0.275, 0.51, fadeY);
  if (alpha <= 0.001) discard;

  float side = abs(p.x - shift);
  float neckness = 1.0 - smoothstep(0.03, 0.14,
    abs(p.x - mix(neckX, shift, smoothstep(neckTop.y, 0.2, p.y))));

  vec3 light = vec3(1.00, 0.56, 0.22);
  light = mix(light, vec3(1.00, 0.78, 0.25),
    (1.0 - smoothstep(neckTop.y + 0.085, neckTop.y + 0.205, p.y)) * neckness);
  light = mix(light, vec3(0.96, 0.50, 0.48), smoothstep(0.14, 0.28, p.y) * 0.6);
  light = mix(light, vec3(0.66, 0.52, 0.90),
    smoothstep(0.05, 0.22, side) * smoothstep(0.10, 0.22, p.y));
  float lower = smoothstep(0.20, 0.40, p.y);
  vec3 haze = mix(vec3(0.62, 0.68, 0.95), vec3(0.72, 0.90, 0.84),
    smoothstep(-0.25, 0.20, p.x - shift));
  light = mix(light, haze, lower * 0.9);

  vec3 darkC = vec3(0.05, 0.18, 0.85);
  float throat = exp(-pow(length((p - vec2(mix(neckX, shift, 0.5), 0.14))
    * vec2(1.6, 1.0)) / 0.14, 2.0));
  darkC = mix(darkC, vec3(0.12, 0.34, 1.0),
    (1.0 - smoothstep(0.05, 0.30, side)) * 0.8);
  darkC = mix(darkC, vec3(0.88, 0.94, 1.0),
    saturate(throat * (0.85 + 0.4 * uEyes.w)));
  darkC *= mix(1.0, 0.35, lower);

  vec3 color = mix(light, darkC, dark);
  fragColor = vec4(color * alpha, alpha); // premultiplied
}`;

const HEAD_VS = `#version 300 es
precision highp float;

layout(location = 0) in vec3 aPosition;
layout(location = 1) in vec3 aNormal;

uniform mat4 uViewProjection;
uniform mat4 uModel;

out vec3 vObject;
out vec3 vNormal;
out vec3 vWorld;

void main() {
  vec4 world = uModel * vec4(aPosition, 1.0);
  vObject = aPosition;
  vNormal = normalize(mat3(uModel) * aNormal);
  vWorld = world.xyz;
  gl_Position = uViewProjection * world;
}`;

const HEAD_FS = `#version 300 es
precision highp float;

uniform vec4 uEyes;    // lEyeBlink, rEyeBlink, smileEyes, glow
uniform vec4 uLook;    // glowWidth, shading, dark, eyeScale
uniform vec4 uGaze;    // eyeOffset.x, eyeOffset.y, time, squint
uniform vec3 uCameraPosition;

in vec3 vObject;
in vec3 vNormal;
in vec3 vWorld;
out vec4 fragColor;

float saturate(float x) { return clamp(x, 0.0, 1.0); }

vec3 ramp(float t, vec3 c0, float t0, vec3 c1, float t1) {
  return mix(c0, c1, smoothstep(t0, t1, t));
}

vec3 headLight(float t) {
  vec3 c = vec3(1.00, 0.86, 0.25);
  c = ramp(t, c, -1.00, vec3(1.00, 0.58, 0.22), -0.55);
  c = ramp(t, c, -0.55, vec3(0.97, 0.38, 0.43), -0.05);
  c = ramp(t, c, -0.05, vec3(0.86, 0.40, 0.60), 0.45);
  c = ramp(t, c, 0.45, vec3(0.63, 0.53, 0.87), 1.00);
  return c;
}

vec3 headDark(float t) {
  vec3 c = vec3(0.86, 0.93, 1.00);
  c = ramp(t, c, -1.00, vec3(0.36, 0.58, 1.00), -0.55);
  c = ramp(t, c, -0.55, vec3(0.16, 0.38, 1.00), 0.10);
  c = ramp(t, c, 0.10, vec3(0.10, 0.24, 0.92), 1.00);
  return c;
}

float sdRoundBox(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + r;
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}

float sdArc(vec2 p, float radius, float thickness, float halfAngle) {
  p.x = abs(p.x);
  vec2 sc = vec2(sin(halfAngle), cos(halfAngle));
  float d = (sc.y * p.x > sc.x * p.y)
    ? length(p - sc * radius)
    : abs(length(p) - radius);
  return d - thickness;
}

float eyeDistance(vec2 p, float side, float blink, float smile, float squint,
                  float scale, vec2 offset) {
  vec2 center = vec2(0.145 * side, -0.065) + offset;
  vec2 q = p - center;
  float a = -0.20 * side;
  q = vec2(cos(a) * q.x - sin(a) * q.y, sin(a) * q.x + cos(a) * q.y);

  float openv = max(1.0 - blink, 0.0);
  openv *= 1.0 - 0.45 * squint;
  float w = 0.064 * scale * (1.0 + 0.30 * (1.0 - openv));
  float h = max(0.056 * scale * openv, 0.0075);
  float dEye = sdRoundBox(q, vec2(w, h), min(w, h) * 0.98);
  dEye = max(dEye, -q.y - h * mix(1.0, 0.45, openv));

  float dSmile = sdArc(q + vec2(0.0, 0.035 * scale), 0.062 * scale, 0.0085, 1.15);
  return mix(dEye, dSmile, smoothstep(0.0, 1.0, smile));
}

void main() {
  vec3 n = normalize(vNormal);
  vec3 v = normalize(uCameraPosition - vWorld);
  float facing = saturate(dot(n, v));
  float dark = uLook.z;

  float t = clamp((vObject.y + 0.03) / 0.59, -1.0, 1.0);
  float side = vObject.x / 0.41;
  vec3 light = headLight(t + side * 0.06);
  vec3 darkC = headDark(t);
  vec3 color = mix(light, darkC, dark);

  vec3 L = normalize(vec3(-0.4, 0.8, 0.6));
  float lambert = 0.55 + 0.45 * saturate(dot(n, L));
  color *= mix(1.0, lambert, uLook.y);

  float rim = 1.0 - facing;
  color += dark * vec3(0.25, 0.40, 1.0) * pow(rim, 3.0) * 0.6;

  vec2 p = vObject.xy;
  float onFace = smoothstep(0.18, 0.32, vObject.z);
  float blinkL = uEyes.x, blinkR = uEyes.y, smile = uEyes.z, glow = uEyes.w;
  float scale = uLook.w;
  vec2 offset = uGaze.xy * vec2(0.030, 0.020);
  float dL = eyeDistance(p, -1.0, blinkL, smile, uGaze.w, scale, offset);
  float dR = eyeDistance(p, 1.0, blinkR, smile, uGaze.w, scale, offset);
  float de = min(dL, dR);
  float aa = max(fwidth(de), 1e-4) * 0.9;
  float core = (1.0 - smoothstep(-aa, aa, de)) * onFace;
  float width = 0.006 + uLook.x * 0.045;
  float halo = glow * exp(-max(de, 0.0) / width) * onFace;

  vec3 haloColor = mix(vec3(1.0, 0.93, 0.86), vec3(0.80, 0.90, 1.0), dark);
  color = mix(color, haloColor, saturate(halo * 0.85));
  color = mix(color, vec3(1.0), core);

  float alpha = smoothstep(0.0, 0.18, facing);
  fragColor = vec4(color * alpha, alpha);
}`;

interface BodyUniforms {
  eyes: WebGLUniformLocation | null;
  look: WebGLUniformLocation | null;
  body: WebGLUniformLocation | null;
  canvas: WebGLUniformLocation | null;
  resolution: WebGLUniformLocation | null;
}

interface HeadUniforms {
  viewProjection: WebGLUniformLocation | null;
  model: WebGLUniformLocation | null;
  eyes: WebGLUniformLocation | null;
  look: WebGLUniformLocation | null;
  gaze: WebGLUniformLocation | null;
  cameraPosition: WebGLUniformLocation | null;
}

function compileShader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error("Unable to create shader");
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(`Shader compile failed: ${log ?? "unknown error"}`);
  }
  return shader;
}

function createProgram(
  gl: WebGL2RenderingContext,
  vertexSource: string,
  fragmentSource: string,
): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vertexSource);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fragmentSource);
  const program = gl.createProgram();
  if (!program) throw new Error("Unable to create program");
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program);
    gl.deleteProgram(program);
    throw new Error(`Program link failed: ${log ?? "unknown error"}`);
  }
  return program;
}

export class PersonaRenderer {
  private readonly gl: WebGL2RenderingContext;
  private readonly bodyProgram: WebGLProgram;
  private readonly headProgram: WebGLProgram;
  private readonly bodyUniforms: BodyUniforms;
  private readonly headUniforms: HeadUniforms;
  private readonly bodyVao: WebGLVertexArrayObject;
  private readonly headVao: WebGLVertexArrayObject;
  private readonly positionBuffer: WebGLBuffer;
  private readonly normalBuffer: WebGLBuffer;
  private readonly indexBuffer: WebGLBuffer;
  private readonly indexCount: number;

  private layout: PersonaLayout;
  private pixelWidth: number;
  private pixelHeight: number;

  private readonly projection = new Float32Array(16);
  private readonly view = new Float32Array(16);
  private readonly viewProjection = new Float32Array(16);
  private readonly finalViewProjection = new Float32Array(16);
  private readonly model = new Float32Array(16);
  private readonly neckLocal = new Float32Array([0, -0.2, 0.02, 1]);
  private readonly neckWorld = new Float32Array(4);
  private readonly neckClip = new Float32Array(4);

  constructor(canvas: HTMLCanvasElement, mesh: HeadMesh, width: number, height: number) {
    const gl = canvas.getContext("webgl2", {
      alpha: false,
      antialias: false,
      depth: true,
      premultipliedAlpha: true,
      // RELAY PATCH (avatar3d.entry): the canvas is consumed via
      // captureStream() for Meet. With preserveDrawingBuffer:false the
      // sampler reads the cleared buffer between presents (~91% white
      // frames measured). True keeps presented frames readable.
      preserveDrawingBuffer: true,
      powerPreference: "low-power",
    });
    if (!gl) throw new Error("WebGL2 is not available");
    this.gl = gl;

    this.bodyProgram = createProgram(gl, BODY_VS, BODY_FS);
    this.headProgram = createProgram(gl, HEAD_VS, HEAD_FS);

    const loc = (program: WebGLProgram, name: string): WebGLUniformLocation | null =>
      gl.getUniformLocation(program, name);
    this.bodyUniforms = {
      eyes: loc(this.bodyProgram, "uEyes"),
      look: loc(this.bodyProgram, "uLook"),
      body: loc(this.bodyProgram, "uBody"),
      canvas: loc(this.bodyProgram, "uCanvas"),
      resolution: loc(this.bodyProgram, "uResolution"),
    };
    this.headUniforms = {
      viewProjection: loc(this.headProgram, "uViewProjection"),
      model: loc(this.headProgram, "uModel"),
      eyes: loc(this.headProgram, "uEyes"),
      look: loc(this.headProgram, "uLook"),
      gaze: loc(this.headProgram, "uGaze"),
      cameraPosition: loc(this.headProgram, "uCameraPosition"),
    };

    this.bodyVao = gl.createVertexArray() as WebGLVertexArrayObject;
    this.headVao = gl.createVertexArray() as WebGLVertexArrayObject;
    this.positionBuffer = gl.createBuffer() as WebGLBuffer;
    this.normalBuffer = gl.createBuffer() as WebGLBuffer;
    this.indexBuffer = gl.createBuffer() as WebGLBuffer;
    this.indexCount = mesh.indexCount;

    gl.bindVertexArray(this.headVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.positionBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, mesh.positions, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.normalBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, mesh.normals, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.indexBuffer);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.indices, gl.STATIC_DRAW);
    gl.bindVertexArray(null);

    this.layout = new PersonaLayout(width, height);
    this.pixelWidth = width;
    this.pixelHeight = height;

    gl.disable(gl.DITHER);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.clearColor(1, 1, 1, 1);
  }

  resize(width: number, height: number, pixelRatio = 1): void {
    const gl = this.gl;
    this.pixelWidth = Math.max(1, Math.round(width * pixelRatio));
    this.pixelHeight = Math.max(1, Math.round(height * pixelRatio));
    gl.canvas.width = this.pixelWidth;
    gl.canvas.height = this.pixelHeight;
    (gl.canvas as HTMLCanvasElement).style.width = `${width}px`;
    (gl.canvas as HTMLCanvasElement).style.height = `${height}px`;
    this.layout = new PersonaLayout(this.pixelWidth, this.pixelHeight);
  }

  render(pose: Pose, dark = 0): void {
    const gl = this.gl;
    const width = this.pixelWidth;
    const height = this.pixelHeight;
    const layout = this.layout;

    const distance = 3;
    const headPx = PersonaLayout.headHeight * layout.unit;
    const visible = (1.16 * height) / headPx;
    const fov = 2 * Math.atan(visible / 2 / distance);
    perspective(this.projection, fov, width / height, 0.1, 50);
    translation(this.view, 0, 0, -distance);
    multiply(this.viewProjection, this.projection, this.view);
    const ndcX = (2 * layout.headCenterX) / width - 1;
    const ndcY = 1 - (2 * layout.headCenterY) / height;
    clipOffset(this.finalViewProjection, this.viewProjection, ndcX, ndcY);

    headModel(this.model, pose.yaw, pose.pitch, pose.roll, pose.lift, pose.lean);

    transform4(this.neckWorld, this.model, this.neckLocal);
    transform4(this.neckClip, this.finalViewProjection, this.neckWorld);
    const neckPxX = ((this.neckClip[0] / this.neckClip[3] + 1) / 2) * width;
    const neckPxY = ((1 - this.neckClip[1] / this.neckClip[3]) / 2) * height;
    const neckX = (neckPxX - layout.centerX) / layout.unit;
    const neckY = (neckPxY - layout.centerY) / layout.unit;

    const bg = 1 - dark;
    gl.viewport(0, 0, width, height);
    gl.clearColor(bg, bg, bg, 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    // Body: 2D SDF silhouette behind the head, no depth writes.
    gl.disable(gl.DEPTH_TEST);
    gl.depthMask(false);
    gl.disable(gl.CULL_FACE);
    gl.useProgram(this.bodyProgram);
    gl.uniform4f(this.bodyUniforms.eyes, pose.blinkL, pose.blinkR, pose.smile, pose.glow);
    gl.uniform4f(this.bodyUniforms.look, pose.glowWidth, 0, dark, pose.eyeScale);
    gl.uniform4f(this.bodyUniforms.body, neckX, pose.bodyShift, pose.breath, neckY);
    gl.uniform4f(
      this.bodyUniforms.canvas,
      layout.centerX,
      layout.centerY,
      layout.unit,
      1 / layout.unit,
    );
    gl.uniform2f(this.bodyUniforms.resolution, width, height);
    gl.bindVertexArray(this.bodyVao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // Head: 3D mesh with the eye SDF painted on the face plane.
    gl.enable(gl.DEPTH_TEST);
    gl.depthMask(true);
    gl.enable(gl.CULL_FACE);
    gl.cullFace(gl.BACK);
    gl.frontFace(gl.CCW);
    gl.useProgram(this.headProgram);
    gl.uniformMatrix4fv(this.headUniforms.viewProjection, false, this.finalViewProjection);
    gl.uniformMatrix4fv(this.headUniforms.model, false, this.model);
    gl.uniform4f(this.headUniforms.eyes, pose.blinkL, pose.blinkR, pose.smile, pose.glow);
    gl.uniform4f(this.headUniforms.look, pose.glowWidth, 0, dark, pose.eyeScale);
    gl.uniform4f(this.headUniforms.gaze, pose.eyeX, pose.eyeY, pose.time, pose.squint);
    gl.uniform3f(this.headUniforms.cameraPosition, 0, 0, distance);
    gl.bindVertexArray(this.headVao);
    gl.drawElements(gl.TRIANGLES, this.indexCount, gl.UNSIGNED_INT, 0);

    gl.bindVertexArray(null);
  }

  destroy(): void {
    const gl = this.gl;
    gl.deleteProgram(this.bodyProgram);
    gl.deleteProgram(this.headProgram);
    gl.deleteBuffer(this.positionBuffer);
    gl.deleteBuffer(this.normalBuffer);
    gl.deleteBuffer(this.indexBuffer);
    gl.deleteVertexArray(this.bodyVao);
    gl.deleteVertexArray(this.headVao);
    gl.getExtension("WEBGL_lose_context")?.loseContext();
  }
}
