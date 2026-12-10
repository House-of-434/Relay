/** Minimal GLB reader for the single-mesh head asset produced by usdz-to-glb.mjs. */

export interface HeadMesh {
  positions: Float32Array;
  normals: Float32Array;
  indices: Uint32Array;
  indexCount: number;
}

interface GltfAccessor {
  bufferView: number;
  byteOffset?: number;
  componentType: number;
  count: number;
  type: string;
}

interface GltfBufferView {
  byteOffset?: number;
  byteLength: number;
}

interface GltfJson {
  accessors: GltfAccessor[];
  bufferViews: GltfBufferView[];
}

function decodeBase64(base64: string): Uint8Array {
  if (typeof globalThis.atob !== "function") {
    throw new Error("Base64 decoding is unavailable in this environment");
  }
  const raw = globalThis.atob(base64);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

function readAccessor(
  bytes: Uint8Array,
  binStart: number,
  json: GltfJson,
  index: number,
  components: 1 | 3 | 4,
): Float32Array | Uint32Array {
  const accessor = json.accessors[index];
  const view = json.bufferViews[accessor.bufferView];
  const start = binStart + (view.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
  const byteLength = accessor.count * components * 4;
  const copy = bytes.slice(start, start + byteLength);
  return accessor.componentType === 5126
    ? new Float32Array(copy.buffer, 0, accessor.count * components)
    : new Uint32Array(copy.buffer, 0, accessor.count * components);
}

export function parseHeadGlb(base64: string): HeadMesh {
  const bytes = decodeBase64(base64);
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (header.getUint32(0, true) !== 0x46546c67) throw new Error("Not a GLB file");
  if (header.getUint32(4, true) !== 2) throw new Error("Unsupported GLB version");

  const jsonLength = header.getUint32(12, true);
  const jsonType = header.getUint32(16, true);
  if (jsonType !== 0x4e4f534a) throw new Error("Missing GLB JSON chunk");
  const jsonText = new TextDecoder().decode(bytes.subarray(20, 20 + jsonLength));
  const json = JSON.parse(jsonText) as GltfJson;

  const binHeader = 20 + jsonLength;
  const binLength = header.getUint32(binHeader, true);
  const binType = header.getUint32(binHeader + 4, true);
  if (binType !== 0x004e4942) throw new Error("Missing GLB BIN chunk");
  const binStart = binHeader + 8;
  if (binStart + binLength > bytes.byteLength) throw new Error("Truncated GLB");

  const positions = readAccessor(bytes, binStart, json, 0, 3) as Float32Array;
  const normals = readAccessor(bytes, binStart, json, 1, 3) as Float32Array;
  const indices = readAccessor(bytes, binStart, json, 3, 1) as Uint32Array;
  if (positions.length % 3 !== 0) throw new Error("Bad position accessor");
  if (normals.length !== positions.length) throw new Error("Normal count mismatch");

  return { positions, normals, indices, indexCount: indices.length };
}
