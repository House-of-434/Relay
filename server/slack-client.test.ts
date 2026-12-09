import { describe, expect, it, vi } from "vitest";

import {
  createSlackApi,
  SlackApiError,
  SlackSocketMode,
  type SlackSocketEnvelope,
} from "./slack-client.ts";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];

  readonly url: string;
  readyState = 0;
  readonly sent: string[] = [];
  closed = false;
  private readonly listeners = new Map<string, Array<(event: any) => void>>();

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  addEventListener(type: string, listener: (event: any) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.emit("close", {});
  }

  open(): void {
    this.readyState = 1;
    this.emit("open", {});
  }

  message(data: unknown): void {
    this.emit("message", { data });
  }

  private emit(type: string, event: any): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

const FakeWebSocketImpl = FakeWebSocket as unknown as typeof WebSocket;

describe("Slack API client", () => {
  it("sends the bot token and parses auth.test", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return jsonResponse({ ok: true, team_id: "T1", user_id: "U1" });
    }) as unknown as typeof fetch;

    const api = createSlackApi({ botToken: "xoxb-test", fetcher });
    const result = await api.authTest();

    expect(result.team_id).toBe("T1");
    expect(calls[0]?.url).toBe("https://slack.com/api/auth.test");
    expect(new Headers(calls[0]?.init?.headers).get("authorization")).toBe("Bearer xoxb-test");
  });

  it("sends users.info parameters and returns the email", async () => {
    let body: URLSearchParams | undefined;
    const fetcher = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      body = new URLSearchParams(String(init?.body));
      return jsonResponse({ ok: true, user: { id: "U1", profile: { email: "a@example.test" } } });
    }) as unknown as typeof fetch;

    const api = createSlackApi({ botToken: "xoxb-test", fetcher });
    const result = await api.usersInfo("U1");

    expect(body?.get("user")).toBe("U1");
    expect(result.user.profile?.email).toBe("a@example.test");
  });

  it("throws SlackApiError on ok:false", async () => {
    const fetcher = vi.fn(async () => jsonResponse({ ok: false, error: "invalid_auth" })) as unknown as typeof fetch;
    const api = createSlackApi({ botToken: "xoxb-test", fetcher });

    await expect(api.authTest()).rejects.toMatchObject({
      name: "SlackApiError",
      slackError: "invalid_auth",
    });
    await expect(api.authTest()).rejects.toBeInstanceOf(SlackApiError);
  });

  it("sends thread_ts and metadata as JSON", async () => {
    let body: URLSearchParams | undefined;
    const fetcher = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      body = new URLSearchParams(String(init?.body));
      return jsonResponse({ ok: true, ts: "1.2" });
    }) as unknown as typeof fetch;

    const api = createSlackApi({ botToken: "xoxb-test", fetcher });
    await api.postMessage({
      channel: "C1",
      text: "hello",
      threadTs: "1.1",
      metadata: { event_type: "relay", event_payload: { turnId: "turn-1" } },
    });

    expect(body?.get("channel")).toBe("C1");
    expect(body?.get("thread_ts")).toBe("1.1");
    expect(JSON.parse(body!.get("metadata")!)).toEqual({
      event_type: "relay",
      event_payload: { turnId: "turn-1" },
    });
  });

  it("sends blocks as JSON", async () => {
    let body: URLSearchParams | undefined;
    const fetcher = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      body = new URLSearchParams(String(init?.body));
      return jsonResponse({ ok: true, ts: "1.2" });
    }) as unknown as typeof fetch;

    const api = createSlackApi({ botToken: "xoxb-test", fetcher });
    await api.postMessage({
      channel: "C1",
      text: "fallback",
      blocks: [{ type: "section", text: { type: "mrkdwn", text: "*hi*" } }],
    });

    expect(JSON.parse(body!.get("blocks")!)).toEqual([
      { type: "section", text: { type: "mrkdwn", text: "*hi*" } },
    ]);
  });

  it("sends latest when fetching Slack thread context", async () => {
    let body: URLSearchParams | undefined;
    const fetcher = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      body = new URLSearchParams(String(init?.body));
      return jsonResponse({ ok: true, messages: [] });
    }) as unknown as typeof fetch;

    const api = createSlackApi({ botToken: "xoxb-test", fetcher });
    await api.replies({ channel: "C1", ts: "100.1", latest: "200.0", limit: 30 });

    expect(body?.get("channel")).toBe("C1");
    expect(body?.get("ts")).toBe("100.1");
    expect(body?.get("latest")).toBe("200.0");
    expect(body?.get("limit")).toBe("30");
  });

  it("fetches channel history for top-level context", async () => {
    let body: URLSearchParams | undefined;
    const fetcher = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      body = new URLSearchParams(String(init?.body));
      return jsonResponse({ ok: true, messages: [] });
    }) as unknown as typeof fetch;

    const api = createSlackApi({ botToken: "xoxb-test", fetcher });
    await api.history({ channel: "C1", latest: "200.0", limit: 100 });

    expect(body?.get("channel")).toBe("C1");
    expect(body?.get("latest")).toBe("200.0");
    expect(body?.get("limit")).toBe("100");
  });

  it("downloads from Slack file hosts with the bot token and a streaming cap", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return new Response(new Uint8Array([1, 2, 3, 4, 5]));
    }) as unknown as typeof fetch;
    const api = createSlackApi({ botToken: "xoxb-test", fetcher });

    await expect(api.downloadFile("https://files.slack.com/files-pri/T1-F1/a.pdf", 4))
      .rejects.toMatchObject({ status: 413 });
    expect(new Headers(calls[0]?.init?.headers).get("authorization")).toBe("Bearer xoxb-test");
    expect(calls[0]?.init?.redirect).toBe("error");
  });

  it("streams large downloads in chunks and cancels the body when the consumer stops", async () => {
    const fetcher = vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2]));
        controller.enqueue(new Uint8Array([3, 4]));
        controller.enqueue(new Uint8Array([5, 6]));
        controller.close();
      },
    }))) as unknown as typeof fetch;
    const api = createSlackApi({ botToken: "xoxb-test", fetcher });

    const received: Buffer[] = [];
    for await (const chunk of api.downloadFileStream("https://files.slack.com/files-pri/T1-F1/a.mp4")) {
      received.push(chunk);
    }
    expect(received.map((chunk) => [...chunk])).toEqual([[1, 2], [3, 4], [5, 6]]);

    const cancel = vi.fn();
    const cancelling = vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array([7]));
      },
      cancel,
    }))) as unknown as typeof fetch;
    const second = createSlackApi({ botToken: "xoxb-test", fetcher: cancelling });
    for await (const chunk of second.downloadFileStream("https://files.slack.com/files-pri/T1-F1/b.mp4")) {
      expect(chunk.byteLength).toBe(1);
      break;
    }
    expect(cancel).toHaveBeenCalled();
  });

  it("caps a streamed download at its own limit", async () => {
    const fetcher = vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3, 4, 5]));
        controller.close();
      },
    }))) as unknown as typeof fetch;
    const api = createSlackApi({ botToken: "xoxb-test", fetcher });
    await expect((async () => {
      for await (const _chunk of api.downloadFileStream("https://files.slack.com/files-pri/T1-F1/c.mp4", 4)) {
        // consume
      }
    })()).rejects.toMatchObject({ status: 413 });
  });

  it("refuses a non-Slack file host before sending the token", async () => {
    const fetcher = vi.fn(async () => new Response("nope")) as unknown as typeof fetch;
    const api = createSlackApi({ botToken: "xoxb-test", fetcher });

    await expect(api.downloadFile("https://evil.example/file")).rejects.toMatchObject({
      slackError: "file_host_not_allowed",
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("uploads through Slack's external flow without sending the bot token to the upload host", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.endsWith("files.getUploadURLExternal")) {
        return jsonResponse({ ok: true, upload_url: "https://files.slack.com/upload/v1/abc", file_id: "F-TEMP" });
      }
      if (url === "https://files.slack.com/upload/v1/abc") return new Response("ok");
      return jsonResponse({ ok: true, files: [{ id: "F-OUT" }] });
    }) as unknown as typeof fetch;
    const api = createSlackApi({ botToken: "xoxb-test", fetcher });

    const result = await api.uploadFile({
      channel: "C1",
      threadTs: "1.1",
      filename: "report.pdf",
      title: "report.pdf",
      mime: "application/pdf",
      bytes: Buffer.from("%PDF-1.7\n"),
    });

    expect(result.fileId).toBe("F-OUT");
    expect(new Headers(calls[0]?.init?.headers).get("authorization")).toBe("Bearer xoxb-test");
    expect(new Headers(calls[1]?.init?.headers).get("authorization")).toBeNull();
    expect(calls[1]?.init?.body).toBeInstanceOf(FormData);
    expect(calls[2]?.url).toBe("https://slack.com/api/files.completeUploadExternal");
  });
});

describe("Slack Socket Mode client", () => {
  it("opens the socket with the app token and does not auto-ack", async () => {
    FakeWebSocket.instances = [];
    const envelopes: SlackSocketEnvelope[] = [];
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return jsonResponse({ ok: true, url: "wss://example.test/socket" });
    }) as unknown as typeof fetch;

    const socket = new SlackSocketMode({
      appToken: "xapp-test",
      fetcher,
      WebSocketImpl: FakeWebSocketImpl,
      onEnvelope: (envelope) => envelopes.push(envelope),
    });

    socket.start();
    await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));

    const ws = FakeWebSocket.instances[0]!;
    expect(ws.url).toBe("wss://example.test/socket");
    expect(calls[0]?.url).toBe("https://slack.com/api/apps.connections.open");
    expect(new Headers(calls[0]?.init?.headers).get("authorization")).toBe("Bearer xapp-test");

    ws.open();
    ws.message(JSON.stringify({ type: "hello" }));
    ws.message(JSON.stringify({
      envelope_id: "env-1",
      type: "events_api",
      payload: { event: { type: "app_mention" } },
    }));

    expect(envelopes).toHaveLength(1);
    expect(envelopes[0]?.envelope_id).toBe("env-1");
    expect(ws.sent).toEqual([]);

    socket.ack("env-1");
    expect(ws.sent).toEqual([JSON.stringify({ envelope_id: "env-1" })]);

    socket.stop();
    expect(ws.closed).toBe(true);
  });

  it("does not ack on a closed socket", async () => {
    FakeWebSocket.instances = [];
    const fetcher = vi.fn(async () => jsonResponse({ ok: true, url: "wss://example.test/socket" })) as unknown as typeof fetch;
    const socket = new SlackSocketMode({
      appToken: "xapp-test",
      fetcher,
      WebSocketImpl: FakeWebSocketImpl,
      onEnvelope: () => {},
    });

    socket.start();
    await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const ws = FakeWebSocket.instances[0]!;

    socket.ack("env-1");
    expect(ws.sent).toEqual([]);
  });

  it("stops without reconnecting after close", async () => {
    FakeWebSocket.instances = [];
    const fetcher = vi.fn(async () => jsonResponse({ ok: true, url: "wss://example.test/socket" })) as unknown as typeof fetch;
    const socket = new SlackSocketMode({
      appToken: "xapp-test",
      fetcher,
      WebSocketImpl: FakeWebSocketImpl,
      onEnvelope: () => {},
    });

    socket.start();
    await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const ws = FakeWebSocket.instances[0]!;
    ws.open();
    socket.stop();
    ws.close();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(FakeWebSocket.instances).toHaveLength(1);
  });
});
