import type { IncomingMessage, ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { z } from "zod";

import type { RelayActor } from "./actor-assertion.ts";
import { requestHasCapability, verifyInternalRequest } from "./internal-request.ts";
import { extractDocumentText } from "./document-text.ts";
import { GOOGLE_API_SCOPE_CATALOG, GoogleApiGateway, type GoogleApiClientFor } from "./google-api.ts";
import type { GoogleConnectionMetadata } from "./google-connections.ts";
import { verifyMailApprovalReceipt } from "./mail-approval.ts";

export const INTERNAL_GMAIL_MESSAGES_LIST = "/api/internal/gmail/messages/list";
export const INTERNAL_GMAIL_MESSAGES_GET = "/api/internal/gmail/messages/get";
export const INTERNAL_GMAIL_SEND = "/api/internal/gmail/send";
export const INTERNAL_GMAIL_REPLY = "/api/internal/gmail/reply";
export const INTERNAL_GMAIL_ATTACHMENT_GET = "/api/internal/gmail/attachments/get";

const INTERNAL_GMAIL_PATHS = [
  INTERNAL_GMAIL_MESSAGES_LIST,
  INTERNAL_GMAIL_MESSAGES_GET,
  INTERNAL_GMAIL_SEND,
  INTERNAL_GMAIL_REPLY,
  INTERNAL_GMAIL_ATTACHMENT_GET,
] as const;

const MAX_QUERY_LENGTH = 512;
const MAX_MESSAGE_ID_LENGTH = 512;
const MAX_SUBJECT_LENGTH = 250;
const MAX_SNIPPET_LENGTH = 512;
const MAX_ADDRESS_LENGTH = 320;
const MAX_BODY_LENGTH = 20_000;
/** A trusted routed reply carries the report in the body, so its limits are
 * separate from agent-composed mail. Both are enforced as UTF-8 bytes at the
 * boundary; MIME framing and attachments have their own caps. */
const MAX_REPLY_BODY_BYTES = 256_000;
const MAX_REPLY_HTML_BYTES = 1_000_000;
const MAX_LIST_RESULTS = 50;
/** Extracted mail text is bounded: enough for a deck-evaluation thread,
 * never the whole mailbox. */
const MAX_EXTRACTED_BODY_LENGTH = 16_000;
const MAX_ATTACHMENTS = 50;
/** One combined read may extract at most this many attachments; a second
 * call covers the rest. Keeps a single response bounded. */
const MAX_INLINE_ATTACHMENTS = 5;
const MAX_FILENAME_LENGTH = 255;
const MAX_MIME_LENGTH = 255;
/** Outbound email attachments (a bot's finished report, a document it made).
 * Per-file and total caps are separate so one message cannot exhaust the
 * request; the base64 cap mirrors the 20 MB decoded cap with expansion room. */
const MAX_OUTBOUND_ATTACHMENTS = 10;
const MAX_OUTBOUND_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const MAX_OUTBOUND_TOTAL_BYTES = 25 * 1024 * 1024;
/** Reply body and HTML ride the same JSON request as base64 attachments. This
 * reserve is charged separately from the attachment cap so a max-size payload
 * is not rejected by HTTP framing; MIME boundaries/headers are negligible and
 * bounded by the raw-message size. */
const REPLY_JSON_OVERHEAD_BYTES = MAX_REPLY_BODY_BYTES + MAX_REPLY_HTML_BYTES + 1024 * 1024;
const MAX_OUTBOUND_ATTACHMENT_BASE64_LENGTH = Math.ceil(MAX_OUTBOUND_ATTACHMENT_BYTES / 3) * 4;

/** Files an outbound message may never carry. Gmail rejects some itself and
 * silently rewrites others; refusing here makes the refusal legible. */
const BLOCKED_ATTACHMENT_EXTENSIONS: ReadonlySet<string> = new Set([
  "exe", "bat", "cmd", "com", "scr", "msi", "ps1", "ps2", "psm1", "sh", "bash", "zsh", "dll", "jar", "app", "dmg", "pkg",
  "vbs", "vb", "wsf", "lnk", "iso", "apk", "deb", "rpm", "reg", "hta", "cpl", "msc", "chm",
  "js", "jse", "vbe", "wsh", "wsc", "sct", "pif",
]);
const BLOCKED_ATTACHMENT_MIME = /^(?:application\/(?:x-msdownload|x-executable|x-sh|x-msdos-program|vnd\.microsoft\.portable-executable|x-apple-diskimage|java-archive|javascript|x-javascript|x-vbscript)|text\/(?:javascript|x-vbscript))$/i;

function attachmentExtension(filename: string): string {
  const normalized = filename.trim().replace(/[. ]+$/, "").toLowerCase();
  if (!normalized.includes(".")) return "";
  return normalized.split(".").pop()?.trim() ?? "";
}

function assertSendableAttachment(filename: string, mimeType: string): void {
  const extension = attachmentExtension(filename);
  if (BLOCKED_ATTACHMENT_EXTENSIONS.has(extension) || BLOCKED_ATTACHMENT_MIME.test(mimeType.trim())) {
    throw new AttachmentRequestError(400, "executable attachments are not allowed");
  }
  const mime = mimeType.trim().toLowerCase();
  if (!extension && (mime === "" || mime === "application/octet-stream")) {
    throw new AttachmentRequestError(400, "attachment type cannot be verified: rename the file with an extension or convert it to a supported type");
  }
}

/** Which connected mailbox a request means: the actor's own account, or
 * Relay's shared mailbox (read/search, plus server-sent notifications). */
const MAILBOX_INPUT = z.enum(["own", "relay"]).optional();

const messagesListSchema = z.object({
  query: z.string().min(1).max(MAX_QUERY_LENGTH),
  maxResults: z.number().int().min(1).max(MAX_LIST_RESULTS).optional(),
  mailbox: MAILBOX_INPUT,
}).strict();

const messagesGetSchema = z.object({
  messageId: z.string().min(1).max(MAX_MESSAGE_ID_LENGTH),
  mailbox: MAILBOX_INPUT,
  /** Read these attachments inline in the same call. Omitted: metadata only. */
  attachmentIds: z.array(z.string().min(1).max(MAX_MESSAGE_ID_LENGTH)).max(MAX_INLINE_ATTACHMENTS).optional(),
}).strict();

const attachmentGetSchema = z.object({
  messageId: z.string().min(1).max(MAX_MESSAGE_ID_LENGTH),
  attachmentId: z.string().min(1).max(MAX_MESSAGE_ID_LENGTH),
  mailbox: MAILBOX_INPUT,
}).strict();

const approvalReceiptSchema = z.object({
  botId: z.string().uuid(),
  threadId: z.string().uuid(),
  draftHash: z.string().regex(/^[0-9a-f]{64}$/i),
  nonce: z.string().uuid(),
  expiry: z.number().int().positive(),
  signature: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
}).strict();

const sendSchema = z.object({
  to: z.array(z.string().email().max(MAX_ADDRESS_LENGTH)).min(1).max(20),
  cc: z.array(z.string().email().max(MAX_ADDRESS_LENGTH)).max(20).optional(),
  bcc: z.array(z.string().email().max(MAX_ADDRESS_LENGTH)).max(20).optional(),
  subject: z.string().max(MAX_SUBJECT_LENGTH),
  body: z.string().max(MAX_BODY_LENGTH),
  attachments: z.array(z.union([
    z.object({
      filename: z.string().min(1).max(MAX_FILENAME_LENGTH),
      mimeType: z.string().min(1).max(MAX_MIME_LENGTH),
      data: z.string().min(1).max(MAX_OUTBOUND_ATTACHMENT_BASE64_LENGTH),
    }).strict(),
    z.object({
      messageId: z.string().min(1).max(MAX_MESSAGE_ID_LENGTH),
      attachmentId: z.string().min(1).max(MAX_MESSAGE_ID_LENGTH),
    }).strict(),
  ])).max(MAX_OUTBOUND_ATTACHMENTS).optional(),
  mailbox: MAILBOX_INPUT,
  /** Bound single-use approval for mail-routed sends ('approve for me').
   * Ignored on ordinary turns; required on mailRouted turns. */
  approvalReceipt: approvalReceiptSchema.optional(),
}).strict();

const replyAttachmentSchema = z.object({
  filename: z.string().min(1).max(MAX_FILENAME_LENGTH),
  mimeType: z.string().min(1).max(MAX_MIME_LENGTH),
  data: z.string().min(1).max(MAX_OUTBOUND_ATTACHMENT_BASE64_LENGTH),
}).strict();

/** The harness-owned reply path: one recipient, relay mailbox only, optional
 * threading metadata. It never accepts cc/bcc or a caller-chosen mailbox. */
const replySchema = z.object({
  to: z.array(z.string().email().max(MAX_ADDRESS_LENGTH)).length(1),
  subject: z.string().max(MAX_SUBJECT_LENGTH),
  // Coarse code-unit guards only. The authoritative limits are the UTF-8 byte
  // checks below, which can return a useful 413 instead of a generic 400.
  body: z.string().max(MAX_REPLY_BODY_BYTES * 4),
  /** Rendered HTML alternative. Questions omit it; routed replies send both. */
  html: z.string().max(MAX_REPLY_HTML_BYTES * 4).optional(),
  gmailThreadId: z.string().min(1).max(MAX_MESSAGE_ID_LENGTH),
  sourceMessageId: z.string().min(1).max(MAX_MESSAGE_ID_LENGTH).optional(),
  messageId: z.string().min(1).max(MAX_MESSAGE_ID_LENGTH).regex(/^<[^<>\s]+@[^<>\s]+>$/).optional(),
  attachments: z.array(replyAttachmentSchema).max(MAX_OUTBOUND_ATTACHMENTS).optional(),
}).strict();

export interface InternalGmailOptions {
  googleApi: GoogleApiGateway;
  listAccounts: (userId: string) => Promise<GoogleConnectionMetadata[]>;
  capability: string;
  actorSecret: string | undefined;
  /** Second capability, held only by the Harness and BFF, for the trusted
   * reply path. Missing means every /reply call fails closed. */
  mirrorCapability?: string;
  /** Relay's shared mailbox: address plus the Supabase user id owning its
   * connection. Required only for `mailbox: "relay"`, which fails closed
   * when either is missing. */
  mailboxAddress?: string;
  mailboxUserId?: string;
  now?: () => number;
}

/** The shared mailbox was asked for but is not configured or not connected.
 * Distinct from the actor's own-account errors so the reply stays honest. */
class RelayMailboxUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RelayMailboxUnavailableError";
  }
}

export function isInternalGmailPath(pathname: string): boolean {
  return (INTERNAL_GMAIL_PATHS as readonly string[]).includes(pathname);
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader("cache-control", "no-store");
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.end(JSON.stringify(body));
}

/** The HTTP status a Google API client error carries. Kept to the status only:
 * the provider's message can name tokens or internals and never crosses this
 * boundary. A 404 means the id is not in the requested mailbox, which is worth
 * saying so the caller can retry against the right one. */
function googleErrorStatus(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const candidate = error as { code?: unknown; response?: { status?: unknown } };
  const status = typeof candidate.response?.status === "number" ? candidate.response.status : candidate.code;
  return typeof status === "number" ? status : undefined;
}

/** Classify a Google failure without echoing provider text, addresses, or
 * tokens. The agent needs to know whether to fix its arguments, reconnect the
 * account, or retry a transient failure; a generic 502 hides all three. */
export function gmailFailure(error: unknown): { status: number; error: string } {
  const status = googleErrorStatus(error);
  if (status === 401 || status === 403) {
    return { status, error: "Gmail authorization failed; reconnect Gmail in Relay." };
  }
  if (status === 429) {
    return { status, error: "Gmail rate limited the request; retry shortly." };
  }
  if (status !== undefined && status >= 500) {
    return { status: 502, error: "Gmail is temporarily unavailable; retry shortly." };
  }
  if (status !== undefined && status >= 400 && status < 500) {
    return { status, error: `Gmail rejected the request (HTTP ${status}).` };
  }
  return { status: 502, error: "Gmail request failed." };
}

/** Header values must never carry a line break: a CRLF inside a filename or
 * subject could inject a header or a new part. */
function headerValue(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

function mimeParamValue(value: string): string {
  return headerValue(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function safeMimeType(value: string): string {
  const clean = headerValue(value);
  if (!/^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*$/.test(clean)) {
    throw new AttachmentRequestError(400, "invalid email attachment type");
  }
  return clean;
}

/** Wrap base64 at 76 characters, the MIME convention Gmail expects. */
function wrapBase64(value: string): string {
  return value.replace(/.{1,76}/g, "$&\r\n").trimEnd();
}

/** Build the RFC822 message Gmail sends. Text-only messages keep the simple
 * shape they always had; attachments switch it to multipart/mixed with the
 * text body first and one base64 part per file. */
function buildRawEmail(input: {
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  body: string;
  /** Optional HTML alternative for the same body. Agent-composed mail omits
   * it; the trusted routed reply always renders it. */
  html?: string;
  attachments: Array<{ filename: string; mimeType: string; data: string }>;
  /** RFC headers for a threaded reply. Gmail's threadId places the message in
   * the conversation; these make it render as a reply there. */
  messageId?: string;
  inReplyTo?: string;
  references?: string;
}): string {
  const headers = [
    `To: ${input.to.join(", ")}`,
    ...(input.cc.length ? [`Cc: ${input.cc.join(", ")}`] : []),
    ...(input.bcc.length ? [`Bcc: ${input.bcc.join(", ")}`] : []),
    `Subject: ${headerValue(input.subject)}`,
    ...(input.messageId ? [`Message-ID: ${headerValue(input.messageId)}`] : []),
    ...(input.inReplyTo ? [`In-Reply-To: ${headerValue(input.inReplyTo)}`] : []),
    ...(input.references ? [`References: ${headerValue(input.references)}`] : []),
    "MIME-Version: 1.0",
  ];
  const alternative = input.html
    ? (boundary: string): string[] => [
        `--${boundary}`,
        'Content-Type: text/plain; charset="UTF-8"',
        "",
        input.body,
        `--${boundary}`,
        'Content-Type: text/html; charset="UTF-8"',
        "",
        input.html!,
        `--${boundary}--`,
        "",
      ]
    : undefined;
  if (input.attachments.length === 0) {
    if (!alternative) {
      return [...headers, 'Content-Type: text/plain; charset="UTF-8"', "", input.body].join("\r\n");
    }
    const boundary = `relay_alt_${randomUUID()}`;
    return [
      ...headers,
      `Content-Type: multipart/alternative; boundary="${boundary}"`,
      "",
      ...alternative(boundary),
    ].join("\r\n");
  }
  let total = 0;
  const parts: string[] = [];
  const boundary = `relay_${randomUUID()}`;
  for (const attachment of input.attachments) {
    // Accept standard base64 only; validate before it becomes a part.
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(attachment.data.replace(/\s+/g, ""))) {
      throw new AttachmentRequestError(400, "invalid email attachment encoding");
    }
    const bytes = Buffer.from(attachment.data, "base64");
    if (bytes.length === 0 || bytes.length > MAX_OUTBOUND_ATTACHMENT_BYTES) {
      throw new AttachmentRequestError(bytes.length === 0 ? 400 : 413, "email attachment is too large");
    }
    total += bytes.length;
    if (total > MAX_OUTBOUND_TOTAL_BYTES) {
      throw new AttachmentRequestError(413, "the email attachments are too large");
    }
    const name = mimeParamValue(attachment.filename);
    const mimeType = safeMimeType(attachment.mimeType);
    assertSendableAttachment(attachment.filename, mimeType);
    parts.push(
      `--${boundary}`,
      `Content-Type: ${mimeType}; name="${name}"`,
      `Content-Disposition: attachment; filename="${name}"`,
      "Content-Transfer-Encoding: base64",
      "",
      wrapBase64(attachment.data),
    );
  }
  parts.push(`--${boundary}--`, "");
  const bodyPart = alternative
    ? (() => {
        const altBoundary = `relay_alt_${randomUUID()}`;
        return [
          `--${boundary}`,
          `Content-Type: multipart/alternative; boundary="${altBoundary}"`,
          "",
          ...alternative(altBoundary),
        ];
      })()
    : [
        `--${boundary}`,
        'Content-Type: text/plain; charset="UTF-8"',
        "",
        input.body,
      ];
  return [
    ...headers,
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    "",
    ...bodyPart,
    ...parts,
  ].join("\r\n");
}

/**
 * Gmail is reachable only for a verified actor, and only for the single Google
 * account that actor connected. No caller-supplied account, user, or scope is
 * honored, and no token or provider error ever crosses this boundary.
 *
 * The boundary is the shared capability plus the signed actor assertion, not
 * the peer's address: in the compose deployment the Tool Layer is a separate
 * container and is never a loopback peer.
 */
export interface GmailPayloadPart {
  mimeType?: string | null;
  filename?: string | null;
  body?: { data?: string | null; attachmentId?: string | null; size?: number | null } | null;
  parts?: GmailPayloadPart[] | null;
}

function bounded(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

function decodeBodyData(data: string | null | undefined): string | undefined {
  if (typeof data !== "string" || !data) return undefined;
  try {
    return Buffer.from(data, "base64url").toString("utf8");
  } catch {
    return undefined;
  }
}

/** Gmail's payload is a recursive part tree. The first non-attachment
 * text/plain part wins; text/html is a fallback when no plain part exists. */
function extractedBody(payload: GmailPayloadPart | undefined): { text?: string; html?: string } {
  let text: string | undefined;
  let html: string | undefined;
  const walk = (part: GmailPayloadPart | null | undefined): void => {
    if (!part) return;
    const isAttachment = typeof part.body?.attachmentId === "string" && part.body.attachmentId.length > 0;
    const mime = (part.mimeType ?? "").toLowerCase();
    if (!isAttachment && mime === "text/plain" && text === undefined) text = decodeBodyData(part.body?.data);
    else if (!isAttachment && mime === "text/html" && html === undefined) html = decodeBodyData(part.body?.data);
    for (const child of part.parts ?? []) walk(child);
  };
  walk(payload);
  return { text, html };
}

function htmlToText(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|h[1-6])>/gi, "\n")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, "\"")
    .replace(/&#0?39;/g, "'")
    .replace(/[ \t]*\n[ \t]*/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Attachment metadata only (never bytes): filename, type, size. Fetching an
 * attachment is a separate, size-capped, allowlisted route. */
function attachmentMetadata(payload: GmailPayloadPart | undefined): Array<{ id: string; filename: string; mimeType: string; size?: number }> {
  const out: Array<{ id: string; filename: string; mimeType: string; size?: number }> = [];
  const walk = (part: GmailPayloadPart | null | undefined): void => {
    if (!part || out.length >= MAX_ATTACHMENTS) return;
    const attachmentId = part.body?.attachmentId;
    if (typeof attachmentId === "string" && attachmentId) {
      out.push({
        id: attachmentId,
        filename: bounded(typeof part.filename === "string" ? part.filename : "", MAX_FILENAME_LENGTH),
        mimeType: bounded(typeof part.mimeType === "string" && part.mimeType ? part.mimeType : "application/octet-stream", MAX_MIME_LENGTH),
        ...(typeof part.body?.size === "number" && Number.isFinite(part.body.size)
          ? { size: Math.max(0, Math.trunc(part.body.size)) }
          : {}),
      });
    }
    for (const child of part.parts ?? []) walk(child);
  };
  walk(payload);
  return out;
}

/** Attachment bytes cap: parity with chat uploads. The agent checks the
 * metadata size first; anything larger is refused rather than truncated. */
const ATTACHMENT_MAX_BYTES = 25 * 1024 * 1024;

/** Binary signatures we can verify. Documents that share a container (OOXML
 * is a ZIP, legacy Office is an OLE compound file) share a class; the
 * declared MIME or the filename extension then picks the exact format. */
type MagicClass = "pdf" | "zip" | "ole" | "png" | "jpeg" | "gif" | "webp" | "text";

interface DocumentFormat {
  kind: string;
  mime: readonly string[];
  extensions: readonly string[];
  magic: MagicClass;
}

/** Formats Relay can hand to the model. Broad on purpose: a request may bring
 * any document, not only a deck, and the same reader serves all of them. */
const DOCUMENT_FORMATS: readonly DocumentFormat[] = [
  { kind: "pdf", mime: ["application/pdf"], extensions: ["pdf"], magic: "pdf" },
  { kind: "docx", mime: ["application/vnd.openxmlformats-officedocument.wordprocessingml.document"], extensions: ["docx"], magic: "zip" },
  { kind: "xlsx", mime: ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"], extensions: ["xlsx"], magic: "zip" },
  { kind: "pptx", mime: ["application/vnd.openxmlformats-officedocument.presentationml.presentation"], extensions: ["pptx"], magic: "zip" },
  { kind: "odt", mime: ["application/vnd.oasis.opendocument.text"], extensions: ["odt"], magic: "zip" },
  { kind: "ods", mime: ["application/vnd.oasis.opendocument.spreadsheet"], extensions: ["ods"], magic: "zip" },
  { kind: "odp", mime: ["application/vnd.oasis.opendocument.presentation"], extensions: ["odp"], magic: "zip" },
  { kind: "doc", mime: ["application/msword"], extensions: ["doc", "dot"], magic: "ole" },
  { kind: "xls", mime: ["application/vnd.ms-excel"], extensions: ["xls", "xlt"], magic: "ole" },
  { kind: "ppt", mime: ["application/vnd.ms-powerpoint"], extensions: ["ppt", "pps"], magic: "ole" },
  { kind: "rtf", mime: ["application/rtf", "text/rtf"], extensions: ["rtf"], magic: "text" },
  { kind: "png", mime: ["image/png"], extensions: ["png"], magic: "png" },
  { kind: "jpeg", mime: ["image/jpeg"], extensions: ["jpg", "jpeg"], magic: "jpeg" },
  { kind: "gif", mime: ["image/gif"], extensions: ["gif"], magic: "gif" },
  { kind: "webp", mime: ["image/webp"], extensions: ["webp"], magic: "webp" },
  { kind: "csv", mime: ["text/csv"], extensions: ["csv"], magic: "text" },
  { kind: "tsv", mime: ["text/tab-separated-values"], extensions: ["tsv"], magic: "text" },
  { kind: "json", mime: ["application/json"], extensions: ["json"], magic: "text" },
  { kind: "markdown", mime: ["text/markdown"], extensions: ["md", "markdown"], magic: "text" },
  { kind: "text", mime: ["text/plain"], extensions: ["txt", "log", "text"], magic: "text" },
];

class AttachmentRequestError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "AttachmentRequestError";
    this.status = status;
  }
}

function startsWithBytes(bytes: Buffer, prefix: number[]): boolean {
  return prefix.every((byte, index) => bytes[index] === byte);
}

/** A byte that carries no signature is text only when it decodes cleanly and
 * holds no binary control characters; otherwise it is an unsupported blob. */
function isTextual(bytes: Buffer): boolean {
  const text = bytes.toString("utf8");
  if (text.includes("\uFFFD")) return false;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    // Tab, newline, and carriage return are fine; other C0 controls are binary.
    if (code < 0x20 && code !== 0x09 && code !== 0x0A && code !== 0x0D) return false;
  }
  return true;
}

function bytesMagicClass(bytes: Buffer): MagicClass | undefined {
  if (startsWithBytes(bytes, [0x25, 0x50, 0x44, 0x46])) return "pdf";
  if (startsWithBytes(bytes, [0x50, 0x4b, 0x03, 0x04])) return "zip";
  if (startsWithBytes(bytes, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) return "ole";
  if (startsWithBytes(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "png";
  if (startsWithBytes(bytes, [0xff, 0xd8, 0xff])) return "jpeg";
  if (startsWithBytes(bytes, [0x47, 0x49, 0x46, 0x38])) return "gif";
  if (startsWithBytes(bytes, [0x52, 0x49, 0x46, 0x46]) && bytes.subarray(8, 12).toString("ascii") === "WEBP") return "webp";
  return bytes.includes(0) ? undefined : (isTextual(bytes) ? "text" : undefined);
}

/** Kinds handed back as image bytes for native vision, not extracted as text. */
const IMAGE_KINDS = new Set(["png", "jpeg", "gif", "webp"]);
const CANONICAL_IMAGE_MIME: Record<string, string> = {
  png: "image/png",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};

/** Identify an attachment from its bytes, corroborated by the declared MIME or
 * the filename extension. The magic class must match the format, so a
 * mislabeled or spoofed file is rejected rather than parsed as the wrong
 * type. Gmail commonly reports documents as application/octet-stream, which
 * the extension covers. */
function classifyAttachment(mimeType: string, filename: string, bytes: Buffer): string | undefined {
  const magic = bytesMagicClass(bytes);
  if (!magic) return undefined;
  const mime = mimeType.trim().toLowerCase();
  const extension = attachmentExtension(filename);
  const candidates = DOCUMENT_FORMATS.filter((format) => format.magic === magic);
  const byMime = candidates.find((format) => format.mime.includes(mime));
  if (byMime) return byMime.kind;
  return candidates.find((format) => format.extensions.includes(extension))?.kind;
}

/** Every part of this message carrying an attachment id, in document order.
 * Gmail rotates attachment ids between `messages.get` calls, so an id the
 * model read from an earlier listing may no longer match; the fresh listing
 * is still authoritative for which files this message holds. */
function listAttachmentParts(payload: GmailPayloadPart | undefined): GmailPayloadPart[] {
  const out: GmailPayloadPart[] = [];
  const walk = (part: GmailPayloadPart | null | undefined): void => {
    if (!part) return;
    if (typeof part.body?.attachmentId === "string" && part.body.attachmentId) out.push(part);
    for (const child of part.parts ?? []) walk(child);
  };
  walk(payload);
  return out;
}

interface CachedGmailMessage {
  payload: GmailPayloadPart | undefined;
  at: number;
}

/** Short-lived cache of full message payloads, keyed by the mailbox that
 * owns them. `gmail_read` warms it; the standalone attachment fetch reads
 * from it instead of issuing a second `messages.get` for the same message.
 * (The combined read does not use it — it extracts from the payload it just
 * fetched.) A short TTL bounds staleness against Gmail's id rotation, and a
 * small entry cap bounds memory; a resolve miss evicts the entry so the next
 * read is fresh. Spoof rejection is unaffected: classification still runs on
 * bytes from a fresh `attachments.get`. */
export const MESSAGE_CACHE_TTL_MS = 60_000;
export const MESSAGE_CACHE_MAX_ENTRIES = 20;
const gmailMessageCache = new Map<string, CachedGmailMessage>();

function messageCacheKey(ownerUserId: string, mailbox: string, messageId: string): string {
  return `${ownerUserId}\n${mailbox}\n${messageId}`;
}

export function getCachedGmailMessage(
  ownerUserId: string,
  mailbox: string,
  messageId: string,
  now: number = Date.now(),
): GmailPayloadPart | undefined {
  const key = messageCacheKey(ownerUserId, mailbox, messageId);
  const entry = gmailMessageCache.get(key);
  if (!entry) return undefined;
  if (now - entry.at > MESSAGE_CACHE_TTL_MS) {
    gmailMessageCache.delete(key);
    return undefined;
  }
  // LRU refresh: a hit moves the entry to the back.
  gmailMessageCache.delete(key);
  gmailMessageCache.set(key, entry);
  return entry.payload;
}

export function setCachedGmailMessage(
  ownerUserId: string,
  mailbox: string,
  messageId: string,
  payload: GmailPayloadPart | undefined,
  now: number = Date.now(),
): void {
  const key = messageCacheKey(ownerUserId, mailbox, messageId);
  gmailMessageCache.delete(key);
  gmailMessageCache.set(key, { payload, at: now });
  for (const oldest of gmailMessageCache.keys()) {
    if (gmailMessageCache.size <= MESSAGE_CACHE_MAX_ENTRIES) break;
    gmailMessageCache.delete(oldest);
  }
}

export function evictCachedGmailMessage(ownerUserId: string, mailbox: string, messageId: string): void {
  gmailMessageCache.delete(messageCacheKey(ownerUserId, mailbox, messageId));
}

/** Test-only: drop the whole message cache. Fixtures reuse message ids
 * across tests, so each fixture starts uncached like a fresh process. */
export function __resetGmailMessageCacheForTests(): void {
  gmailMessageCache.clear();
}

/** The slice of the Gmail client the two attachment readers share. */
interface AttachmentReader {
  users: {
    messages: {
      attachments: {
        get(input: { userId: string; messageId: string; id: string }): Promise<{ data?: { data?: string | null } | null }>;
      };
    };
  };
}

interface RawAttachmentBytes {
  filename: string;
  mimeType: string;
  size: number;
  data: string;
}

/** Fetch one part's bytes. The caller resolved the part from this exact
 * message, so the id can never name a part of another message. */
async function readAttachmentBytes(
  client: AttachmentReader,
  part: GmailPayloadPart,
  input: { messageId: string; attachmentId: string },
  maxBytes: number,
): Promise<RawAttachmentBytes> {
  const filename = bounded(typeof part.filename === "string" ? part.filename : "", MAX_FILENAME_LENGTH);
  const mimeType = bounded(
    typeof part.mimeType === "string" && part.mimeType ? part.mimeType : "application/octet-stream",
    MAX_MIME_LENGTH,
  );
  // Check the declared size first so an oversized part is refused without
  // asking Google for its bytes.
  const declaredSize = part.body?.size;
  if (typeof declaredSize === "number" && declaredSize > maxBytes) {
    throw new AttachmentRequestError(413, "attachment is too large");
  }
  const fetched = await client.users.messages.attachments.get({
    userId: "me",
    messageId: input.messageId,
    id: input.attachmentId,
  });
  const encoded = fetched.data?.data;
  if (typeof encoded !== "string" || !encoded) {
    throw new AttachmentRequestError(502, "Gmail request failed");
  }
  const bytes = Buffer.from(encoded, "base64url");
  if (bytes.length === 0) throw new AttachmentRequestError(400, "attachment is empty");
  if (bytes.length > maxBytes) throw new AttachmentRequestError(413, "attachment is too large");
  return { filename, mimeType, size: bytes.length, data: bytes.toString("base64") };
}

/** Resolve forwarded attachment ids against the mailbox the send is from.
 * Each message is fetched once per send, however many of its parts are
 * forwarded, and every id is checked against that same payload. */
async function resolveInboundSendAttachments(
  options: InternalGmailOptions,
  account: GoogleConnectionMetadata,
  ownerUserId: string,
  refs: ReadonlyArray<{ messageId: string; attachmentId: string }>,
): Promise<Array<{ filename: string; mimeType: string; data: string }>> {
  return options.googleApi.withClient(
    ownerUserId,
    "gmail",
    account.id,
    [GOOGLE_API_SCOPE_CATALOG.gmail.read],
    async (client) => {
      const payloads = new Map<string, GmailPayloadPart | undefined>();
      const out: Array<{ filename: string; mimeType: string; data: string }> = [];
      let totalBytes = 0;
      for (const ref of refs) {
        if (!payloads.has(ref.messageId)) {
          const full = await client.users.messages.get({ userId: "me", id: ref.messageId, format: "full" });
          payloads.set(ref.messageId, full.data.payload as GmailPayloadPart | undefined);
        }
        const part = attachmentPartInPayload(payloads.get(ref.messageId), ref.attachmentId);
        if (!part) {
          throw new AttachmentRequestError(400, "an attachment you named is not part of that message");
        }
        // Refuse a blocked type before asking Google for its bytes.
        assertSendableAttachment(
          typeof part.filename === "string" ? part.filename : "",
          typeof part.mimeType === "string" ? part.mimeType : "",
        );
        const declaredSize = part.body?.size;
        if (typeof declaredSize === "number" && Number.isFinite(declaredSize) && declaredSize > 0) {
          if (totalBytes + declaredSize > MAX_OUTBOUND_TOTAL_BYTES) {
            throw new AttachmentRequestError(413, "the email attachments are too large");
          }
        }
        const bytes = await readAttachmentBytes(client, part, ref, MAX_OUTBOUND_ATTACHMENT_BYTES);
        totalBytes += bytes.size;
        if (totalBytes > MAX_OUTBOUND_TOTAL_BYTES) {
          throw new AttachmentRequestError(413, "the email attachments are too large");
        }
        out.push({ filename: bytes.filename || "attachment", mimeType: bytes.mimeType, data: bytes.data });
      }
      return out;
    },
  );
}

interface ResolvedMailbox {
  account: GoogleConnectionMetadata;
  /** The user id whose stored credential opens this mailbox: the actor for
   * "own", the configured owner for "relay". */
  ownerUserId: string;
}

function requestedMailbox(raw: unknown): "own" | "relay" {
  return raw !== null && typeof raw === "object" && (raw as { mailbox?: unknown }).mailbox === "relay" ? "relay" : "own";
}

async function resolveAccount(
  options: InternalGmailOptions,
  actor: RelayActor,
  mailbox: "own" | "relay",
): Promise<ResolvedMailbox | undefined> {
  if (mailbox === "relay") {
    const address = options.mailboxAddress?.trim().toLowerCase();
    const ownerUserId = options.mailboxUserId?.trim();
    if (!address || !ownerUserId) throw new RelayMailboxUnavailableError("Relay's shared mailbox is not configured");
    const accounts = (await options.listAccounts(ownerUserId)).filter((account) => account.service === "gmail");
    const account = accounts.find((candidate) => candidate.email.trim().toLowerCase() === address);
    if (!account) throw new RelayMailboxUnavailableError("Relay's shared mailbox is not connected");
    return { account, ownerUserId };
  }
  const gmailAccounts = (await options.listAccounts(actor.userId)).filter((account) => account.service === "gmail");
  if (gmailAccounts.length === 0) return undefined;
  // Ambiguity must fail loudly rather than silently choosing a mailbox.
  if (gmailAccounts.length > 1) throw new Error("multiple connected Gmail accounts");
  return { account: gmailAccounts[0]!, ownerUserId: actor.userId };
}

/** The one authoritative resolver: the requested id must name an attachment
 * part of THIS payload. It never consults the cache, never falls back to a
 * different part, and never reads another message — ownership comes only
 * from the payload the caller just fetched. */
function attachmentPartInPayload(
  payload: GmailPayloadPart | undefined,
  attachmentId: string,
): GmailPayloadPart | undefined {
  return listAttachmentParts(payload).find((part) => part.body?.attachmentId === attachmentId);
}

/** Standalone-route resolution. Gmail rotates attachment ids between reads,
 * so an id listed earlier may be stale by fetch time; a message holding
 * exactly one attachment is unambiguous and may stand in for it. More than
 * one candidate fails closed: the caller re-reads the message. */
function resolveMaybeStalePart(
  payload: GmailPayloadPart | undefined,
  attachmentId: string,
): { part: GmailPayloadPart; stale: boolean } | undefined {
  const candidates = listAttachmentParts(payload);
  const exact = candidates.find((part) => part.body?.attachmentId === attachmentId);
  if (exact) return { part: exact, stale: false };
  return candidates.length === 1 ? { part: candidates[0]!, stale: true } : undefined;
}

export interface FetchedGmailAttachment {
  id: string;
  filename: string;
  mimeType: string;
  kind: string;
  size: number;
  /** Decoded bytes, kept as a Buffer in-process: callers encode only at the
   * wire boundary that needs their own format. */
  bytes: Buffer;
}

/** Download one attachment part's bytes and identify its format. Throws
 * AttachmentRequestError for an empty, oversized, or unsupported file, so
 * both routes enforce exactly the same checks. */
async function downloadAttachmentPart(
  client: GoogleApiClientFor<"gmail">,
  messageId: string,
  part: GmailPayloadPart,
  requestedId: string,
): Promise<FetchedGmailAttachment> {
  const declaredSize = part.body?.size;
  if (typeof declaredSize === "number" && declaredSize > ATTACHMENT_MAX_BYTES) {
    throw new AttachmentRequestError(413, "attachment is too large to open");
  }
  const fetched = await client.users.messages.attachments.get({
    userId: "me",
    messageId,
    id: part.body?.attachmentId ?? requestedId,
  });
  const encoded = fetched.data?.data;
  if (typeof encoded !== "string" || !encoded) {
    throw new AttachmentRequestError(502, "Gmail request failed");
  }
  let bytes: Buffer;
  try {
    bytes = Buffer.from(encoded, "base64url");
  } catch {
    throw new AttachmentRequestError(502, "Gmail request failed");
  }
  if (bytes.length === 0 || bytes.length > ATTACHMENT_MAX_BYTES) {
    throw new AttachmentRequestError(
      bytes.length === 0 ? 400 : 413,
      bytes.length === 0 ? "attachment is empty" : "attachment is too large to open",
    );
  }
  const filename = bounded(typeof part.filename === "string" ? part.filename : "", MAX_FILENAME_LENGTH);
  const mimeType = bounded(
    typeof part.mimeType === "string" && part.mimeType ? part.mimeType : "application/octet-stream",
    MAX_MIME_LENGTH,
  );
  const kind = classifyAttachment(mimeType, filename, bytes);
  if (!kind) throw new AttachmentRequestError(400, "unsupported attachment type");
  return { id: part.body?.attachmentId ?? requestedId, filename, mimeType, kind, size: bytes.length, bytes };
}

/** Fetch one attachment's bytes for a verified actor, from the actor's own or
 * the shared mailbox. Shared by the attachment route and the Notion
 * deck-attach route, so both honor the same message-scoped check, size cap,
 * and content-type validation. Throws AttachmentRequestError on refusal. */
export async function fetchGmailAttachment(
  options: InternalGmailOptions,
  actor: RelayActor,
  input: { messageId: string; attachmentId: string; mailbox?: "own" | "relay" },
): Promise<{ email: string; attachment: FetchedGmailAttachment }> {
  const mailbox = input.mailbox === "relay" ? "relay" : "own";
  const resolved = await resolveAccount(options, actor, mailbox);
  if (!resolved) throw new AttachmentRequestError(404, "Gmail is not connected for this user");
  const { account, ownerUserId } = resolved;
  const attachment = await options.googleApi.withClient(
    ownerUserId,
    "gmail",
    account.id,
    [GOOGLE_API_SCOPE_CATALOG.gmail.read],
    async (client) => {
      const loadFull = async (): Promise<GmailPayloadPart | undefined> => {
        const full = await client.users.messages.get({
          userId: "me",
          id: input.messageId,
          format: "full",
        });
        const payload = full.data.payload as GmailPayloadPart | undefined;
        setCachedGmailMessage(ownerUserId, mailbox, input.messageId, payload);
        return payload;
      };
      // The attachment id is honored only when it names a part of this
      // message: an id from another message can never be smuggled in.
      // Gmail rotates attachment ids between reads, so a listed id may be
      // stale by fetch time; when this message holds exactly one attachment
      // it is unambiguous and is used. Anything else fails closed so the
      // caller re-reads the message for a fresh listing. The substitution is
      // a normal outcome of Gmail's API, not something the model must reason
      // about, so it is logged here rather than returned.
      let resolvedPart = resolveMaybeStalePart(
        getCachedGmailMessage(ownerUserId, mailbox, input.messageId) ?? await loadFull(),
        input.attachmentId,
      );
      if (!resolvedPart) {
        // Possibly a stale listing (ids rotate): drop the cached entry,
        // fetch once fresh, and retry before failing closed.
        evictCachedGmailMessage(ownerUserId, mailbox, input.messageId);
        resolvedPart = resolveMaybeStalePart(await loadFull(), input.attachmentId);
        if (!resolvedPart) throw new AttachmentRequestError(404, "attachment not found");
      }
      if (resolvedPart.stale) {
        console.warn(`[gmail] attachment id was stale for message ${input.messageId}; used the message's only attachment`);
      }
      return downloadAttachmentPart(client, input.messageId, resolvedPart.part, input.attachmentId);
    },
  );
  return { email: account.email, attachment };
}

/** Run `fn` over every item with at most `limit` in flight, preserving order.
 * A Gmail search enrich is one metadata read per hit; 50 sequential round
 * trips would stall the turn, and 50 parallel ones would spike the quota. */
async function mapBounded<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await fn(items[index]!);
    }
  });
  await Promise.all(workers);
  return results;
}

export async function handleInternalGmail(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  options: InternalGmailOptions,
): Promise<void> {
  const verified = await verifyInternalRequest(req, res, pathname, {
    capability: options.capability,
    actorSecret: options.actorSecret,
    now: options.now,
    // A send or reply may carry base64 attachments; every other route stays
    // at the small default so a body cannot grow unbounded. Allow for base64
    // expansion plus JSON overhead on top of the decoded total cap. The reply
    // route adds its body/HTML reserve on top of the attachment cap.
    ...(pathname === INTERNAL_GMAIL_SEND || pathname === INTERNAL_GMAIL_REPLY
      ? {
          maxBodyBytes: Math.ceil(MAX_OUTBOUND_TOTAL_BYTES * 4 / 3) +
            (pathname === INTERNAL_GMAIL_REPLY ? REPLY_JSON_OVERHEAD_BYTES : 1024 * 1024),
        }
      : {}),
  }, pathname);
  if (!verified) return;
  if (pathname === INTERNAL_GMAIL_REPLY &&
      !requestHasCapability(req, "x-relay-mail-mirror", options.mirrorCapability)) {
    json(res, 401, { error: "unauthorized" });
    return;
  }
  const actor: RelayActor = verified.actor;
  const raw: unknown = verified.body;

  let resolved: ResolvedMailbox | undefined;
  try {
    resolved = await resolveAccount(
      options,
      actor,
      pathname === INTERNAL_GMAIL_REPLY ? "relay" : requestedMailbox(raw),
    );
  } catch (error) {
    if (error instanceof RelayMailboxUnavailableError) {
      json(res, 404, { error: error.message });
      return;
    }
    json(res, 409, { error: "several Gmail accounts are connected for this user" });
    return;
  }
  if (!resolved) {
    json(res, 404, { error: "Gmail is not connected for this user" });
    return;
  }
  const { account, ownerUserId } = resolved;

  try {
    if (pathname === INTERNAL_GMAIL_MESSAGES_LIST) {
      const parsed = messagesListSchema.safeParse(raw);
      if (!parsed.success) {
        json(res, 400, { error: "invalid Gmail search" });
        return;
      }
      const result = await options.googleApi.withClient(
        ownerUserId,
        "gmail",
        account.id,
        [GOOGLE_API_SCOPE_CATALOG.gmail.read],
        async (client) => {
          const response = await client.users.messages.list({
            userId: "me",
            q: parsed.data.query,
            maxResults: parsed.data.maxResults ?? MAX_LIST_RESULTS,
          });
          // A list hit carries only ids, which forces a read per message just to
          // learn who sent it. Enrich server-side (bounded) so the model can
          // choose without sampling, and so "today" has a received time that a
          // misleading Date header cannot contradict.
          const hits = (response.data.messages ?? []).flatMap((message) => message.id ? [message] : []);
          return mapBounded(hits, 8, async (message) => {
            const id = message.id!;
            try {
              const detail = await client.users.messages.get({
                userId: "me",
                id,
                format: "metadata",
                metadataHeaders: ["From", "Subject", "Date"],
              });
              const headers = detail.data.payload?.headers ?? [];
              const header = (name: string): string | null => {
                const match = headers.find((candidate) => candidate.name?.toLowerCase() === name);
                return typeof match?.value === "string" ? match.value.slice(0, MAX_SUBJECT_LENGTH) : null;
              };
              const internal = Number(detail.data.internalDate);
              return {
                id,
                threadId: message.threadId ?? detail.data.threadId ?? null,
                from: header("from"),
                subject: header("subject"),
                date: header("date"),
                receivedAt: Number.isFinite(internal) && internal > 0 ? new Date(internal).toISOString() : null,
                snippet: typeof detail.data.snippet === "string"
                  ? detail.data.snippet.slice(0, MAX_SNIPPET_LENGTH)
                  : null,
              };
            } catch {
              // One unreadable hit must not fail the search; its metadata is
              // reported as absent and the rest still return.
              return {
                id,
                threadId: message.threadId ?? null,
                from: null,
                subject: null,
                date: null,
                receivedAt: null,
                snippet: null,
              };
            }
          });
        },
      );
      json(res, 200, { account: { email: account.email }, messages: result });
      return;
    }

    if (pathname === INTERNAL_GMAIL_MESSAGES_GET) {
      const parsed = messagesGetSchema.safeParse(raw);
      if (!parsed.success) {
        json(res, 400, { error: "invalid Gmail message id" });
        return;
      }
      const result = await options.googleApi.withClient(
        ownerUserId,
        "gmail",
        account.id,
        [GOOGLE_API_SCOPE_CATALOG.gmail.read],
        async (client) => {
          const response = await client.users.messages.get({
            userId: "me",
            id: parsed.data.messageId,
            format: "full",
          });
          const headers = response.data.payload?.headers ?? [];
          const headerValue = (name: string): string | undefined => {
            const match = headers.find((header) => header.name?.toLowerCase() === name);
            return typeof match?.value === "string" ? match.value.slice(0, MAX_SUBJECT_LENGTH) : undefined;
          };
          const payload = response.data.payload as GmailPayloadPart | undefined;
          // Warm the attachment cache so a follow-up attachment read skips
          // its own messages.get for the same message.
          setCachedGmailMessage(ownerUserId, requestedMailbox(raw), parsed.data.messageId, payload);
          const parts = extractedBody(payload);
          const extracted = parts.text ?? (parts.html ? htmlToText(parts.html) : undefined);
          const body = extracted === undefined ? undefined : bounded(extracted, MAX_EXTRACTED_BODY_LENGTH);
          const attachments = attachmentMetadata(payload);
          // Inline extraction: one messages.get above is the sole source of
          // truth for which parts this message owns, so nothing can drift
          // between the listing and the fetch. Each file is handled
          // independently — one oversized, unknown, or failed attachment is
          // reported on its own entry and never aborts the rest of the batch.
          // Repeated ids collapse to their first occurrence.
          const requestedIds = [...new Set(parsed.data.attachmentIds ?? [])];
          const contents: Array<Record<string, unknown>> = [];
          for (const attachmentId of requestedIds) {
            const part = attachmentPartInPayload(payload, attachmentId);
            if (!part) {
              contents.push({ id: attachmentId, skipped: "attachment not found" });
              continue;
            }
            let file: FetchedGmailAttachment;
            try {
              file = await downloadAttachmentPart(client, parsed.data.messageId, part, attachmentId);
            } catch (error) {
              contents.push({
                id: attachmentId,
                skipped: error instanceof AttachmentRequestError ? error.message : "attachment could not be read",
              });
              continue;
            }
            const meta = {
              id: file.id,
              filename: file.filename,
              mimeType: file.mimeType,
              kind: file.kind,
              size: file.size,
            };
            if (IMAGE_KINDS.has(file.kind)) {
              contents.push({
                ...meta,
                image: { mimeType: CANONICAL_IMAGE_MIME[file.kind]!, data: file.bytes.toString("base64") },
              });
              continue;
            }
            const document = await extractDocumentText(file.kind, file.bytes);
            contents.push({
              ...meta,
              text: document.text,
              warnings: document.warnings,
              ...(document.unreadable ? { unreadable: true } : {}),
              ...(document.noText ? { noText: true } : {}),
            });
          }
          return {
            id: response.data.id ?? parsed.data.messageId,
            threadId: response.data.threadId,
            from: headerValue("from"),
            to: headerValue("to"),
            subject: headerValue("subject"),
            date: headerValue("date"),
            receivedAt: Number.isFinite(Number(response.data.internalDate)) && Number(response.data.internalDate) > 0
              ? new Date(Number(response.data.internalDate)).toISOString()
              : null,
            snippet: typeof response.data.snippet === "string"
              ? response.data.snippet.slice(0, MAX_BODY_LENGTH)
              : undefined,
            ...(body !== undefined ? { body } : {}),
            ...(extracted !== undefined && extracted.length > MAX_EXTRACTED_BODY_LENGTH ? { bodyTruncated: true } : {}),
            ...(attachments.length ? { attachments } : {}),
            ...(contents.length ? { attachmentContents: contents } : {}),
          };
        },
      );
      json(res, 200, { account: { email: account.email }, message: result });
      return;
    }

    if (pathname === INTERNAL_GMAIL_ATTACHMENT_GET) {
      const parsed = attachmentGetSchema.safeParse(raw);
      if (!parsed.success) {
        json(res, 400, { error: "invalid Gmail attachment request" });
        return;
      }
      try {
        const { email, attachment } = await fetchGmailAttachment(options, actor, {
          messageId: parsed.data.messageId,
          attachmentId: parsed.data.attachmentId,
          mailbox: parsed.data.mailbox,
        });
        const meta = {
          id: attachment.id,
          filename: attachment.filename,
          mimeType: attachment.mimeType,
          kind: attachment.kind,
          size: attachment.size,
        };
        // An image is handed back as image bytes, so the tool can present it
        // to a vision-capable model rather than as unreadable text.
        if (IMAGE_KINDS.has(attachment.kind)) {
          json(res, 200, {
            account: { email },
            attachment: { ...meta, image: { mimeType: CANONICAL_IMAGE_MIME[attachment.kind]!, data: attachment.bytes.toString("base64") } },
          });
          return;
        }
        // A document is read here, server-side, so the model receives text it
        // can actually use instead of base64 it cannot.
        const extracted = await extractDocumentText(attachment.kind, attachment.bytes);
        json(res, 200, {
          account: { email },
          attachment: {
            ...meta,
            text: extracted.text,
            warnings: extracted.warnings,
            ...(extracted.unreadable ? { unreadable: true } : {}),
            ...(extracted.noText ? { noText: true } : {}),
          },
        });
        return;
      } catch (error) {
        if (error instanceof AttachmentRequestError) {
          json(res, error.status, { error: error.message });
          return;
        }
        throw error;
      }
    }

    if (pathname === INTERNAL_GMAIL_REPLY) {
      const parsed = replySchema.safeParse(raw);
      if (!parsed.success) {
        json(res, 400, { error: "invalid Gmail reply" });
        return;
      }
      const bodyBytes = Buffer.byteLength(parsed.data.body, "utf8");
      if (bodyBytes > MAX_REPLY_BODY_BYTES) {
        json(res, 413, { error: `reply body is ${bodyBytes} bytes; the limit is ${MAX_REPLY_BODY_BYTES}` });
        return;
      }
      const htmlBytes = parsed.data.html === undefined ? 0 : Buffer.byteLength(parsed.data.html, "utf8");
      if (htmlBytes > MAX_REPLY_HTML_BYTES) {
        json(res, 413, { error: `reply HTML is ${htmlBytes} bytes; the limit is ${MAX_REPLY_HTML_BYTES}` });
        return;
      }
      const attachments = parsed.data.attachments ?? [];
      const rfcMessageId = parsed.data.messageId
        ?? `<relay-${randomUUID()}@${account.email.split("@").pop() || "relay.local"}>`;
      try {
        const sent = await options.googleApi.withClient(
          ownerUserId,
          "gmail",
          account.id,
          [GOOGLE_API_SCOPE_CATALOG.gmail.drafts],
          async (client) => {
            let inReplyTo: string | undefined;
            let references: string | undefined;
            if (parsed.data.sourceMessageId) {
              try {
                const source = await client.users.messages.get({
                  userId: "me",
                  id: parsed.data.sourceMessageId,
                  format: "metadata",
                  metadataHeaders: ["Message-ID", "References"],
                });
                // Headers only when the source really lives in this thread;
                // otherwise Gmail's threadId is the sole grouping authority.
                if (!source.data.threadId || source.data.threadId === parsed.data.gmailThreadId) {
                  const headers = source.data.payload?.headers ?? [];
                  const header = (name: string): string | undefined => {
                    const match = headers.find((entry) => entry.name?.toLowerCase() === name);
                    return typeof match?.value === "string" ? headerValue(match.value) : undefined;
                  };
                  const sourceId = header("message-id");
                  inReplyTo = sourceId
                    ? (sourceId.startsWith("<") ? sourceId : `<${sourceId}>`)
                    : undefined;
                  const prior = header("references");
                  references = [prior, inReplyTo]
                    .filter((value): value is string => Boolean(value))
                    .join(" ")
                    .slice(0, 2_000) || undefined;
                }
              } catch {
                console.warn(`[gmail] source ${parsed.data.sourceMessageId} could not be read; replying without RFC headers`);
              }
            }
            const rawMessage = buildRawEmail({
              to: parsed.data.to,
              cc: [],
              bcc: [],
              subject: parsed.data.subject,
              body: parsed.data.body,
              ...(parsed.data.html !== undefined ? { html: parsed.data.html } : {}),
              attachments,
              messageId: rfcMessageId,
              ...(inReplyTo ? { inReplyTo } : {}),
              ...(references ? { references } : {}),
            });
            const response = await client.users.messages.send({
              userId: "me",
              requestBody: {
                raw: Buffer.from(rawMessage, "utf8").toString("base64url"),
                threadId: parsed.data.gmailThreadId,
              },
            });
            return { id: response.data.id, threadId: response.data.threadId };
          },
        );
        json(res, 200, { account: { email: account.email }, sent, to: parsed.data.to, cc: [], bcc: [] });
      } catch (error) {
        json(res, error instanceof AttachmentRequestError ? error.status : 502, {
          error: error instanceof Error ? error.message : "Gmail request failed",
        });
      }
      return;
    }

    const parsed = sendSchema.safeParse(raw);
    if (pathname !== INTERNAL_GMAIL_SEND || !parsed.success) {
      json(res, pathname === INTERNAL_GMAIL_SEND ? 400 : 404, {
        error: pathname === INTERNAL_GMAIL_SEND ? "invalid Gmail message" : "not found",
      });
      return;
    }
    // Mail-routed turns may send only with a cryptographically bound,
    // single-use approval receipt for the exact draft, issued by trusted
    // code when the bot's standing permission is 'approve for me'.
    // Email content never counts as confirmation: the receipt binds
    // botId/threadId, draft hash, nonce, and expiry, and any draft change
    // invalidates it.
    if (actor.mailRouted) {
      if (!actor.emailAutoApprove) {
        json(res, 403, {
          error: "Mail-routed sends are disabled for this bot; turn on 'approve for me' (Auto or Full) to allow confirmed drafts.",
        });
        return;
      }
      const receipt = parsed.data.approvalReceipt;
      if (!receipt) {
        json(res, 403, {
          error: "Mail-routed sends require an approval receipt for this exact draft.",
        });
        return;
      }
      const verdict = verifyMailApprovalReceipt(
        receipt,
        {
          to: parsed.data.to,
          cc: parsed.data.cc ?? [],
          bcc: parsed.data.bcc ?? [],
          subject: parsed.data.subject,
          body: parsed.data.body,
          attachments: parsed.data.attachments ?? [],
        },
        actor,
        options.actorSecret,
        options.now ? Math.floor(options.now() / 1000) : Math.floor(Date.now() / 1000),
      );
      if (!verdict.ok) {
        json(res, 403, { error: verdict.error });
        return;
      }
    }
    // The agent shows the complete draft in chat and sends only after the user
    // says yes there; email keeps no server-side pending store, so the
    // composed message below is built from this same body and the tool-call
    // log is the audit trail.
    const cc = parsed.data.cc ?? [];
    const bcc = parsed.data.bcc ?? [];
    const requested = parsed.data.attachments ?? [];
    const inbound = requested.filter(
      (entry): entry is { messageId: string; attachmentId: string } => "messageId" in entry,
    );
    const inline = requested.filter(
      (entry): entry is { filename: string; mimeType: string; data: string } => !("messageId" in entry),
    );
    let attachments: Array<{ filename: string; mimeType: string; data: string }>;
    try {
      attachments = inbound.length
        ? [...inline, ...(await resolveInboundSendAttachments(options, account, ownerUserId, inbound))]
        : inline;
    } catch (error) {
      if (error instanceof AttachmentRequestError) {
        json(res, error.status, { error: error.message });
        return;
      }
      throw error;
    }
    let rawMessage: string;
    try {
      rawMessage = buildRawEmail({
        to: parsed.data.to,
        cc,
        bcc,
        subject: parsed.data.subject,
        body: parsed.data.body,
        attachments,
      });
    } catch (error) {
      json(res, error instanceof AttachmentRequestError ? error.status : 400, {
        error: error instanceof Error ? error.message : "invalid Gmail message",
      });
      return;
    }
    const sent = await options.googleApi.withClient(
      ownerUserId,
      "gmail",
      account.id,
      [GOOGLE_API_SCOPE_CATALOG.gmail.drafts],
      async (client) => {
        const response = await client.users.messages.send({
          userId: "me",
          requestBody: { raw: Buffer.from(rawMessage, "utf8").toString("base64url") },
        });
        return { id: response.data.id, threadId: response.data.threadId };
      },
    );
    json(res, 200, { account: { email: account.email }, sent, to: parsed.data.to, cc, bcc });
  } catch (error) {
    if (googleErrorStatus(error) === 404) {
      json(res, 404, {
        error: pathname === INTERNAL_GMAIL_MESSAGES_GET || pathname === INTERNAL_GMAIL_ATTACHMENT_GET
          ? "message not found in this mailbox"
          : "Gmail resource not found",
      });
      return;
    }
    const failure = gmailFailure(error);
    json(res, failure.status, { error: failure.error });
  }
}