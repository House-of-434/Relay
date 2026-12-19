/** Minimal column-major 4x4 helpers. All functions write into caller-owned arrays. */

export type Mat4 = Float32Array;

export function identity(out: Mat4): void {
  out.fill(0);
  out[0] = 1;
  out[5] = 1;
  out[10] = 1;
  out[15] = 1;
}

export function multiply(out: Mat4, a: Mat4, b: Mat4): void {
  const a00 = a[0], a01 = a[1], a02 = a[2], a03 = a[3];
  const a10 = a[4], a11 = a[5], a12 = a[6], a13 = a[7];
  const a20 = a[8], a21 = a[9], a22 = a[10], a23 = a[11];
  const a30 = a[12], a31 = a[13], a32 = a[14], a33 = a[15];

  for (let i = 0; i < 4; i++) {
    const b0 = b[i * 4], b1 = b[i * 4 + 1], b2 = b[i * 4 + 2], b3 = b[i * 4 + 3];
    out[i * 4] = a00 * b0 + a10 * b1 + a20 * b2 + a30 * b3;
    out[i * 4 + 1] = a01 * b0 + a11 * b1 + a21 * b2 + a31 * b3;
    out[i * 4 + 2] = a02 * b0 + a12 * b1 + a22 * b2 + a32 * b3;
    out[i * 4 + 3] = a03 * b0 + a13 * b1 + a23 * b2 + a33 * b3;
  }
}

export function translation(out: Mat4, x: number, y: number, z: number): void {
  identity(out);
  out[12] = x;
  out[13] = y;
  out[14] = z;
}

export function perspective(
  out: Mat4,
  fovY: number,
  aspect: number,
  near: number,
  far: number,
): void {
  const ys = 1 / Math.tan(fovY / 2);
  const xs = ys / aspect;
  const zs = far / (near - far);
  out.fill(0);
  out[0] = xs;
  out[5] = ys;
  out[10] = zs;
  out[11] = -1;
  out[14] = zs * near;
}

/** Pre-multiply by a translation in clip space (the head's screen offset). */
export function clipOffset(out: Mat4, m: Mat4, x: number, y: number): void {
  out.set(m);
  for (let r = 0; r < 4; r++) {
    out[12 + r] = m[12 + r] + x * m[r] + y * m[4 + r];
  }
}

/**
 * Head pose with the pivot low in the skull, matching Renderer.swift:
 * T(0,lift,lean) * T(pivot) * Ry(yaw) * Rx(-pitch) * Rz(roll) * T(-pivot).
 */
export function headModel(
  out: Mat4,
  yaw: number,
  pitch: number,
  roll: number,
  lift: number,
  lean: number,
): void {
  const cy = Math.cos(yaw), sy = Math.sin(yaw);
  const cx = Math.cos(-pitch), sx = Math.sin(-pitch);
  const cz = Math.cos(roll), sz = Math.sin(roll);

  // R = Ry * Rx * Rz, column-major.
  const r00 = cy * cz + sy * sx * sz;
  const r01 = cx * sz;
  const r02 = -sy * cz + cy * sx * sz;
  const r10 = -cy * sz + sy * sx * cz;
  const r11 = cx * cz;
  const r12 = sy * sz + cy * sx * cz;
  const r20 = sy * cx;
  const r21 = -sx;
  const r22 = cy * cx;

  const px = 0, py = -0.42, pz = -0.05;
  // t = base + pivot - R * pivot
  const tx = 0 + px - (r00 * px + r10 * py + r20 * pz);
  const ty = lift + py - (r01 * px + r11 * py + r21 * pz);
  const tz = lean + pz - (r02 * px + r12 * py + r22 * pz);

  out[0] = r00; out[1] = r01; out[2] = r02; out[3] = 0;
  out[4] = r10; out[5] = r11; out[6] = r12; out[7] = 0;
  out[8] = r20; out[9] = r21; out[10] = r22; out[11] = 0;
  out[12] = tx; out[13] = ty; out[14] = tz; out[15] = 1;
}

/** out4 = m * v. `out4` must not alias `v`. */
export function transform4(out4: Float32Array, m: Mat4, v: Float32Array): void {
  const x = v[0], y = v[1], z = v[2], w = v[3];
  out4[0] = m[0] * x + m[4] * y + m[8] * z + m[12] * w;
  out4[1] = m[1] * x + m[5] * y + m[9] * z + m[13] * w;
  out4[2] = m[2] * x + m[6] * y + m[10] * z + m[14] * w;
  out4[3] = m[3] * x + m[7] * y + m[11] * z + m[15] * w;
}
