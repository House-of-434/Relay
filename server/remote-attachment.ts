import { createHash } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { basename } from "node:path";

import {
  extensionForFileMime,
  extensionForMime,
  saveFile,
  saveImage,
} from "./attachments.ts";
import { mimeFor } from "./message-file.ts";
import { validateSlackAttachmentContent } from "./slack-attachments.ts";

export const REMOTE_ATTACHMENT_MAX_BYTES = 25 * 1024 * 1024;
const REMOTE_ATTACHMENT_TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 5;

export interface SavedRemoteAttachment {
  attachment:
    | { kind: "image"; path: string; mime: string; name?: string }
    | { kind: "file"; path: string; mime: string; name: string };
  bytes: number;
  name: string;
}

export interface RemoteDownload {
  bytes: Buffer;
  mime: string;
  filename: string;
}

export class RemoteAttachmentError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "RemoteAttachmentError";
    this.status = status;
  }
}

function privateIPv4(address: string): boolean {
  const parts = address.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [a, b] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && (b === 0 || b === 168)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && (b === 51) && parts[2] === 100) return true;
  if (a === 203 && b === 0 && parts[2] === 113) return true;
  if (a >= 224) return true;
  return false;
}

function privateIPv6(address: string): boolean {
  const value = address.toLowerCase().replace(/^\[|\]$/g, "");
  if (value === "::" || value === "::1" || value === "0:0:0:0:0:0:0:1") return true;
  if (value.startsWith("::ffff:")) return privateIPv4(value.slice(7));
  if (value.startsWith("fe80:") || value.startsWith("fc") || value.startsWith("fd") || value.startsWith("ff")) return true;
  if (value.startsWith("2001:db8")) return true;
  return false;
}

export function isPrivateAddress(address: string): boolean {
  const kind = isIP(address);
  if (kind === 4) return privateIPv4(address);
  if (kind === 6) return privateIPv6(address);
  return true;
}

function safeLookup(hostname: string, options: { family?: number; all?: boolean }, callback: (
  error: NodeJS.ErrnoException | null,
  address: string | Array<{ address: string; family: number }>,
  family?: number,
) => void): void {
  if (isIP(hostname)) {
    if (isPrivateAddress(hostname)) {
      callback(Object.assign(new Error("remote host is not allowed"), { code: "EACCES" }), "", 0);
      return;
    }
    const family = isIP(hostname);
    callback(null, options.all ? [{ address: hostname, family }] : hostname, family);
    return;
  }
  void dnsLookup(hostname, { all: true, verbatim: true }).then((addresses) => {
    if (addresses.length === 0 || addresses.some((entry) => isPrivateAddress(entry.address))) {
      callback(Object.assign(new Error("remote host is not allowed"), { code: "EACCES" }), "", 0);
      return;
    }
    const safe = addresses.map((entry) => ({ address: entry.address, family: entry.family }));
    callback(null, options.all ? safe : safe[0]!.address, safe[0]!.family);
  }).catch((error: unknown) => {
    callback(error instanceof Error ? error as NodeJS.ErrnoException : Object.assign(new Error("remote host lookup failed"), { code: "ENOTFOUND" }), "", 0);
  });
}

export function assertSafeRemoteUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new RemoteAttachmentError(400, "remote attachment URL is invalid");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new RemoteAttachmentError(400, "remote attachments must use HTTP or HTTPS");
  }
  if (url.username || url.password) {
    throw new RemoteAttachmentError(400, "remote attachment URLs cannot carry credentials");
  }
  const defaultPort = url.protocol === "https:" ? "443" : "80";
  if (url.port && url.port !== defaultPort) {
    throw new RemoteAttachmentError(400, `remote attachments must use port ${defaultPort}`);
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (!host || host === "localhost" || host.endsWith(".localhost")) {
    throw new RemoteAttachmentError(400, "remote host is not allowed");
  }
  if (isIP(host) && isPrivateAddress(host)) {
    throw new RemoteAttachmentError(400, "remote host is not allowed");
  }
  return url;
}

interface RawResponse {
  status: number;
  location?: string;
  contentType?: string;
  contentDisposition?: string;
  contentLength?: number;
  bytes: Buffer;
}

function requestOnce(url: URL): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const secure = url.protocol === "https:";
    const handleResponse = (response: import("node:http").IncomingMessage): void => {
      const status = response.statusCode ?? 0;
      const location = typeof response.headers.location === "string" ? response.headers.location : undefined;
      const contentType = typeof response.headers["content-type"] === "string"
        ? response.headers["content-type"]
        : undefined;
      const contentDisposition = typeof response.headers["content-disposition"] === "string"
        ? response.headers["content-disposition"]
        : undefined;
      if (status >= 300 && status < 400 && location) {
        response.resume();
        resolve({ status, location, bytes: Buffer.alloc(0) });
        return;
      }
      if (status !== 200) {
        response.resume();
        reject(new RemoteAttachmentError(status === 404 ? 404 : 502, "remote file could not be fetched"));
        return;
      }
      const declared = Number(response.headers["content-length"]);
      if (Number.isFinite(declared) && declared > REMOTE_ATTACHMENT_MAX_BYTES) {
        response.resume();
        reject(new RemoteAttachmentError(413, `remote file exceeds ${REMOTE_ATTACHMENT_MAX_BYTES} bytes`));
        return;
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      response.on("data", (chunk: Buffer) => {
        bytes += chunk.byteLength;
        if (bytes > REMOTE_ATTACHMENT_MAX_BYTES) {
          response.destroy();
          reject(new RemoteAttachmentError(413, `remote file exceeds ${REMOTE_ATTACHMENT_MAX_BYTES} bytes`));
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => {
        resolve({
          status,
          ...(contentType ? { contentType } : {}),
          ...(contentDisposition ? { contentDisposition } : {}),
          contentLength: Number.isFinite(declared) ? declared : undefined,
          bytes: Buffer.concat(chunks, bytes),
        });
      });
      response.on("error", () => reject(new RemoteAttachmentError(502, "remote file could not be fetched")));
    };
    const options = {
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port || (secure ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      method: "GET",
      headers: {
        accept: "image/*,application/pdf,text/plain,text/csv,application/json,audio/*,video/*",
        "user-agent": "Relay attachment fetch",
      },
      lookup: safeLookup as LookupFunction,
      timeout: REMOTE_ATTACHMENT_TIMEOUT_MS,
    };
    const request = secure
      ? httpsRequest({ ...options, servername: url.hostname }, handleResponse)
      : httpRequest(options, handleResponse);
    request.on("timeout", () => request.destroy(new RemoteAttachmentError(504, "remote file download timed out")));
    request.on("error", (error) => {
      reject(error instanceof RemoteAttachmentError ? error : new RemoteAttachmentError(502, "remote file could not be fetched"));
    });
    request.end();
  });
}

function filenameFromDisposition(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(value)?.[1];
  const plain = /filename="?([^";]+)"?/i.exec(value)?.[1];
  for (const candidate of [encoded, plain]) {
    if (!candidate) continue;
    try {
      return decodeURIComponent(candidate.trim());
    } catch {
      return candidate.trim();
    }
  }
  return undefined;
}

function safeDisplayName(value: string | undefined): string | undefined {
  const name = (value ?? "").replace(/\\/g, "/").split("/").pop()?.trim();
  if (!name) return undefined;
  const clean = Array.from(name, (character) => {
    const code = character.charCodeAt(0);
    return code <= 31 || code === 127 || "<>:\"|?*".includes(character) ? "_" : character;
  }).join("").replace(/^\.+/, "");
  return clean.slice(0, 180) || undefined;
}

export async function downloadRemoteAttachment(
  raw: string,
  download: (url: URL) => Promise<RemoteDownload> = async (url) => {
    let current = url;
    for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
      const response = await requestOnce(current);
      if (response.location) {
        current = assertSafeRemoteUrl(new URL(response.location, current).toString());
        continue;
      }
      return {
        bytes: response.bytes,
        mime: response.contentType ?? "",
        filename: filenameFromDisposition(response.contentDisposition) ?? "",
      };
    }
    throw new RemoteAttachmentError(502, "remote file redirected too many times");
  },
): Promise<RemoteDownload> {
  const url = assertSafeRemoteUrl(raw);
  const result = await download(url);
  return result;
}

async function* oneChunk(bytes: Buffer): AsyncGenerator<Buffer> {
  yield bytes;
}

function uploadIdFor(url: string, bytes: Buffer): string {
  const digest = createHash("sha256").update(`relay-remote:${url}`).update(bytes).digest();
  digest[6] = (digest[6]! & 0x0f) | 0x50;
  digest[8] = (digest[8]! & 0x3f) | 0x80;
  const hex = digest.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** Download one public HTTPS file, verify its bytes, and persist it in the
 * same attachment store the chat and Slack delivery already use. */
export async function saveRemoteAttachment(input: {
  url: string;
  name?: string;
  download?: (url: URL) => Promise<RemoteDownload>;
}): Promise<SavedRemoteAttachment> {
  const url = assertSafeRemoteUrl(input.url);
  const downloaded = await downloadRemoteAttachment(input.url, input.download);
  const filename = safeDisplayName(input.name)
    ?? safeDisplayName(downloaded.filename)
    ?? safeDisplayName(basename(url.pathname))
    ?? "attachment";
  const mime = (downloaded.mime || mimeFor(filename)).split(";")[0]!.trim().toLowerCase();
  const uploadId = uploadIdFor(url.toString(), downloaded.bytes);

  try {
    validateSlackAttachmentContent({ name: filename, mime, bytes: downloaded.bytes });
    if (extensionForMime(mime)) {
      const saved = saveImage(downloaded.bytes, mime, uploadId);
      return {
        attachment: { kind: "image", path: saved.path, mime: saved.mime, name: filename },
        bytes: saved.bytes,
        name: filename,
      };
    }
    if (extensionForFileMime(mime)) {
      const saved = await saveFile(oneChunk(downloaded.bytes), filename, mime, {
        uploadId,
        expectedBytes: downloaded.bytes.byteLength,
      });
      return {
        attachment: { kind: "file", path: saved.path, mime: saved.mime, name: saved.name },
        bytes: saved.bytes,
        name: saved.name,
      };
    }
    throw new RemoteAttachmentError(415, "remote file type is not supported");
  } catch (error) {
    if (error instanceof RemoteAttachmentError) throw error;
    throw new RemoteAttachmentError(
      typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : 400,
      error instanceof Error ? error.message : "remote file could not be attached",
    );
  }
}