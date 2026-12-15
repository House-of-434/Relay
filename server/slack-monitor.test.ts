import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import { closeMessageDb } from "./message-db.ts";
import type { SlackApi, SlackSocketEnvelope } from "./slack-client.ts";
import type { SlackConfig } from "./slack-config.ts";
import type { SlackInboundEvent, SlackInteractiveAction } from "./slack-events.ts";
import { SlackIdentityStore, type SlackIdentity } from "./slack-identities.ts";
import { readSlackInbox } from "./slack-inbox.ts";
import { SlackMonitor, slackContextTime, type SlackThreadContextMessage } from "./slack-monitor.ts";
import type { ProposalTarget } from "./slack-proposal-card.ts";
import type { SlackProposalOutcome } from "./slack-proposal-resolve.ts";
import {
  consumeSlackPendingQuestion,
  readSlackPendingQuestion,
  recordSlackPendingQuestion,
  SLACK_PENDING_TTL_MS,
} from "./slack-pending.ts";
import { claimSlackThreadOwner, readSlackThreadOwner } from "./slack-routed.ts";
import type { SlackInputAttachment } from "./slack-attachments.ts";

type DeliverFn = (input: {
  event: SlackInboundEvent;
  identity: SlackIdentity;
  text: string;
  attachments: SlackInputAttachment[];
  context: SlackThreadContextMessage[];
}) => Promise<boolean>;
type AnswerFn = (input: {
  pending: ReturnType<typeof recordSlackPendingQuestion>;
  identity: SlackIdentity;
  text: string;
}) => Promise<"answered" | "unavailable">;
type HasConversationFn = (input: {
  event: SlackInboundEvent;
  identity: SlackIdentity;
}) => boolean | Promise<boolean>;
type PostFn = (input: {
  channel: string;
  text: string;
  threadTs?: string;
  metadata?: Record<string, unknown>;
  blocks?: Record<string, unknown>[];
}) => Promise<{ ok: true; ts?: string }>;
type RepliesFn = (input: {
  channel: string;
  ts: string;
  oldest?: string;
  latest?: string;
  limit?: number;
}) => Promise<{ ok: true; messages?: Array<Record<string, unknown>> }>;
type HistoryFn = (input: {
  channel: string;
  oldest?: string;
  latest?: string;
  limit?: number;
}) => Promise<{ ok: true; messages?: Array<Record<string, unknown>> }>;
type UpdateFn = (input: {
  channel: string;
  ts: string;
  text: string;
  blocks?: Record<string, unknown>[];
}) => Promise<{ ok: true; ts?: string }>;
type ResolveProposalFn = (input: {
  action: SlackInteractiveAction;
  target: ProposalTarget;
  identity: SlackIdentity;
}) => Promise<SlackProposalOutcome>;

const OWNER = "22222222-2222-4222-8222-222222222222";
const OTHER = "33333333-3333-4333-8333-333333333333";
const dirs: string[] = [];
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);

function config(overrides: Partial<SlackConfig> = {}): SlackConfig {
  return {
    enabled: true,
    teamId: "T1",
    channelIds: new Set(["C1"]),
    identityCacheTtlMs: 300_000,
    warnings: [],
    ...overrides,
  };
}

function envelope(event: Record<string, unknown>, eventId = "Ev1", envelopeId = "env-1"): SlackSocketEnvelope {
  return {
    envelope_id: envelopeId,
    type: "events_api",
    payload: {
      type: "event_callback",
      team_id: "T1",
      event_id: eventId,
      event: {
        type: "app_mention",
        channel: "C1",
        channel_type: "channel",
        ts: "100.1",
        user: "U1",
        text: "<@UBOT> check the deck",
        ...event,
      },
    },
  };
}

function ownThread(slackUserId = "U1", relayUserId = OWNER): void {
  claimSlackThreadOwner({
    teamId: "T1",
    channelId: "C1",
    rootTs: "100.1",
    slackUserId,
    relayUserId,
  });
}

function actionEnvelope(
  payload: Record<string, unknown> = {},
  container: Record<string, unknown> = {},
  action: Record<string, unknown> = { action_id: "relay.proposal.confirm", value: "v1|allow|research|req-1" },
): SlackSocketEnvelope {
  return {
    envelope_id: "env-a",
    type: "interactive",
    payload: {
      type: "block_actions",
      team: { id: "T1" },
      channel: { id: "C1" },
      user: { id: "U1" },
      container: { message_ts: "200.1", channel_id: "C1", ...container },
      actions: [action],
      message: {
        text: "Confirm deep research",
        blocks: [
          { type: "header", text: { type: "plain_text", text: "Confirm deep research" } },
          { type: "section", text: { type: "mrkdwn", text: "the plan" } },
          { type: "actions", block_id: "relay.proposal.actions", elements: [] },
        ],
      },
      response_url: "https://hooks.slack.test/respond",
      ...payload,
    },
  };
}

function makeMonitor(overrides: {
  config?: SlackConfig;
  deliver?: DeliverFn;
  answerQuestion?: AnswerFn;
  hasConversation?: HasConversationFn;
  postMessage?: PostFn;
  update?: UpdateFn;
  resolveProposal?: ResolveProposalFn;
  replies?: RepliesFn;
  history?: HistoryFn;
  fetcher?: typeof fetch;
  lookupMember?: (email: string) => Promise<{ kind: "member"; userId: string } | { kind: "not_member" }>;
  now?: () => number;
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "relay-slack-monitor-"));
  dirs.push(root);
  const acks: string[] = [];
  const socket = {
    start: () => {},
    stop: () => {},
    ack: (id: string) => { acks.push(id); },
  };
  const deliver = vi.fn<DeliverFn>(overrides.deliver ?? (async () => true));
  const answerQuestion = vi.fn<AnswerFn>(overrides.answerQuestion ?? (async () => "answered" as const));
  const hasConversation = vi.fn<HasConversationFn>(overrides.hasConversation ?? (() => false));
  const postMessage = vi.fn<PostFn>(overrides.postMessage ?? (async () => ({ ok: true as const, ts: "200.1" })));
  const update = vi.fn<UpdateFn>(overrides.update ?? (async () => ({ ok: true as const, ts: "200.1" })));
  const resolveProposal = vi.fn<ResolveProposalFn>(overrides.resolveProposal ?? (async () => ({ state: "resolved" as const, label: "Confirmed" })));
  const fetcher = vi.fn(overrides.fetcher ?? (async () => new Response("{}", { status: 200 })));
  const replies = vi.fn<RepliesFn>(overrides.replies ?? (async () => ({ ok: true as const, messages: [] })));
  const history = vi.fn<HistoryFn>(overrides.history ?? (async () => ({ ok: true as const, messages: [] })));
  const filesInfo = vi.fn(async () => ({
    ok: true as const,
    file: {
      id: "F1",
      name: "shot.png",
      mimetype: "image/png",
      size: PNG.byteLength,
      url_private: "https://files.slack.com/files-pri/T1-F1/shot.png",
    },
  }));
  const uploadFile = vi.fn(async () => ({ fileId: "F-OUT" }));
  const api = {
    authTest: async () => ({ ok: true as const, team_id: "T1", user_id: "UBOT" }),
    usersInfo: async (userId: string) => ({
      ok: true as const,
      user: {
        id: userId,
        profile: { email: userId === "U2" ? "eve@example.test" : "bob@example.test" },
      },
    }),
    postMessage,
    update,
    replies,
    history,
    filesInfo,
    downloadFile: async () => PNG,
    uploadFile,
  } as unknown as SlackApi;
  const monitor = new SlackMonitor({
    config: overrides.config ?? config(),
    appToken: "xapp-test",
    api,
    identities: new SlackIdentityStore({ file: join(root, "slack-identities.json"), ttlMs: 300_000 }),
    lookupMember: overrides.lookupMember ?? (async (email) =>
      email === "eve@example.test"
        ? { kind: "member" as const, userId: OTHER }
        : { kind: "member" as const, userId: OWNER }),
    deliver,
    answerQuestion,
    resolveProposal,
    fetcher: fetcher as unknown as typeof fetch,
    hasConversation,
    relayUrl: "https://relay.example.test",
    attachmentsDir: join(DATA_DIR, "attachments"),
    ...(overrides.now ? { now: overrides.now } : {}),
    socket: socket as never,
  });
  return { monitor, acks, deliver, answerQuestion, hasConversation, postMessage, update, resolveProposal, fetcher, filesInfo, uploadFile, replies, history, root };
}

async function started(monitor: SlackMonitor): Promise<void> {
  monitor.start();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("Slack monitor", () => {
  beforeEach(() => {
    closeMessageDb();
    rmSync(DATA_DIR, { recursive: true, force: true });
  });

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("persists, acks, resolves identity, and delivers the stripped text", async () => {
    const { monitor, acks, deliver } = makeMonitor();
    await started(monitor);
    await monitor.handleEnvelope(envelope({}));
    monitor.stop();

    expect(acks).toEqual(["env-1"]);
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
    expect(deliver.mock.calls[0]?.[0]).toMatchObject({
      text: "check the deck",
      attachments: [],
      context: [],
      identity: { relayUserId: OWNER, email: "bob@example.test" },
    });
  });

  it("ignores a follow-up when delivery says it is not a known thread", async () => {
    ownThread();
    const { monitor, deliver } = makeMonitor({ deliver: async () => false });
    await started(monitor);
    await monitor.handleEnvelope(envelope({ type: "message", text: "unrelated chatter" }));
    monitor.stop();

    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(readSlackInbox("T1:C1:100.1")?.state).toBe("ignored"));
  });

  it("ignores a channel outside the allowlist but still acks", async () => {
    const { monitor, acks, deliver } = makeMonitor({ config: config({ channelIds: new Set() }) });
    await monitor.handleEnvelope(envelope({}));

    expect(acks).toEqual(["env-1"]);
    expect(deliver).not.toHaveBeenCalled();
  });

  it("drops events from the wrong workspace before persistence", async () => {
    const { monitor, acks, deliver } = makeMonitor();
    const wrong = envelope({});
    (wrong.payload as { team_id: string }).team_id = "T2";
    await monitor.handleEnvelope(wrong);

    expect(acks).toEqual(["env-1"]);
    expect(deliver).not.toHaveBeenCalled();
    expect(readSlackInbox("T2:C1:100.1")).toBeUndefined();
  });

  it("downloads and saves an input attachment before delivering", async () => {
    const { monitor, deliver, filesInfo } = makeMonitor();
    await started(monitor);
    await monitor.handleEnvelope(envelope({
      subtype: "file_share",
      files: [{ id: "F1", name: "shot.png" }],
    }));
    monitor.stop();

    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
    expect(filesInfo).toHaveBeenCalledWith("F1");
    const attachments = deliver.mock.calls[0]?.[0].attachments ?? [];
    expect(attachments).toHaveLength(1);
    expect(attachments[0]).toMatchObject({ kind: "image", name: "shot.png", mime: "image/png" });
  });

  it("rejects the whole message when one attachment cannot be used", async () => {
    const { monitor, deliver, postMessage, filesInfo } = makeMonitor();
    filesInfo.mockRejectedValueOnce(new Error("download failed"));
    await started(monitor);
    await monitor.handleEnvelope(envelope({
      subtype: "file_share",
      files: [{ id: "F1", name: "shot.png" }],
    }));

    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({
      text: expect.stringContaining("couldn’t use one or more attachments"),
    })));
    monitor.stop();
    expect(deliver).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(readSlackInbox("T1:C1:100.1")?.state).toBe("ignored"));
  });

  it("posts an approval notice with a Relay link", async () => {
    const { monitor, postMessage } = makeMonitor();
    await monitor.notifyApproval({
      requestId: "req-1",
      relayUrl: "https://relay.example.test",
      origin: {
        teamId: "T1",
        channelId: "C1",
        rootTs: "100.1",
        requestTs: "100.1",
        userId: OWNER,
        email: "bob@example.test",
        slackUserId: "U1",
      },
    });

    expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({
      channel: "C1",
      threadTs: "100.1",
      text: expect.stringContaining("https://relay.example.test"),
    }));
  });

  it("uploads a terminal image attachment into the Slack thread", async () => {
    const { monitor, uploadFile, postMessage } = makeMonitor();
    mkdirSync(join(DATA_DIR, "attachments"), { recursive: true });
    const path = join(DATA_DIR, "attachments", "chart.png");
    writeFileSync(path, PNG);

    await monitor.enqueueReply({
      turnId: "turn-1",
      text: "",
      origin: {
        teamId: "T1",
        channelId: "C1",
        rootTs: "100.1",
        requestTs: "100.1",
        userId: OWNER,
        email: "bob@example.test",
        slackUserId: "U1",
      },
      attachments: [{
        kind: "image",
        path,
        name: "chart.png",
        mime: "image/png",
        source: { kind: "parent" },
      }],
    });

    expect(uploadFile).toHaveBeenCalledWith(expect.objectContaining({
      channel: "C1",
      threadTs: "100.1",
      filename: "chart.png",
      mime: "image/png",
    }));
    expect(postMessage).not.toHaveBeenCalled();
  });

  it("posts a wake-turn reply with its delegated file exactly once", async () => {
    const { monitor, uploadFile, postMessage } = makeMonitor();
    mkdirSync(join(DATA_DIR, "attachments"), { recursive: true });
    const path = join(DATA_DIR, "attachments", "report.md");
    writeFileSync(path, "# Report\n");
    const origin = {
      teamId: "T1",
      channelId: "C1",
      rootTs: "100.1",
      requestTs: "100.1",
      userId: OWNER,
      email: "bob@example.test",
      slackUserId: "U1",
    };
    const reply = {
      turnId: "wake-turn-1",
      text: "Research is done — report attached.",
      origin,
      attachments: [{
        kind: "file" as const,
        path,
        name: "report.md",
        mime: "text/markdown",
        source: { kind: "delegation" as const, delegationId: "research:exec-1", botId: "scout-1", botName: "Scout" },
      }],
    };
    await monitor.enqueueReply(reply);
    // A replayed settle for the same turn dedupes on the outbox key.
    await monitor.enqueueReply(reply);

    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({
      channel: "C1",
      threadTs: "100.1",
      text: expect.stringContaining("Research is done"),
    }));
    expect(uploadFile).toHaveBeenCalledTimes(1);
    expect(uploadFile).toHaveBeenCalledWith(expect.objectContaining({
      channel: "C1",
      threadTs: "100.1",
      filename: "report.md",
    }));
  });

  it("posts a later resume turn after a file reply without uploading the file again", async () => {
    const { monitor, uploadFile, postMessage } = makeMonitor();
    mkdirSync(join(DATA_DIR, "attachments"), { recursive: true });
    const path = join(DATA_DIR, "attachments", "report.md");
    writeFileSync(path, "# Report\n");
    const origin = {
      teamId: "T1", channelId: "C1", rootTs: "100.1", requestTs: "100.1",
      userId: OWNER, email: "bob@example.test", slackUserId: "U1",
    };
    // The deliverable turn: text + the report file.
    await monitor.enqueueReply({
      turnId: "attach-turn",
      text: "Report attached.",
      origin,
      attachments: [{ kind: "file", path, name: "report.md", mime: "text/markdown", source: { kind: "delegation" } }],
    });
    // The resumed turn for the same request carries only its final text; the
    // fold already dropped the already-delivered receipt, so no files ride it.
    await monitor.enqueueReply({ turnId: "resume-turn", text: "That run was authorised by your confirmation.", origin });

    expect(postMessage).toHaveBeenCalledTimes(2);
    expect(uploadFile).toHaveBeenCalledTimes(1);
    expect(postMessage).toHaveBeenLastCalledWith(expect.objectContaining({
      text: expect.stringContaining("authorised by your confirmation"),
    }));
  });

  it("renders a fenced OpenUI program as a Block Kit card", async () => {
    const { monitor, postMessage } = makeMonitor();

    await monitor.enqueueReply({
      turnId: "turn-card",
      text: [
        "Here you go.",
        "",
        "```openui",
        "root = Root([header, section])",
        'header = Header("Issues")',
        'section = Section("You have *3* open issues.")',
        "```",
      ].join("\n"),
      origin: {
        teamId: "T1",
        channelId: "C1",
        rootTs: "100.1",
        requestTs: "100.1",
        userId: OWNER,
        email: "bob@example.test",
        slackUserId: "U1",
      },
    });

    expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ text: "Here you go." }));
    expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({
      blocks: expect.arrayContaining([expect.objectContaining({ type: "header" })]),
    }));
  });

  it("answers the oldest pending question and never starts a new turn", async () => {
    ownThread();
    const { monitor, deliver, answerQuestion } = makeMonitor();
    recordSlackPendingQuestion({
      requestId: "req-1",
      teamId: "T1",
      channelId: "C1",
      rootTs: "100.1",
      slackUserId: "U1",
      relayUserId: OWNER,
      threadId: "thread-1",
      botId: "bot-1",
      question: "Ship today?",
    });
    await started(monitor);
    await monitor.handleEnvelope(envelope({ type: "message", text: "yes, ship it" }));
    monitor.stop();

    await vi.waitFor(() => expect(answerQuestion).toHaveBeenCalledTimes(1));
    expect(answerQuestion.mock.calls[0]?.[0]).toMatchObject({ text: "yes, ship it" });
    expect(deliver).not.toHaveBeenCalled();
    expect(readSlackPendingQuestion("req-1")?.state).toBe("consumed");
    await vi.waitFor(() => expect(readSlackInbox("T1:C1:100.1")?.state).toBe("completed"));
  });

  it("does not let another Slack user answer a pending question", async () => {
    ownThread();
    const { monitor, deliver, answerQuestion } = makeMonitor();
    recordSlackPendingQuestion({
      requestId: "req-1",
      teamId: "T1",
      channelId: "C1",
      rootTs: "100.1",
      slackUserId: "U1",
      relayUserId: OWNER,
      threadId: "thread-1",
      botId: "bot-1",
      question: "Ship today?",
    });
    await started(monitor);
    await monitor.handleEnvelope(envelope({ type: "message", user: "U2", text: "<@UBOT> yes" }));
    monitor.stop();

    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
    expect(answerQuestion).not.toHaveBeenCalled();
    expect(readSlackPendingQuestion("req-1")?.state).toBe("pending");
  });

  it("refuses an expired question and posts a closed notice", async () => {
    ownThread();
    const { monitor, deliver, answerQuestion, postMessage } = makeMonitor();
    recordSlackPendingQuestion({
      requestId: "req-1",
      teamId: "T1",
      channelId: "C1",
      rootTs: "100.1",
      slackUserId: "U1",
      relayUserId: OWNER,
      threadId: "thread-1",
      botId: "bot-1",
      question: "Ship today?",
      now: Date.now() - SLACK_PENDING_TTL_MS - 1_000,
    });
    await started(monitor);
    await monitor.handleEnvelope(envelope({ type: "message", text: "yes" }));

    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({
      text: expect.stringContaining("no longer open"),
    })));
    monitor.stop();
    expect(answerQuestion).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
    expect(readSlackPendingQuestion("req-1")?.state).toBe("expired");
    await vi.waitFor(() => expect(readSlackInbox("T1:C1:100.1")?.state).toBe("ignored"));
  });

  it("refuses a reply after the question was already consumed", async () => {
    ownThread();
    const { monitor, deliver, answerQuestion, postMessage } = makeMonitor();
    recordSlackPendingQuestion({
      requestId: "req-1",
      teamId: "T1",
      channelId: "C1",
      rootTs: "100.1",
      slackUserId: "U1",
      relayUserId: OWNER,
      threadId: "thread-1",
      botId: "bot-1",
      question: "Ship today?",
    });
    expect(consumeSlackPendingQuestion({
      teamId: "T1",
      channelId: "C1",
      rootTs: "100.1",
      slackUserId: "U1",
      relayUserId: OWNER,
    }).kind).toBe("consumed");

    await started(monitor);
    await monitor.handleEnvelope(envelope({ type: "message", text: "yes" }));

    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({
      text: expect.stringContaining("no longer open"),
    })));
    monitor.stop();
    expect(answerQuestion).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
  });

  it("treats a reply during a permission card as an ordinary follow-up", async () => {
    ownThread();
    const { monitor, deliver, answerQuestion } = makeMonitor();
    await started(monitor);
    await monitor.handleEnvelope(envelope({ type: "message", text: "yes go ahead" }));
    monitor.stop();

    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
    expect(answerQuestion).not.toHaveBeenCalled();
  });

  it("ignores a non-owner untagged message as human-to-human", async () => {
    ownThread();
    const { monitor, deliver } = makeMonitor();
    await started(monitor);
    await monitor.handleEnvelope(envelope({ type: "message", user: "U2", text: "I think the other number is right" }));
    monitor.stop();

    expect(deliver).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(readSlackInbox("T1:C1:100.1")?.state).toBe("ignored"));
    expect(readSlackInbox("T1:C1:100.1")?.reason).toBe("not_thread_owner");
  });

  it("lets a non-owner start a separate conversation only by mentioning Relay", async () => {
    ownThread();
    const { monitor, deliver } = makeMonitor();
    await started(monitor);
    await monitor.handleEnvelope(envelope({ type: "message", user: "U2", text: "<@UBOT> make this a three-month report" }));
    monitor.stop();

    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
    expect(deliver.mock.calls[0]?.[0]).toMatchObject({
      text: "make this a three-month report",
      identity: { relayUserId: OTHER },
    });
    expect(readSlackThreadOwner("T1", "C1", "100.1")).toMatchObject({ slackUserId: "U1", relayUserId: OWNER });
  });

  it("ignores the owner's human-to-human mention unless Relay is also mentioned", async () => {
    ownThread();
    const { monitor, deliver } = makeMonitor();
    await started(monitor);
    await monitor.handleEnvelope(envelope({ type: "message", text: "<@U2> can you check this?" }));
    expect(deliver).not.toHaveBeenCalled();

    await monitor.handleEnvelope(envelope({ type: "message", ts: "101.1", text: "<@UBOT> <@U2> check this" }));
    monitor.stop();

    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
    expect(deliver.mock.calls[0]?.[0].text).toBe("<@U2> check this");
  });

  it("does not repeat Slack thread history when the Relay conversation exists", async () => {
    ownThread();
    const replies = vi.fn(async () => ({
      ok: true as const,
      messages: [{ ts: "101.0", user: "U2", text: "human one" }],
    }));
    const { monitor, deliver, hasConversation } = makeMonitor({
      replies,
      hasConversation: () => true,
    });
    await started(monitor);
    await monitor.handleEnvelope(envelope({
      type: "message",
      thread_ts: "100.1",
      ts: "200.0",
      text: "continue the work",
    }));
    monitor.stop();

    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
    expect(deliver.mock.calls[0]?.[0].context).toEqual([]);
    expect(hasConversation).toHaveBeenCalledWith(expect.objectContaining({
      event: expect.objectContaining({ teamId: "T1", channelId: "C1", rootTs: "100.1" }),
      identity: expect.objectContaining({ relayUserId: OWNER }),
    }));
    expect(replies).not.toHaveBeenCalled();
  });

  it("includes a bot thread root and recent replies on the first mention in the thread", async () => {
    const replies = vi.fn(async () => ({
      ok: true as const,
      messages: [
        { ts: "100.1", bot_id: "B1", subtype: "bot_message", text: "LinkedIn report for the founder list" },
        { ts: "110.0", user: "U1", text: "human one" },
        { ts: "120.0", subtype: "channel_join", text: "joined the channel" },
        { ts: "130.0", bot_id: "B1", subtype: "bot_message", text: "report attachment" },
        { ts: "140.0", user: "U1", text: "human two" },
        { ts: "145.0", bot_id: "B2", subtype: "bot_message", text: "New signup: Ada Lovelace" },
        { ts: "150.0", user: "U1", text: "human three" },
        { ts: "200.0", user: "U1", text: "<@UBOT> education?" },
      ],
    }));
    const { monitor, deliver } = makeMonitor({ replies });
    await started(monitor);
    await monitor.handleEnvelope(envelope({
      type: "message",
      thread_ts: "100.1",
      ts: "200.0",
      text: "<@UBOT> education?",
    }));
    monitor.stop();

    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
    const context = deliver.mock.calls[0]?.[0].context ?? [];
    expect(context.map((message) => message.text)).toEqual([
      "LinkedIn report for the founder list",
      "human two",
      "New signup: Ada Lovelace",
      "human three",
    ]);
    expect(replies).toHaveBeenCalledWith(expect.objectContaining({
      channel: "C1",
      ts: "100.1",
      latest: "200.0",
    }));
  });

  it("uses the human thread root for a bare mention in an old untagged thread", async () => {
    const replies = vi.fn(async () => ({
      ok: true as const,
      messages: [
        { ts: "100.1", user: "U1", text: "ask me a random question" },
        { ts: "200.0", user: "U1", text: "<@UBOT>?" },
      ],
    }));
    const { monitor, deliver } = makeMonitor({ replies });
    await started(monitor);
    await monitor.handleEnvelope(envelope({
      type: "message",
      thread_ts: "100.1",
      ts: "200.0",
      text: "<@UBOT>?",
    }));
    monitor.stop();

    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
    expect(deliver.mock.calls[0]?.[0].context.map((message) => message.text))
      .toEqual(["ask me a random question"]);
  });

  it("gives a guest the Slack thread root without the owner's Relay session", async () => {
    ownThread();
    const replies = vi.fn(async () => ({
      ok: true as const,
      messages: [
        { ts: "100.1", user: "U1", text: "the owner's question" },
        { ts: "110.0", user: "U2", text: "a guest's follow-up" },
      ],
    }));
    const { monitor, deliver, hasConversation } = makeMonitor({ replies });
    await started(monitor);
    await monitor.handleEnvelope(envelope({
      type: "message",
      user: "U2",
      thread_ts: "100.1",
      ts: "200.0",
      text: "<@UBOT> what does this mean?",
    }));
    monitor.stop();

    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
    expect(deliver.mock.calls[0]?.[0].identity).toMatchObject({ relayUserId: OTHER });
    expect(deliver.mock.calls[0]?.[0].context.map((message) => message.text))
      .toEqual(["the owner's question", "a guest's follow-up"]);
    expect(hasConversation).toHaveBeenCalledWith(expect.objectContaining({
      identity: expect.objectContaining({ relayUserId: OTHER }),
    }));
  });

  it("keeps the root plus three recent messages even when the root is among them", async () => {
    const replies = vi.fn(async () => ({
      ok: true as const,
      messages: [
        { ts: "100.1", user: "U1", text: "root" },
        { ts: "110.0", user: "U1", text: "reply one" },
        { ts: "120.0", user: "U1", text: "reply two" },
        { ts: "130.0", user: "U1", text: "reply three" },
        { ts: "140.0", user: "U1", text: "reply four" },
      ],
    }));
    const { monitor, deliver } = makeMonitor({ replies });
    await started(monitor);
    await monitor.handleEnvelope(envelope({
      type: "message",
      thread_ts: "100.1",
      ts: "200.0",
      text: "<@UBOT> continue",
    }));
    monitor.stop();

    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
    expect(deliver.mock.calls[0]?.[0].context.map((message) => message.text))
      .toEqual(["root", "reply two", "reply three", "reply four"]);
  });

  it("caps a large thread payload while preserving the root", async () => {
    const replies = vi.fn(async () => ({
      ok: true as const,
      messages: [
        { ts: "100.1", bot_id: "B1", text: "root ".repeat(10_000) },
        { ts: "110.0", user: "U1", text: "recent ".repeat(10_000) },
      ],
    }));
    const { monitor, deliver } = makeMonitor({ replies });
    await started(monitor);
    await monitor.handleEnvelope(envelope({
      type: "message",
      thread_ts: "100.1",
      ts: "200.0",
      text: "<@UBOT> summarize",
    }));
    monitor.stop();

    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
    const context = deliver.mock.calls[0]?.[0].context ?? [];
    expect(context[0]?.text.startsWith("root ")).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(context), "utf8")).toBeLessThanOrEqual(32 * 1024);
  });

  it("backfills a top-level mention with the three channel messages above it", async () => {
    const { monitor, deliver } = makeMonitor({
      history: async () => ({
        ok: true as const,
        messages: [
          { ts: "299.0", user: "U1", files: [{ name: "dune-poster.jpg" }] },
          { ts: "298.0", user: "U2", text: "human context" },
          { ts: "297.0", user: "UBOT", text: "Relay bot context" },
          { ts: "296.0", user: "U1", text: "older own message" },
        ],
      }),
    });
    await started(monitor);
    await monitor.handleEnvelope(envelope({
      type: "app_mention",
      ts: "300.0",
      text: "<@UBOT> you got my last message?",
    }));
    monitor.stop();

    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
    const context = deliver.mock.calls[0]?.[0].context ?? [];
    expect(context.map((message) => message.text)).toEqual([
      "Relay bot context",
      "human context",
      "",
    ]);
    expect(context.at(-1)?.files).toEqual(["dune-poster.jpg"]);
  });

  it("includes previous Relay thread replies in top-level context", async () => {
    const { monitor, deliver } = makeMonitor({
      history: async () => ({
        ok: true as const,
        messages: [
          { ts: "299.0", user: "U1", text: "can you do my nvidia req", reply_count: 1, latest_reply: "299.2" },
        ],
      }),
      replies: async () => ({
        ok: true as const,
        messages: [
          { ts: "299.0", user: "U1", text: "can you do my nvidia req" },
          { ts: "299.2", user: "UBOT", bot_id: "B1", text: "NVIDIA report attached" },
        ],
      }),
    });
    await started(monitor);
    await monitor.handleEnvelope(envelope({
      type: "app_mention",
      ts: "300.0",
      text: "<@UBOT> you got it bro?",
    }));
    monitor.stop();

    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
    const context = deliver.mock.calls[0]?.[0].context ?? [];
    expect(context.map((message) => message.text)).toEqual([
      "can you do my nvidia req",
      "NVIDIA report attached",
    ]);
    expect(context[1]?.replyToTs).toBe("299.0");
  });

  it("flattens an app message's blocks and attachments into context", async () => {
    const { monitor, deliver } = makeMonitor({
      history: async () => ({
        ok: true as const,
        messages: [{
          ts: "299.0",
          user: "U9",
          bot_id: "B1",
          text: ":tada: New membership application: Ian Rowan",
          blocks: [
            { type: "header", text: { type: "plain_text", text: "New membership application" } },
            { type: "section", text: { type: "mrkdwn", text: "*Ian Rowan*\n:rocket: Founder at *Cloud10*" } },
            {
              type: "section",
              fields: [
                { type: "mrkdwn", text: ":e-mail: *Email*\nian@cloudten.app" },
                { type: "mrkdwn", text: ":round_pushpin: *Location*\nPortland, OR" },
              ],
            },
            {
              type: "rich_text",
              elements: [{
                type: "rich_text_section",
                elements: [
                  { type: "text", text: "Website: " },
                  { type: "link", url: "https://cloudten.app", text: "Cloud10" },
                ],
              }],
            },
          ],
          attachments: [{ pretext: "Membership", title: "Details", text: "AI-powered overbed lamp" }],
        }],
      }),
    });
    await started(monitor);
    await monitor.handleEnvelope(envelope({
      type: "app_mention",
      ts: "300.0",
      text: "<@UBOT> could you find a website for this company?",
    }));
    monitor.stop();

    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
    const context = deliver.mock.calls[0]?.[0].context ?? [];
    expect(context).toHaveLength(1);
    expect(context[0]?.text).toContain("Founder at *Cloud10*");
    expect(context[0]?.text).toContain("ian@cloudten.app");
    expect(context[0]?.text).toContain("Cloud10 (https://cloudten.app)");
    expect(context[0]?.text).toContain("AI-powered overbed lamp");
    expect(context[0]?.text).toContain("New membership application: Ian Rowan");
  });

  it("keeps a message whose only content is blocks", async () => {
    const { monitor, deliver } = makeMonitor({
      history: async () => ({
        ok: true as const,
        messages: [{
          ts: "299.0",
          bot_id: "B1",
          blocks: [{ type: "section", text: { type: "mrkdwn", text: "Founder at *Cloud10*" } }],
        }],
      }),
    });
    await started(monitor);
    await monitor.handleEnvelope(envelope({ type: "app_mention", ts: "300.0", text: "<@UBOT> this company?" }));
    monitor.stop();

    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
    const context = deliver.mock.calls[0]?.[0].context ?? [];
    expect(context.map((message) => message.text)).toEqual(["Founder at *Cloud10*"]);
  });

  it("skips link unfurls that would repeat the message", async () => {
    const { monitor, deliver } = makeMonitor({
      history: async () => ({
        ok: true as const,
        messages: [{
          ts: "299.0",
          user: "U1",
          text: "https://cloudten.app",
          attachments: [{
            is_msg_unfurl: true,
            from_url: "https://cloudten.app",
            original_url: "https://cloudten.app",
            title: "Cloud10",
          }],
        }],
      }),
    });
    await started(monitor);
    await monitor.handleEnvelope(envelope({ type: "app_mention", ts: "300.0", text: "<@UBOT> this one?" }));
    monitor.stop();

    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
    const context = deliver.mock.calls[0]?.[0].context ?? [];
    expect(context.map((message) => message.text)).toEqual(["https://cloudten.app"]);
  });

  describe("slackContextTime", () => {
    const now = new Date(2026, 11, 6, 12, 0, 0).getTime();
    const at = (year: number, month: number, day: number, hour: number, minute: number) =>
      String(new Date(year, month, day, hour, minute, 0).getTime() / 1_000);

    it("shows only the clock for today", () => {
      expect(slackContextTime(at(2026, 11, 6, 9, 5), now)).toBe("9:05 AM");
    });

    it("adds the date for an earlier day", () => {
      expect(slackContextTime(at(2026, 11, 3, 20, 27), now)).toBe("Dec 3, 8:27 PM");
    });

    it("adds the year when it is not this year", () => {
      expect(slackContextTime(at(2025, 11, 3, 20, 27), now)).toBe("Dec 3, 2025, 8:27 PM");
    });
  });

  it("accepts a DM without a mention and stays out of channel allowlists", async () => {
    const { monitor, deliver } = makeMonitor();
    await started(monitor);
    await monitor.handleEnvelope(envelope({
      type: "message",
      channel: "D1",
      channel_type: "im",
      text: "hello from a DM",
    }));
    monitor.stop();

    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
    expect(deliver.mock.calls[0]?.[0]).toMatchObject({
      text: "hello from a DM",
      event: { direct: true, rootTs: "D1", channelId: "D1" },
    });
  });

  it("sends the standard authentication notice to an unknown DM user", async () => {
    const { monitor, deliver, postMessage } = makeMonitor({
      lookupMember: async () => ({ kind: "not_member" }),
    });
    await started(monitor);
    await monitor.handleEnvelope(envelope({
      type: "message",
      channel: "D1",
      channel_type: "im",
      text: "hello",
    }));

    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({
      channel: "D1",
      text: expect.stringContaining("isn’t linked to a Relay account"),
    })));
    monitor.stop();
    expect(deliver).not.toHaveBeenCalled();
    expect(readSlackInbox("T1:D1:100.1")?.state).toBe("ignored");
  });

  it("sends the authentication notice when a channel mention arrives as a message event", async () => {
    const { monitor, deliver, postMessage } = makeMonitor({
      lookupMember: async () => ({ kind: "not_member" }),
    });
    await started(monitor);
    await monitor.handleEnvelope(envelope({
      type: "message",
      text: "<@UBOT> start deep research on this company",
    }, "EvMessage", "env-1"));

    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({
      channel: "C1",
      text: expect.stringContaining("isn’t linked to a Relay account"),
    })));
    monitor.stop();
    expect(deliver).not.toHaveBeenCalled();
    expect(readSlackInbox("T1:C1:100.1")).toMatchObject({ state: "ignored", reason: "not_linked" });
  });

  it("deduplicates app_mention and message variants of one Slack message", async () => {
    const { monitor, deliver } = makeMonitor();
    await started(monitor);
    await monitor.handleEnvelope(envelope({}, "EvMention", "env-1"));
    await monitor.handleEnvelope(envelope({ type: "message" }, "EvMessage", "env-2"));
    monitor.stop();

    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
    expect(readSlackInbox("T1:C1:100.1")).toMatchObject({
      state: "completed",
      eventIds: ["EvMention", "EvMessage"],
    });
  });

  it("delivers one turn for a duplicate Slack event", async () => {
    const { monitor, deliver } = makeMonitor();
    await started(monitor);
    await monitor.handleEnvelope(envelope({}, "Ev1", "env-1"));
    await monitor.handleEnvelope(envelope({}, "Ev1", "env-1"));
    await monitor.handleEnvelope(envelope({}, "Ev1", "env-2"));
    monitor.stop();

    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
    expect(readSlackInbox("T1:C1:100.1")?.eventIds).toEqual(["Ev1"]);
  });
});

describe("Slack proposal clicks", () => {
  beforeEach(() => {
    closeMessageDb();
    rmSync(DATA_DIR, { recursive: true, force: true });
  });

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("acks the click first, then claims and retires the card", async () => {
    const { monitor, acks, resolveProposal, update } = makeMonitor();
    await started(monitor);
    await monitor.handleEnvelope(actionEnvelope());
    monitor.stop();

    expect(acks).toEqual(["env-a"]);
    await vi.waitFor(() => expect(resolveProposal).toHaveBeenCalledTimes(1));
    expect(resolveProposal.mock.calls[0]?.[0]).toMatchObject({
      target: { kind: "research", requestId: "req-1", behavior: "allow" },
      action: { teamId: "T1", channelId: "C1", rootTs: "200.1", messageTs: "200.1" },
      identity: { relayUserId: OWNER, teamId: "T1", userId: "U1" },
    });

    await vi.waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    const edited = update.mock.calls[0]?.[0];
    expect(edited).toMatchObject({ channel: "C1", ts: "200.1" });
    expect(edited?.blocks?.some((block) => block.type === "actions")).toBe(false);
    expect(edited?.blocks?.at(-1)).toMatchObject({ type: "context", elements: [{ text: "Confirmed" }] });
  });

  it("refuses someone else's click without rewriting the shared card", async () => {
    const { monitor, resolveProposal, update, fetcher } = makeMonitor({
      resolveProposal: async () => ({ state: "forbidden", label: "Only the person who made this request can decide it." }),
    });
    await started(monitor);
    await monitor.handleEnvelope(actionEnvelope({ user: { id: "U2" } }));
    monitor.stop();

    await vi.waitFor(() => expect(resolveProposal).toHaveBeenCalledTimes(1));
    expect(update).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledWith(
      "https://hooks.slack.test/respond",
      expect.objectContaining({ method: "POST" }),
    ));
  });

  it("keeps one settled line when the same click is redelivered", async () => {
    let clicks = 0;
    const { monitor, update } = makeMonitor({
      resolveProposal: async () => {
        clicks += 1;
        return { state: "resolved", label: clicks === 1 ? "Confirmed" : "Already confirmed" };
      },
    });
    await started(monitor);
    await monitor.handleEnvelope(actionEnvelope());
    await monitor.handleEnvelope(actionEnvelope());
    monitor.stop();

    await vi.waitFor(() => expect(update).toHaveBeenCalledTimes(2));
    for (const [edited] of update.mock.calls) {
      const contexts = edited.blocks?.filter((block) => block.type === "context") ?? [];
      expect(contexts).toHaveLength(1);
      expect(edited.blocks?.some((block) => block.type === "actions")).toBe(false);
    }
  });

  it("never fails a decision because the card could not be edited", async () => {
    const { monitor, resolveProposal, update } = makeMonitor({
      update: async () => { throw new Error("chat.update failed"); },
    });
    await started(monitor);
    await expect(monitor.handleEnvelope(actionEnvelope())).resolves.toBeUndefined();
    monitor.stop();

    await vi.waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(resolveProposal).toHaveBeenCalledTimes(1);
  });

  it("settles a card whose message payload is unusable", async () => {
    const { monitor, update } = makeMonitor();
    await started(monitor);
    await monitor.handleEnvelope(actionEnvelope({ message: { text: "Confirm deep research", blocks: "not-blocks" } }));
    monitor.stop();

    await vi.waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    const edited = update.mock.calls[0]?.[0];
    expect(edited?.blocks?.[0]).toMatchObject({ type: "section" });
    expect(edited?.blocks?.at(-1)).toMatchObject({ type: "context", elements: [{ text: "Confirmed" }] });
  });

  it("ignores a button that is not one of ours", async () => {
    const { monitor, acks, resolveProposal } = makeMonitor();
    await started(monitor);
    await monitor.handleEnvelope(actionEnvelope({
      actions: [{ action_id: "relay.proposal.confirm", value: "v9|allow|research|req-1" }],
    }));
    monitor.stop();

    expect(acks).toEqual(["env-a"]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(resolveProposal).not.toHaveBeenCalled();
  });

  it("ignores clicks in a channel that is not allowlisted", async () => {
    const { monitor, acks, resolveProposal } = makeMonitor({ config: config({ channelIds: new Set() }) });
    await started(monitor);
    await monitor.handleEnvelope(actionEnvelope());
    monitor.stop();

    expect(acks).toEqual(["env-a"]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(resolveProposal).not.toHaveBeenCalled();
  });
});

describe("Slack question clicks", () => {
  beforeEach(() => {
    closeMessageDb();
    rmSync(DATA_DIR, { recursive: true, force: true });
  });

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function pendingQuestion(now?: number) {
    return recordSlackPendingQuestion({
      requestId: "q-1",
      teamId: "T1",
      channelId: "C1",
      rootTs: "200.1",
      slackUserId: "U1",
      relayUserId: OWNER,
      threadId: "thread-1",
      botId: "bot-1",
      question: "Send this draft as it is?",
      choices: ["Send as is", "Change something"],
      ...(now !== undefined ? { now } : {}),
    });
  }

  function choiceEnvelope(index: number, user = "U1"): SlackSocketEnvelope {
    return actionEnvelope(
      { user: { id: user } },
      {},
      { action_id: `relay.question.${index}`, value: `v1|question|q-1|${index}` },
    );
  }

  it("answers with the chosen label and retires the card", async () => {
    pendingQuestion();
    const { monitor, acks, answerQuestion, update } = makeMonitor();
    await started(monitor);
    await monitor.handleEnvelope(choiceEnvelope(0));
    monitor.stop();

    expect(acks).toEqual(["env-a"]);
    await vi.waitFor(() => expect(answerQuestion).toHaveBeenCalledTimes(1));
    expect(answerQuestion.mock.calls[0]?.[0]).toMatchObject({
      text: "Send as is",
      identity: { relayUserId: OWNER },
    });

    await vi.waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(update.mock.calls[0]?.[0].blocks?.at(-1))
      .toMatchObject({ type: "context", elements: [{ text: "Answered: Send as is" }] });
    expect(readSlackPendingQuestion("q-1")?.state).toBe("consumed");
  });

  it("answers only once when two clicks race", async () => {
    pendingQuestion();
    const { monitor, answerQuestion, update, fetcher } = makeMonitor();
    await started(monitor);
    await monitor.handleEnvelope(choiceEnvelope(0));
    await monitor.handleEnvelope(choiceEnvelope(1));
    monitor.stop();

    // Exactly one click claims the receipt; the other is told so in private,
    // so it can never overwrite the winner's settled card.
    await vi.waitFor(() => expect(answerQuestion).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(update.mock.calls[0]?.[0].blocks?.at(-1)?.elements).toEqual([
      { type: "mrkdwn", text: `Answered: ${answerQuestion.mock.calls[0]?.[0].text}` },
    ]);
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
  });

  it("refuses someone else's click without answering", async () => {
    pendingQuestion();
    const { monitor, answerQuestion, update, fetcher } = makeMonitor();
    await started(monitor);
    await monitor.handleEnvelope(choiceEnvelope(0, "U2"));
    monitor.stop();

    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    expect(answerQuestion).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it("refuses a click after the question expired", async () => {
    pendingQuestion(1_000);
    const now = () => 1_000 + SLACK_PENDING_TTL_MS + 1;
    const { monitor, answerQuestion, update, fetcher } = makeMonitor({ now });
    await started(monitor);
    await monitor.handleEnvelope(choiceEnvelope(0));
    monitor.stop();

    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    expect(answerQuestion).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it("posts a question with one button per choice", async () => {
    const { monitor, postMessage } = makeMonitor();
    await started(monitor);
    await monitor.notifyQuestion({
      requestId: "q-1",
      origin: { teamId: "T1", channelId: "C1", rootTs: "100.1", requestTs: "100.1", userId: OWNER, email: "bob@example.test", slackUserId: "U1" },
      question: "Send this draft as it is?",
      choices: ["Send as is", "Change something"],
    });
    monitor.stop();

    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledTimes(1));
    const sent = postMessage.mock.calls[0]?.[0];
    expect(sent?.blocks).toHaveLength(3);
    const actions = sent?.blocks?.[1] as { elements: Array<{ action_id: string }> };
    expect(actions.elements.map((element) => element.action_id))
      .toEqual(["relay.question.0", "relay.question.1"]);
  });
});
