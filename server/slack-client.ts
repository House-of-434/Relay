import { Buffer } from "node:buffer";

export const SLACK_API_BASE = "https://slack.com/api/";
export const SLACK_CONNECT_URL = `${SLACK_API_BASE}apps.connections.open`;
export const SLACK_FILE_MAX_BYTES = 25 * 1024 * 1024;
const SLACK_FILE_TIMEOUT_MS = 30_000;
const SLACK_FILE_IDLE_TIMEOUT_MS = 60_000;
const SLACK_UPLOAD_TIMEOUT_MS = 60_000;

export class SlackApiError extends Error {
  readonly method: string;
  readonly status: number;
  readonly slackError?: string;

  constructor(method: string, status: number, slackError?: string) {
    super(`Slack ${method} failed (${status})${slackError ? `: ${slackError}` : ""}`);
    this.name = "SlackApiError";
    this.method = method;
    this.status = status;
    this.slackError = slackError;
  }
}

export interface SlackAuthTest {
  ok: true;
  url?: string;
  team?: string;
  team_id?: string;
  user?: string;
  user_id?: string;
  bot_id?: string;
}

export interface SlackUserInfo {
  ok: true;
  user: {
    id: string;
    name?: string;
    deleted?: boolean;
    is_bot?: boolean;
    profile?: {
      email?: string;
      display_name?: string;
      real_name?: string;
    };
  };
}

export interface SlackPostMessageResult {
  ok: true;
  channel?: string;
  ts?: string;
  message?: Record<string, unknown>;
}

export interface SlackRepliesResult {
  ok: true;
  messages?: Array<Record<string, unknown>>;
  has_more?: boolean;
  response_metadata?: Record<string, unknown>;
}

export interface SlackHistoryResult {
  ok: true;
  messages?: Array<Record<string, unknown>>;
  has_more?: boolean;
  response_metadata?: Record<string, unknown>;
}

export interface SlackFileInfoResult {
  ok: true;
  file: {
    id: string;
    name?: string;
    title?: string;
    mimetype?: string;
    filetype?: string;
    size?: number;
    url_private?: string;
    url_private_download?: string;
  };
}

export interface SlackUploadUrlResult {
  ok: true;
  upload_url: string;
  file_id: string;
}

export interface SlackCompleteUploadResult {
  ok: true;
  files?: Array<{ id: string; title?: string }>;
}

export interface SlackSocketEnvelope {
  envelope_id: string;
  type: string;
  payload?: unknown;
  accepts_response_payload?: boolean;
}

export interface SlackApi {
  authTest(): Promise<SlackAuthTest>;
  usersInfo(user: string): Promise<SlackUserInfo>;
  postMessage(input: {
    channel: string;
    text: string;
    threadTs?: string;
    metadata?: Record<string, unknown>;
    blocks?: Record<string, unknown>[];
  }): Promise<SlackPostMessageResult>;
  /** Replace a message in place. Used to retire a proposal card's buttons
   * after it is decided; best effort, never a decision path of its own. */
  update(input: {
    channel: string;
    ts: string;
    text: string;
    blocks?: Record<string, unknown>[];
  }): Promise<SlackPostMessageResult>;
  replies(input: {
    channel: string;
    ts: string;
    oldest?: string;
    latest?: string;
    limit?: number;
  }): Promise<SlackRepliesResult>;
  history(input: {
    channel: string;
    oldest?: string;
    latest?: string;
    limit?: number;
  }): Promise<SlackHistoryResult>;
  filesInfo(file: string): Promise<SlackFileInfoResult>;
  downloadFile(url: string, maxBytes?: number): Promise<Buffer>;
  /** Streaming variant for large media: chunks arrive as the body downloads,
   * so a 1 GB video never sits in this process's memory. */
  downloadFileStream(url: string, maxBytes?: number): AsyncGenerator<Buffer>;
  uploadFile(input: {
    channel: string;
    threadTs?: string;
    filename: string;
    title?: string;
    mime?: string;
    bytes: Buffer;
  }): Promise<{ fileId: string }>;
}

export function isSlackFileHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "files.slack.com" ||
    host === "slack-files.com" ||
    host.endsWith(".slack.com") ||
    host.endsWith(".slack-files.com");
}

function slackFileUrl(raw: string, method: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SlackApiError(method, 0, "invalid_file_url");
  }
  if (url.protocol !== "https:" || !isSlackFileHost(url.hostname)) {
    throw new SlackApiError(method, 0, "file_host_not_allowed");
  }
  return url;
}

export function createSlackApi(options: {
  botToken: string;
  fetcher?: typeof fetch;
}): SlackApi {
  const token = options.botToken.trim();
  if (!token) throw new Error("Slack bot token is required");
  const fetcher = options.fetcher ?? fetch;

  async function call<T>(method: string, params: Record<string, string | number | undefined> = {}): Promise<T> {
    const body = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) body.set(key, String(value));
    }

    const response = await fetcher(`${SLACK_API_BASE}${method}`, {
      method: "POST",
      redirect: "error",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body,
    });

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    const record = payload && typeof payload === "object"
      ? payload as { ok?: unknown; error?: unknown }
      : {};

    if (!response.ok || record.ok !== true) {
      throw new SlackApiError(
        method,
        response.status,
        typeof record.error === "string" ? record.error : undefined,
      );
    }
    return payload as T;
  }

  async function downloadFile(url: string, maxBytes = SLACK_FILE_MAX_BYTES): Promise<Buffer> {
    const safe = slackFileUrl(url, "files.download");
    const response = await fetcher(safe, {
      method: "GET",
      redirect: "error",
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(SLACK_FILE_TIMEOUT_MS),
    });
    if (!response.ok) throw new SlackApiError("files.download", response.status);
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new SlackApiError("files.download", 413, "file_too_large");
    }
    if (!response.body) throw new SlackApiError("files.download", 0, "empty_body");

    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let bytes = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        bytes += value.byteLength;
        if (bytes > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new SlackApiError("files.download", 413, "file_too_large");
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks, bytes);
  }

  async function* downloadFileStream(url: string, maxBytes = SLACK_FILE_MAX_BYTES): AsyncGenerator<Buffer> {
    const safe = slackFileUrl(url, "files.download");
    const controller = new AbortController();
    // An idle timeout, re-armed on every chunk: a slow download that keeps
    // making progress is not killed, a stalled one is.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => controller.abort(), SLACK_FILE_IDLE_TIMEOUT_MS);
      timer.unref?.();
    };
    arm();
    let response: Response;
    try {
      response = await fetcher(safe, {
        method: "GET",
        redirect: "error",
        headers: { authorization: `Bearer ${token}` },
        signal: controller.signal,
      });
    } catch {
      if (timer) clearTimeout(timer);
      throw new SlackApiError("files.download", 0, "unreachable");
    }
    try {
      if (!response.ok) throw new SlackApiError("files.download", response.status);
      const declared = Number(response.headers.get("content-length"));
      if (Number.isFinite(declared) && declared > maxBytes) {
        throw new SlackApiError("files.download", 413, "file_too_large");
      }
      if (!response.body) throw new SlackApiError("files.download", 0, "empty_body");
      const reader = response.body.getReader();
      let bytes = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          arm();
          bytes += value.byteLength;
          if (bytes > maxBytes) {
            throw new SlackApiError("files.download", 413, "file_too_large");
          }
          yield Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        }
      } catch (error) {
        if (controller.signal.aborted) throw new SlackApiError("files.download", 0, "timed_out");
        throw error;
      } finally {
        // Also reached when the consumer stops early (quota refusal, a write
        // error): the body must not keep downloading into nowhere.
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function uploadFile(input: {
    channel: string;
    threadTs?: string;
    filename: string;
    title?: string;
    mime?: string;
    bytes: Buffer;
  }): Promise<{ fileId: string }> {
    const started = await call<SlackUploadUrlResult>("files.getUploadURLExternal", {
      filename: input.filename,
      length: input.bytes.byteLength,
    });
    const uploadUrl = slackFileUrl(started.upload_url, "files.upload");
    const form = new FormData();
    form.set("filename", input.filename);
    form.set("file", new Blob([new Uint8Array(input.bytes)], {
      type: input.mime ?? "application/octet-stream",
    }), input.filename);
    const uploaded = await fetcher(uploadUrl, {
      method: "POST",
      redirect: "error",
      body: form,
      signal: AbortSignal.timeout(SLACK_UPLOAD_TIMEOUT_MS),
    });
    if (!uploaded.ok) throw new SlackApiError("files.upload", uploaded.status);

    const completed = await call<SlackCompleteUploadResult>("files.completeUploadExternal", {
      files: JSON.stringify([{ id: started.file_id, title: input.title ?? input.filename }]),
      channel_id: input.channel,
      ...(input.threadTs ? { thread_ts: input.threadTs } : {}),
    });
    const fileId = completed.files?.[0]?.id ?? started.file_id;
    return { fileId };
  }

  return {
    authTest: () => call<SlackAuthTest>("auth.test"),
    usersInfo: (user) => call<SlackUserInfo>("users.info", { user }),
    postMessage: (input) => call<SlackPostMessageResult>("chat.postMessage", {
      channel: input.channel,
      text: input.text,
      ...(input.threadTs ? { thread_ts: input.threadTs } : {}),
      ...(input.metadata ? { metadata: JSON.stringify(input.metadata) } : {}),
      ...(input.blocks ? { blocks: JSON.stringify(input.blocks) } : {}),
    }),
    update: (input) => call<SlackPostMessageResult>("chat.update", {
      channel: input.channel,
      ts: input.ts,
      text: input.text,
      ...(input.blocks ? { blocks: JSON.stringify(input.blocks) } : {}),
    }),
    replies: (input) => call<SlackRepliesResult>("conversations.replies", {
      channel: input.channel,
      ts: input.ts,
      ...(input.oldest ? { oldest: input.oldest } : {}),
      ...(input.latest ? { latest: input.latest } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
    }),
    history: (input) => call<SlackHistoryResult>("conversations.history", {
      channel: input.channel,
      ...(input.oldest ? { oldest: input.oldest } : {}),
      ...(input.latest ? { latest: input.latest } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
    }),
    filesInfo: (file) => call<SlackFileInfoResult>("files.info", { file }),
    downloadFile,
    downloadFileStream,
    uploadFile,
  };
}

export type SlackSocketState = "connecting" | "connected" | "disconnected";

export interface SlackSocketModeOptions {
  appToken: string;
  onEnvelope: (envelope: SlackSocketEnvelope) => void;
  onState?: (state: SlackSocketState) => void;
  log?: (event: Record<string, unknown>) => void;
  fetcher?: typeof fetch;
  WebSocketImpl?: typeof WebSocket;
}

const RECONNECT_DELAY_MS = [1_000, 2_000, 5_000, 10_000, 30_000] as const;

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 200);
}

export class SlackSocketMode {
  private readonly appToken: string;
  private readonly onEnvelope: (envelope: SlackSocketEnvelope) => void;
  private readonly onState?: (state: SlackSocketState) => void;
  private readonly log?: (event: Record<string, unknown>) => void;
  private readonly fetcher: typeof fetch;
  private readonly WebSocketImpl: typeof WebSocket;

  private socket: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;
  private stopped = true;
  private connecting = false;

  constructor(options: SlackSocketModeOptions) {
    const token = options.appToken.trim();
    if (!token) throw new Error("Slack app token is required");
    this.appToken = token;
    this.onEnvelope = options.onEnvelope;
    this.onState = options.onState;
    this.log = options.log;
    this.fetcher = options.fetcher ?? fetch;
    this.WebSocketImpl = options.WebSocketImpl ?? WebSocket;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    void this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.connecting = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const socket = this.socket;
    this.socket = null;
    try {
      socket?.close();
    } catch {
      // Closing is best effort; stopped already prevents reconnects.
    }
  }

  ack(envelopeId: string): void {
    const socket = this.socket;
    if (!socket || socket.readyState !== 1) return;
    try {
      socket.send(JSON.stringify({ envelope_id: envelopeId }));
    } catch (error) {
      this.log?.({ event: "slack.socket.ack-failed", error: errorText(error) });
    }
  }

  private async connect(): Promise<void> {
    if (this.stopped || this.connecting) return;
    this.connecting = true;
    this.onState?.("connecting");

    try {
      const url = await this.openConnection();
      if (this.stopped) return;

      const socket = new this.WebSocketImpl(url);
      this.socket = socket;

      socket.addEventListener("open", () => {
        if (this.socket !== socket || this.stopped) return;
        this.attempt = 0;
        this.onState?.("connected");
      });

      socket.addEventListener("message", (event) => {
        if (this.socket !== socket || this.stopped) return;
        this.onMessage(event.data);
      });

      socket.addEventListener("close", () => {
        if (this.socket !== socket) return;
        this.socket = null;
        if (!this.stopped) {
          this.onState?.("disconnected");
          this.scheduleReconnect();
        }
      });

      socket.addEventListener("error", () => {
        this.log?.({ event: "slack.socket.error" });
      });
    } catch (error) {
      if (this.stopped) return;
      this.log?.({ event: "slack.socket.connect-failed", error: errorText(error) });
      this.onState?.("disconnected");
      this.scheduleReconnect();
    } finally {
      this.connecting = false;
    }
  }

  private async openConnection(): Promise<string> {
    const response = await this.fetcher(SLACK_CONNECT_URL, {
      method: "POST",
      redirect: "error",
      headers: {
        authorization: `Bearer ${this.appToken}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: "",
    });

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    const record = payload && typeof payload === "object"
      ? payload as { ok?: unknown; url?: unknown; error?: unknown }
      : {};

    if (!response.ok || record.ok !== true || typeof record.url !== "string" || !record.url) {
      throw new SlackApiError(
        "apps.connections.open",
        response.status,
        typeof record.error === "string" ? record.error : undefined,
      );
    }
    return record.url;
  }

  private onMessage(data: unknown): void {
    let message: unknown;
    try {
      const text = typeof data === "string"
        ? data
        : Buffer.isBuffer(data)
          ? data.toString("utf8")
          : String(data);
      message = JSON.parse(text);
    } catch (error) {
      this.log?.({ event: "slack.socket.invalid-json", error: errorText(error) });
      return;
    }

    if (!message || typeof message !== "object" || Array.isArray(message)) return;
    const record = message as Record<string, unknown>;

    if (record.type === "hello") return;

    if (record.type === "disconnect") {
      this.log?.({
        event: "slack.socket.disconnect",
        reason: typeof record.reason === "string" ? record.reason : undefined,
      });
      this.socket?.close();
      return;
    }

    if (typeof record.envelope_id !== "string" || !record.envelope_id) return;

    const envelope: SlackSocketEnvelope = {
      envelope_id: record.envelope_id,
      type: typeof record.type === "string" ? record.type : "",
      ...(record.payload !== undefined ? { payload: record.payload } : {}),
      ...(typeof record.accepts_response_payload === "boolean"
        ? { accepts_response_payload: record.accepts_response_payload }
        : {}),
    };

    try {
      this.onEnvelope(envelope);
    } catch (error) {
      this.log?.({ event: "slack.socket.handler-failed", error: errorText(error) });
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const delay = RECONNECT_DELAY_MS[Math.min(this.attempt, RECONNECT_DELAY_MS.length - 1)]!;
    this.attempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delay);
    this.reconnectTimer.unref?.();
  }
}
