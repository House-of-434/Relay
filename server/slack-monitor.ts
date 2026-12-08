import { Buffer } from "node:buffer";

import { ATTACHMENTS_DIR } from "./attachments.ts";
import type { SlackConfig } from "./slack-config.ts";
import { createSlackApi, SlackSocketMode, type SlackApi, type SlackSocketEnvelope } from "./slack-client.ts";
import { parseSlackEnvelope, stripSlackMention, type SlackInboundEvent, type SlackInteractiveAction } from "./slack-events.ts";
import {
  claimSlackInbox,
  completeSlackInbox,
  failSlackInbox,
  persistSlackEvent,
  type SlackInboxRow,
} from "./slack-inbox.ts";
import {
  SlackIdentityStore,
  type SlackIdentity,
  type SlackIdentityResolution,
  type SlackMemberLookup,
} from "./slack-identities.ts";
import { chunkSlackText, toSlackMarkdown } from "./slack-markdown.ts";
import { extractOpenUIBlocks, renderSlackCard } from "./slack-openui.ts";
import {
  drainSlackOutbox,
  enqueueSlackOutbox,
  settleSlackOutboundAttachments,
  type SlackDeliverableMessage,
} from "./slack-outbox.ts";
import {
  consumeSlackPendingQuestion,
  readSlackPendingQuestion,
  slackPendingForConversation,
  type SlackPendingQuestion,
} from "./slack-pending.ts";
import { downloadSlackAttachments, type SlackInputAttachment } from "./slack-attachments.ts";
import { readSlackThreadOwner, type SlackOrigin } from "./slack-routed.ts";
import {
  parseProposalAction,
  renderProposalCard,
  type ProposalTarget,
} from "./slack-proposal-card.ts";
import { renderQuestionCard, parseQuestionAction, type QuestionTarget } from "./slack-question-card.ts";
import { settleCardBlocks } from "./slack-card-blocks.ts";
import type { ProposalCardView } from "../shared/proposal-card.ts";
import type { SlackProposalOutcome } from "./slack-proposal-resolve.ts";

export interface SlackThreadContextMessage {
  userId: string;
  text: string;
  ts: string;
  files?: string[];
  /** Set on a thread reply, to render it under its parent request. */
  replyToTs?: string;
}

export interface SlackMonitorDeps {
  config: SlackConfig;
  appToken: string;
  api: SlackApi;
  identities: SlackIdentityStore;
  lookupMember: (email: string) => Promise<SlackMemberLookup>;
  hasConversation: (input: {
    event: SlackInboundEvent;
    identity: SlackIdentity;
  }) => boolean | Promise<boolean>;
  deliver: (input: {
    event: SlackInboundEvent;
    identity: SlackIdentity;
    text: string;
    attachments: SlackInputAttachment[];
    context: SlackThreadContextMessage[];
  }) => Promise<boolean>;
  answerQuestion?: (input: {
    pending: SlackPendingQuestion;
    identity: SlackIdentity;
    text: string;
  }) => Promise<"answered" | "unavailable">;
  /** Resolve a clicked proposal card. Must claim before it yields; see
   * slack-proposal-resolve.ts. */
  resolveProposal?: (input: {
    action: SlackInteractiveAction;
    target: ProposalTarget;
    identity: SlackIdentity;
  }) => Promise<SlackProposalOutcome>;
  relayUrl?: string;
  attachmentsDir?: string;
  now?: () => number;
  log?: (event: Record<string, unknown>) => void;
  fetcher?: typeof fetch;
  socket?: SlackSocketMode;
}

const AUTH_NOTICE_FALLBACK = "This Slack account isn’t linked to a Relay account. Ask a Relay admin to link it.";
const ATTACHMENT_FAILURE_NOTICE = "Relay couldn’t use one or more attachments, so it didn’t send this message. Try again with a supported file under 25 MB.";
const STALE_QUESTION_NOTICE = "That question is no longer open. Reply in Relay if you still need help.";
const STALE_REPLY_GRACE_MS = 30_000;
const SLACK_CONTEXT_LIMIT = 3;
const SLACK_CONTEXT_MAX_BYTES = 32 * 1024;
const SLACK_CONTEXT_BUDGET = SLACK_CONTEXT_MAX_BYTES - 256;
const SLACK_CONTEXT_TRUNCATED = "\n[truncated]";

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 200);
}

function contextMessageBytes(message: SlackThreadContextMessage): number {
  return Buffer.byteLength(JSON.stringify(message), "utf8");
}

function truncateContextText(text: string, maxBytes: number): string {
  const markerBytes = Buffer.byteLength(SLACK_CONTEXT_TRUNCATED, "utf8");
  if (maxBytes <= markerBytes) return "";
  const bytes = Buffer.from(text, "utf8").subarray(0, maxBytes - markerBytes);
  return `${bytes.toString("utf8")}${SLACK_CONTEXT_TRUNCATED}`;
}

/** Keep the most recent context under the wire budget. Thread context keeps
 * its root even when the cap forces the recent tail to shrink. */
function capSlackContext(
  messages: SlackThreadContextMessage[],
  preserveFirst = false,
): SlackThreadContextMessage[] {
  if (messages.length === 0) return messages;
  if (messages.reduce((total, message) => total + contextMessageBytes(message), 0) <= SLACK_CONTEXT_BUDGET) {
    return messages;
  }

  const first = preserveFirst ? messages[0] : undefined;
  const rest = preserveFirst ? messages.slice(1) : messages;
  const selected: SlackThreadContextMessage[] = [];
  let used = 0;

  if (first) {
    const size = contextMessageBytes(first);
    if (size <= SLACK_CONTEXT_BUDGET) {
      selected.push(first);
      used = size;
    } else {
      const overhead = size - Buffer.byteLength(first.text, "utf8");
      selected.push({
        ...first,
        text: truncateContextText(first.text, SLACK_CONTEXT_BUDGET - overhead),
      });
      used = SLACK_CONTEXT_BUDGET;
    }
  }

  for (let index = rest.length - 1; index >= 0; index -= 1) {
    const message = rest[index]!;
    const size = contextMessageBytes(message);
    if (used + size <= SLACK_CONTEXT_BUDGET) {
      selected.push(message);
      used += size;
      continue;
    }
    if (selected.length === (first ? 1 : 0)) {
      const overhead = size - Buffer.byteLength(message.text, "utf8");
      const budget = SLACK_CONTEXT_BUDGET - used - overhead;
      if (budget > Buffer.byteLength(SLACK_CONTEXT_TRUNCATED, "utf8")) {
        selected.push({ ...message, text: truncateContextText(message.text, budget) });
      }
    }
    break;
  }

  return selected.sort((a, b) => Number(a.ts) - Number(b.ts));
}

/** Render a Slack message time for prompt context. A bare clock makes a
 * message from days ago look like it arrived moments before the request. */
export function slackContextTime(ts: string, now = Date.now()): string {
  const seconds = Number(ts);
  if (!Number.isFinite(seconds) || seconds <= 0) return ts;
  const date = new Date(seconds * 1_000);
  const time = date.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  const today = new Date(now);
  if (
    date.getFullYear() === today.getFullYear() &&
    date.getMonth() === today.getMonth() &&
    date.getDate() === today.getDate()
  ) return time;
  const options: Intl.DateTimeFormatOptions = { month: "short", day: "numeric" };
  if (date.getFullYear() !== today.getFullYear()) options.year = "numeric";
  return `${date.toLocaleDateString("en-US", options)}, ${time}`;
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function trimmedString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

/** Slack text is either a plain string or a `{ type, text }` object. */
function slackText(value: unknown): string | undefined {
  if (typeof value === "string") return trimmedString(value);
  const record = objectValue(value);
  return record ? trimmedString(record.text) : undefined;
}

function slackFieldsText(fields: unknown): string[] {
  if (!Array.isArray(fields)) return [];
  return fields.flatMap((entry) => {
    const field = objectValue(entry);
    if (!field) return [];
    const text = slackText(field.text);
    if (text) return [text];
    const title = trimmedString(field.title);
    const value = trimmedString(field.value);
    if (!title && !value) return [];
    return [[title, value].filter(Boolean).join(": ")];
  });
}

/** Walk a rich_text element tree and keep its visible words and links. */
function richTextWords(elements: unknown): string[] {
  if (!Array.isArray(elements)) return [];
  return elements.flatMap((entry) => {
    const element = objectValue(entry);
    if (!element) return [];
    const type = typeof element.type === "string" ? element.type : "";
    if (type === "text") {
      const text = trimmedString(element.text);
      return text ? [text] : [];
    }
    if (type === "link") {
      const url = trimmedString(element.url);
      const label = trimmedString(element.text) ?? url;
      if (!label) return [];
      return url && url !== label ? [`${label} (${url})`] : [label];
    }
    if (type === "emoji") {
      const name = trimmedString(element.name);
      return name ? [`:${name}:`] : [];
    }
    if (type === "user") {
      const id = trimmedString(element.user_id);
      return id ? [`<@${id}>`] : [];
    }
    if (type === "channel") {
      const id = trimmedString(element.channel_id);
      return id ? [`<#${id}>`] : [];
    }
    return richTextWords(element.elements);
  });
}

function slackBlockLines(value: unknown): string[] {
  const block = objectValue(value);
  if (!block) return [];
  const type = typeof block.type === "string" ? block.type : "";
  if (type === "section" || type === "header") {
    return [slackText(block.text), ...slackFieldsText(block.fields)]
      .filter((line): line is string => Boolean(line));
  }
  if (type === "context") {
    return (Array.isArray(block.elements) ? block.elements : []).flatMap((entry) => {
      const element = objectValue(entry);
      if (!element) return [];
      return [slackText(element), trimmedString(element.alt_text)]
        .filter((line): line is string => Boolean(line));
    });
  }
  if (type === "rich_text") {
    const text = richTextWords(block.elements).join(" ");
    return text ? [text] : [];
  }
  if (type === "markdown") {
    return [slackText(block.text)].filter((line): line is string => Boolean(line));
  }
  if (type === "image") {
    const alt = trimmedString(block.alt_text);
    return alt ? [alt] : [];
  }
  return [];
}

function slackAttachmentLines(value: unknown): string[] {
  const attachment = objectValue(value);
  if (!attachment) return [];
  // URL unfurls repeat a link preview the message already carries.
  if (attachment.is_msg_unfurl === true) return [];
  if (typeof attachment.from_url === "string" && typeof attachment.original_url === "string") return [];
  return [
    trimmedString(attachment.pretext),
    trimmedString(attachment.title),
    trimmedString(attachment.text),
    ...slackFieldsText(attachment.fields),
  ].filter((line): line is string => Boolean(line));
}

/** App and integration messages keep their substance in `blocks` (or legacy
 * `attachments`); `text` is often only the notification fallback. Flatten all
 * three so the model sees what the person saw. */
function slackMessageContent(message: Record<string, unknown>): string {
  const parts = [trimmedString(message.text) ?? ""];
  if (Array.isArray(message.blocks)) {
    for (const block of message.blocks) parts.push(...slackBlockLines(block));
  }
  if (Array.isArray(message.attachments)) {
    for (const attachment of message.attachments) parts.push(...slackAttachmentLines(attachment));
  }
  const seen = new Set<string>();
  return parts
    .flatMap((part) => part.split("\n"))
    .map((line) => line.trim())
    .filter((line) => {
      if (!line || seen.has(line)) return false;
      seen.add(line);
      return true;
    })
    .join("\n");
}

export class SlackMonitor {
  private readonly deps: SlackMonitorDeps;
  private readonly socket: SlackSocketMode;
  private readonly log: (event: Record<string, unknown>) => void;
  private readonly now: () => number;
  private readonly attachmentsDir: string;
  private readonly fetcher: typeof fetch;
  private timer: ReturnType<typeof setInterval> | null = null;
  private botUserId: string | undefined;
  private workspaceTeamId: string | undefined;
  private started = false;
  private stopping = false;
  private ready = false;
  private draining = false;

  constructor(deps: SlackMonitorDeps) {
    this.deps = deps;
    this.log = deps.log ?? (() => {});
    this.now = deps.now ?? Date.now;
    this.attachmentsDir = deps.attachmentsDir ?? ATTACHMENTS_DIR;
    this.fetcher = deps.fetcher ?? fetch;
    this.workspaceTeamId = deps.config.teamId;
    this.socket = deps.socket ?? new SlackSocketMode({
      appToken: deps.appToken,
      onEnvelope: (envelope) => {
        void this.handleEnvelope(envelope).catch((error) => {
          this.log({ event: "slack.envelope-failed", error: errorText(error) });
        });
      },
      onState: (state) => this.log({ event: "slack.socket.state", state }),
      log: this.log,
    });
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.stopping = false;
    this.ready = false;
    this.timer = setInterval(() => {
      void this.drain();
      void this.drainOutbox();
    }, 1_000);
    this.timer.unref?.();
    void this.startConnection();
  }

  stop(): void {
    this.started = false;
    this.stopping = true;
    this.ready = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.socket.stop();
  }

  async enqueueReply(input: {
    turnId: string;
    origin: SlackOrigin;
    text: string;
    attachments?: SlackDeliverableMessage["attachments"];
  }): Promise<void> {
    if (!this.conversationAllowed(input.origin.teamId, input.origin.channelId)) return;
    const { prose, programs } = extractOpenUIBlocks(input.text);
    const cards = programs.length > 0 ? await Promise.all(programs.map(renderSlackCard)) : [];
    const carded = programs.length > 0 && cards.every((card) => card !== null);
    if (programs.length > 0 && !carded) {
      this.log({ event: "slack.openui.failed", turnId: input.turnId, programs: programs.length });
    }

    const markdown = toSlackMarkdown(carded ? prose : input.text).trim();
    const chunks = markdown ? chunkSlackText(markdown) : [];
    for (let index = 0; index < chunks.length; index += 1) {
      enqueueSlackOutbox({
        kind: "reply",
        dedupeKey: `${input.turnId}:${String(index).padStart(4, "0")}`,
        teamId: input.origin.teamId,
        channelId: input.origin.channelId,
        rootTs: input.origin.rootTs,
        text: chunks[index]!,
        metadata: { event_type: "relay", event_payload: { turnId: input.turnId, chunk: index } },
      });
    }

    if (carded) {
      cards.forEach((card, index) => {
        if (!card) return;
        enqueueSlackOutbox({
          kind: "reply",
          dedupeKey: `${input.turnId}:c${String(index).padStart(4, "0")}`,
          teamId: input.origin.teamId,
          channelId: input.origin.channelId,
          rootTs: input.origin.rootTs,
          text: card.fallbackText,
          blocks: card.blocks,
          metadata: { event_type: "relay", event_payload: { turnId: input.turnId, kind: "card", index } },
        });
      });
    }

    if (input.attachments?.length) {
      const settled = settleSlackOutboundAttachments(
        [{ turnId: input.turnId, attachments: input.attachments }],
        input.turnId,
        this.attachmentsDir,
      );
      settled.attachments.forEach((attachment, index) => {
        enqueueSlackOutbox({
          kind: "attachment",
          dedupeKey: `${input.turnId}:a${String(index).padStart(4, "0")}:${attachment.hash.slice(0, 12)}`,
          teamId: input.origin.teamId,
          channelId: input.origin.channelId,
          rootTs: input.origin.rootTs,
          text: "",
          attachment,
          metadata: { event_type: "relay", event_payload: { turnId: input.turnId, kind: "attachment", index } },
        });
      });
      if (settled.omitted.length > 0) {
        this.log({
          event: "slack.attachments.omitted",
          turnId: input.turnId,
          names: settled.omitted,
        });
        await this.enqueueNotice({
          dedupeKey: `attachment-omitted:${input.turnId}`,
          origin: input.origin,
          text: `Relay couldn’t attach ${settled.omitted.join(", ")}. The rest of the reply is above.`,
        });
      }
      if (settled.duplicates.length > 0) {
        this.log({
          event: "slack.attachments.duplicates",
          turnId: input.turnId,
          duplicates: settled.duplicates,
        });
      }
    }
    await this.drainOutbox();
  }

  async notifyApproval(input: {
    requestId: string;
    origin: SlackOrigin;
    relayUrl: string | undefined;
  }): Promise<void> {
    const link = input.relayUrl ? ` Open Relay to decide: ${input.relayUrl}` : " Open Relay to decide.";
    await this.enqueueNotice({
      dedupeKey: `approval:${input.requestId}`,
      origin: input.origin,
      text: `Relay needs your approval before it can continue.${link}`,
      metadata: { event_type: "relay", event_payload: { requestId: input.requestId, kind: "approval" } },
    });
  }

  async notifyQuestion(input: {
    requestId: string;
    origin: SlackOrigin;
    question: string;
    choices?: string[];
  }): Promise<void> {
    const card = input.choices?.length
      ? renderQuestionCard({ requestId: input.requestId, question: input.question, choices: input.choices })
      : undefined;
    const text = card
      ? `${card.fallbackText}\n\nChoose one below, or reply in this thread.`
      : `Relay has a question for you:\n${input.question}${input.choices?.length ? `\n${input.choices.map((choice) => `- ${choice}`).join("\n")}` : ""}\n\nReply in this thread to answer.`;
    await this.enqueueNotice({
      dedupeKey: `question:${input.requestId}`,
      origin: input.origin,
      text,
      ...(card ? { blocks: card.blocks } : {}),
      metadata: { event_type: "relay", event_payload: { requestId: input.requestId, kind: "question" } },
    });
  }

  async notifyFailure(input: { turnId: string; origin: SlackOrigin }): Promise<void> {
    await this.enqueueNotice({
      dedupeKey: `failure:${input.turnId}`,
      origin: input.origin,
      text: "Relay could not finish this request. Open Relay for the full conversation.",
      metadata: { event_type: "relay", event_payload: { turnId: input.turnId, kind: "failure" } },
    });
  }

  /** Post a proposal card with live buttons. One row per kind + requestId, so
   * a patched card or a retried append can never post twice. */
  async notifyProposal(input: { view: ProposalCardView; origin: SlackOrigin }): Promise<void> {
    if (!this.conversationAllowed(input.origin.teamId, input.origin.channelId)) return;
    const card = renderProposalCard(input.view);
    await this.enqueueNotice({
      dedupeKey: `proposal:${input.view.kind}:${input.view.requestId}`,
      origin: input.origin,
      text: card.fallbackText,
      blocks: card.blocks,
      metadata: {
        event_type: "relay",
        event_payload: { requestId: input.view.requestId, kind: "proposal", proposal: input.view.kind },
      },
    });
  }

  private async enqueueNotice(input: {
    dedupeKey: string;
    origin: SlackOrigin;
    text: string;
    blocks?: Record<string, unknown>[];
    metadata?: Record<string, unknown>;
  }): Promise<void> {
    if (!this.conversationAllowed(input.origin.teamId, input.origin.channelId)) return;
    enqueueSlackOutbox({
      kind: "notice",
      dedupeKey: input.dedupeKey,
      teamId: input.origin.teamId,
      channelId: input.origin.channelId,
      rootTs: input.origin.rootTs,
      text: input.text,
      ...(input.blocks ? { blocks: input.blocks } : {}),
      ...(input.metadata ? { metadata: input.metadata } : {}),
    });
    await this.drainOutbox();
  }

  private async startConnection(): Promise<void> {
    try {
      const auth = await this.deps.api.authTest();
      this.botUserId = auth.user_id;
      if (this.deps.config.teamId && auth.team_id && auth.team_id !== this.deps.config.teamId) {
        this.log({
          event: "slack.disabled.team-mismatch",
          expected: this.deps.config.teamId,
          actual: auth.team_id,
        });
        this.ready = false;
        return;
      }
      this.workspaceTeamId = this.deps.config.teamId ?? auth.team_id;
      if (!this.workspaceTeamId) {
        this.log({ event: "slack.disabled.no-team" });
        this.ready = false;
        return;
      }
      if (!this.stopping) {
        this.ready = true;
        this.socket.start();
        void this.drain();
      }
    } catch (error) {
      this.log({ event: "slack.auth-failed", error: errorText(error) });
    }
  }

  async handleEnvelope(envelope: SlackSocketEnvelope): Promise<void> {
    return this.receive(envelope);
  }

  private async receive(envelope: SlackSocketEnvelope): Promise<void> {
    if (this.stopping) return;
    const parsed = parseSlackEnvelope(envelope, { botUserId: this.botUserId });

    if (parsed.kind === "action") {
      // Ack first: Slack gives three seconds and a decision is not a durable
      // inbox row. The handler is idempotent per proposal (the card is the
      // gate), so a redelivery is harmless.
      this.ack(envelope.envelope_id);
      void this.handleAction(parsed.action).catch((error) => {
        this.log({ event: "slack.action.failed", error: errorText(error) });
      });
      return;
    }

    if (parsed.kind === "event") {
      if (!this.workspaceAllowed(parsed.event.teamId)) {
        this.ack(envelope.envelope_id);
        return;
      }
      if (!this.conversationAllowed(parsed.event.teamId, parsed.event.channelId)) {
        this.persistIgnored(parsed.event, envelope.envelope_id, "channel_not_allowed");
        return;
      }
      try {
        persistSlackEvent({
          messageKey: `${parsed.event.teamId}:${parsed.event.channelId}:${parsed.event.ts}`,
          eventId: parsed.event.eventId,
          envelopeId: envelope.envelope_id,
          event: parsed.event,
        });
        this.ack(envelope.envelope_id);
        void this.drain();
      } catch (error) {
        this.log({ event: "slack.inbox.persist-failed", error: errorText(error) });
      }
      return;
    }

    if (parsed.messageKey) {
      if (parsed.teamId && !this.workspaceAllowed(parsed.teamId)) {
        this.ack(envelope.envelope_id);
        return;
      }
      try {
        persistSlackEvent({
          messageKey: parsed.messageKey,
          eventId: parsed.eventId ?? envelope.envelope_id,
          envelopeId: envelope.envelope_id,
          reason: parsed.reason,
        });
        this.ack(envelope.envelope_id);
      } catch (error) {
        this.log({ event: "slack.inbox.persist-failed", error: errorText(error) });
      }
      return;
    }

    this.ack(envelope.envelope_id);
  }

  private workspaceAllowed(teamId: string): boolean {
    return Boolean(this.deps.config.enabled && this.workspaceTeamId && this.workspaceTeamId === teamId);
  }

  private conversationAllowed(teamId: string, channelId: string): boolean {
    if (!this.workspaceAllowed(teamId)) return false;
    if (/^D[A-Z0-9]+$/.test(channelId)) return true;
    return this.deps.config.channelIds.has(channelId);
  }

  private persistIgnored(event: SlackInboundEvent, envelopeId: string, reason: string): void {
    try {
      persistSlackEvent({
        messageKey: `${event.teamId}:${event.channelId}:${event.ts}`,
        eventId: event.eventId,
        envelopeId,
        reason,
      });
      this.ack(envelopeId);
    } catch (error) {
      this.log({ event: "slack.inbox.persist-failed", error: errorText(error) });
    }
  }

  private ack(envelopeId: string): void {
    try {
      this.socket.ack(envelopeId);
    } catch (error) {
      this.log({ event: "slack.socket.ack-failed", error: errorText(error) });
    }
  }

  /** A clicked proposal button. Authorization and the claim live in
   * deps.resolveProposal; this method owns only transport: identity lookup,
   * the clicker-only refusal, and the best-effort settle of the card. */
  private async handleAction(action: SlackInteractiveAction): Promise<void> {
    if (!this.conversationAllowed(action.teamId, action.channelId)) return;
    const questionTarget = parseQuestionAction(action.actionId, action.value);
    const target = questionTarget ? undefined : parseProposalAction(action.actionId, action.value);
    if (!questionTarget && !target) {
      this.log({ event: "slack.action.ignored", reason: "unknown_action", actionId: action.actionId });
      return;
    }
    let resolution: SlackIdentityResolution;
    try {
      resolution = await this.resolveIdentity(action);
    } catch (error) {
      this.log({ event: "slack.action.identity-failed", error: errorText(error) });
      return;
    }
    if (resolution.kind !== "member") {
      if (resolution.kind === "not_member") {
        await this.respondEphemeral(action, "This Slack account isn’t linked to a Relay account that can decide this.");
      } else {
        this.log({ event: "slack.action.identity-unavailable", reason: resolution.reason });
      }
      return;
    }
    if (questionTarget) {
      await this.handleQuestionAction(action, questionTarget, resolution.identity);
      return;
    }
    if (!target) return;
    if (!this.deps.resolveProposal) {
      this.log({ event: "slack.action.unrouted", requestId: target.requestId });
      return;
    }
    const outcome = await this.deps.resolveProposal({ action, target, identity: resolution.identity });
    if (outcome.state === "forbidden") {
      // Never rewrite the shared card for one person's refusal: the owner
      // still owns the decision and the buttons stay live for them.
      await this.respondEphemeral(action, outcome.label);
      return;
    }
    await this.settleCard(action, outcome.label);
  }

  /** A clicked question choice. The pending receipt is the claim: consuming it
   * is atomic, so this click and a typed reply cannot both answer the ask,
   * and a second click sees it consumed. The answer delivered is the stored
   * label, never the value Slack echoed back.
   *
   * Every losing branch answers ephemerally and leaves the card alone: two
   * racing clicks must not overwrite the winner's settled card with a stale
   * "no longer open" line. */
  private async handleQuestionAction(
    action: SlackInteractiveAction,
    target: QuestionTarget,
    identity: SlackIdentity,
  ): Promise<void> {
    const pending = readSlackPendingQuestion(target.requestId);
    if (
      !pending ||
      pending.state !== "pending" ||
      pending.expiresAt <= this.now() ||
      pending.relayUserId !== identity.relayUserId ||
      pending.slackUserId !== action.userId ||
      pending.teamId !== action.teamId ||
      pending.channelId !== action.channelId ||
      pending.rootTs !== action.rootTs
    ) {
      await this.respondEphemeral(action, "That question is no longer open.");
      return;
    }
    const choice = pending.choices?.[target.index];
    if (!choice) {
      await this.respondEphemeral(action, "That choice is no longer available.");
      return;
    }
    const consumed = consumeSlackPendingQuestion({
      teamId: pending.teamId,
      channelId: pending.channelId,
      rootTs: pending.rootTs,
      slackUserId: pending.slackUserId,
      relayUserId: pending.relayUserId,
      now: this.now(),
    });
    if (consumed.kind !== "consumed" || consumed.pending.requestId !== target.requestId) {
      await this.respondEphemeral(action, "That question was already answered.");
      return;
    }
    if (!this.deps.answerQuestion) {
      this.log({ event: "slack.question.unrouted", requestId: target.requestId });
      await this.settleCard(action, "This question can’t be answered from Slack — reply in the thread.");
      return;
    }
    try {
      const answered = await this.deps.answerQuestion({ pending: consumed.pending, identity, text: choice });
      await this.settleCard(action, answered === "answered" ? `Answered: ${choice}` : "Couldn’t deliver that answer — answer in Relay.");
    } catch (error) {
      this.log({ event: "slack.question.answer-failed", error: errorText(error) });
      await this.settleCard(action, "Couldn’t deliver that answer — answer in Relay.");
    }
  }

  /** Retire the buttons on the clicked message. Best effort: a failed update
   * leaves the card as it was and the decision still stands. Repeating it is
   * idempotent — settleProposalBlocks drops the actions block and replaces
   * its own outcome line, so a second click cannot stack a second verdict. */
  private async settleCard(action: SlackInteractiveAction, label: string): Promise<void> {
    try {
      await this.deps.api.update({
        channel: action.channelId,
        ts: action.messageTs,
        text: action.text ?? "",
        blocks: settleCardBlocks(action.blocks, label, action.text),
      });
    } catch (error) {
      this.log({ event: "slack.action.settle-failed", messageTs: action.messageTs, error: errorText(error) });
    }
  }

  /** A clicker-only note. Slack's response_url takes the place of a message
   * edit so a refusal never touches the card everyone else sees. */
  private async respondEphemeral(action: SlackInteractiveAction, text: string): Promise<void> {
    if (!action.responseUrl) return;
    try {
      await this.fetcher(action.responseUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ response_type: "ephemeral", replace_original: false, text }),
      });
    } catch (error) {
      this.log({ event: "slack.action.ephemeral-failed", error: errorText(error) });
    }
  }

  private async drain(): Promise<void> {
    if (this.draining || this.stopping || !this.ready) return;
    this.draining = true;
    try {
      for (;;) {
        const row = claimSlackInbox();
        if (!row) return;
        await this.process(row);
      }
    } finally {
      this.draining = false;
    }
  }

  private async process(row: SlackInboxRow): Promise<void> {
    const event = row.event;
    if (!event) {
      completeSlackInbox(row, "ignored", row.reason ?? "no event");
      return;
    }
    if (!this.conversationAllowed(event.teamId, event.channelId)) {
      completeSlackInbox(row, "ignored", "channel_not_allowed");
      return;
    }

    if (!event.direct) {
      const owner = readSlackThreadOwner(event.teamId, event.channelId, event.rootTs);
      if (!owner) {
        // No Relay conversation owns this thread. Only an explicit mention can
        // start one; untagged channel chatter is human-to-human.
        if (!event.mentionsBot) {
          completeSlackInbox(row, "ignored", "no_relay_conversation");
          return;
        }
      } else {
        // A non-owner can only enter Relay by explicitly mentioning it; that
        // starts a separate conversation. Untagged chat stays human-to-human.
        if (owner.slackUserId !== event.userId && !event.mentionsBot) {
          completeSlackInbox(row, "ignored", "not_thread_owner");
          return;
        }
        // The owner talking to another human is not a Relay request unless the
        // owner also mentions Relay.
        if (owner.slackUserId === event.userId && event.mentionsOtherUser && !event.mentionsBot) {
          completeSlackInbox(row, "ignored", "human_conversation");
          return;
        }
      }
    }

    let resolution: SlackIdentityResolution;
    try {
      resolution = await this.resolveIdentity(event);
    } catch (error) {
      failSlackInbox(row, errorText(error));
      return;
    }

    if (resolution.kind === "unavailable") {
      failSlackInbox(row, resolution.reason);
      return;
    }
    if (resolution.kind === "not_member") {
      await this.notifyAuth(event, row.messageKey);
      completeSlackInbox(row, "ignored", "not_linked");
      return;
    }
    const identity = resolution.identity;

    const text = stripSlackMention(event.text, this.botUserId ?? "").trim();
    const pending = await this.handlePendingQuestion({ event, identity, text, row });
    if (pending) return;

    let attachments: SlackInputAttachment[] = [];
    if (event.files.length > 0) {
      try {
        attachments = await downloadSlackAttachments({ api: this.deps.api, files: event.files });
      } catch (error) {
        this.log({ event: "slack.attachment-rejected", error: errorText(error) });
        await this.enqueueNotice({
          dedupeKey: `attachment-failed:${row.messageKey}`,
          origin: this.originFor(event),
          text: ATTACHMENT_FAILURE_NOTICE,
        });
        completeSlackInbox(row, "ignored", "attachment_rejected");
        return;
      }
    }

    if (!text && attachments.length === 0) {
      completeSlackInbox(row, "ignored", "empty_after_mention");
      return;
    }

    try {
      const context = await this.threadContext(event, identity);
      const delivered = await this.deps.deliver({ event, identity, text, attachments, context });
      completeSlackInbox(row, delivered ? "completed" : "ignored", delivered ? undefined : "not_a_known_follow_up");
    } catch (error) {
      failSlackInbox(row, errorText(error));
      this.log({ event: "slack.deliver-failed", error: errorText(error) });
    }
  }

  /** A new Slack conversation needs the messages that give it meaning. Existing
   * Relay conversations already carry their own history, so they get none.
   * DMs likewise continue one persistent Relay session. */
  private async threadContext(
    event: SlackInboundEvent,
    identity: SlackIdentity,
  ): Promise<SlackThreadContextMessage[]> {
    if (event.direct) return [];
    if (await this.deps.hasConversation({ event, identity })) return [];
    try {
      return event.rootTs === event.ts
        ? await this.channelContext(event)
        : await this.replyContext(event);
    } catch (error) {
      this.log({ event: "slack.thread-context-failed", error: errorText(error) });
      return [];
    }
  }

  /** Top-level Relay mentions need the three channel messages above the
   * request, including recent replies, every author, and files. */
  private async channelContext(event: SlackInboundEvent): Promise<SlackThreadContextMessage[]> {
    const result = await this.deps.api.history({
      channel: event.channelId,
      latest: event.ts,
      limit: 100,
    });
    const current = Number(event.ts);
    const recent = (result.messages ?? []).flatMap((message) => {
      const parsed = this.contextMessage(message, current);
      if (!parsed) return [];
      const replyCount = typeof message.reply_count === "number" ? message.reply_count : 0;
      return [{ message: parsed, replyCount }];
    }).sort((a, b) => Number(a.message.ts) - Number(b.message.ts)).slice(-SLACK_CONTEXT_LIMIT);

    const context: SlackThreadContextMessage[] = [];
    for (const entry of recent) {
      context.push(entry.message);
      if (entry.replyCount <= 0) continue;
      try {
        const replies = await this.deps.api.replies({
          channel: event.channelId,
          ts: entry.message.ts,
          limit: 100,
        });
        const nested = (replies.messages ?? [])
          .flatMap((message) => {
            if (message.ts === entry.message.ts) return [];
            const parsed = this.contextMessage(message, current, entry.message.ts);
            return parsed ? [parsed] : [];
          })
          .sort((a, b) => Number(a.ts) - Number(b.ts))
          .slice(-2);
        context.push(...nested);
      } catch (error) {
        this.log({ event: "slack.thread-replies-failed", error: errorText(error) });
      }
    }
    return capSlackContext(context);
  }

  /** A first mention inside a thread needs its root and the three most recent
   * eligible replies. The root always survives, even when it is also one of
   * the recent messages. */
  private async replyContext(event: SlackInboundEvent): Promise<SlackThreadContextMessage[]> {
    const result = await this.deps.api.replies({
      channel: event.channelId,
      ts: event.rootTs,
      latest: event.ts,
      limit: 100,
    });
    const current = Number(event.ts);
    const parsed = (result.messages ?? []).flatMap((message) => {
      const context = this.contextMessage(message, current);
      return context ? [context] : [];
    }).sort((a, b) => Number(a.ts) - Number(b.ts));
    const root = parsed.find((message) => message.ts === event.rootTs);
    const recent = parsed.filter((message) => message.ts !== event.rootTs).slice(-SLACK_CONTEXT_LIMIT);
    return capSlackContext(root ? [root, ...recent] : recent, Boolean(root));
  }

  private contextMessage(
    message: Record<string, unknown>,
    current: number,
    replyToTs?: string,
  ): SlackThreadContextMessage | undefined {
    if (typeof message.ts !== "string") return undefined;
    const ts = Number(message.ts);
    if (!Number.isFinite(ts) || ts >= current) return undefined;
    const text = slackMessageContent(message);
    const files = Array.isArray(message.files)
      ? message.files.flatMap((entry) => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
        const file = entry as Record<string, unknown>;
        const name = typeof file.name === "string" ? file.name : typeof file.title === "string" ? file.title : "";
        return name ? [name] : [];
      })
      : [];
    if (!text.trim() && files.length === 0) return undefined;
    const userId = typeof message.user === "string"
      ? message.user
      : typeof message.bot_id === "string"
        ? message.bot_id
        : "unknown";
    return {
      userId,
      text,
      ts: message.ts,
      ...(files.length ? { files } : {}),
      ...(replyToTs ? { replyToTs } : {}),
    };
  }

  /** Returns true when this message belonged to the question lifecycle and the
   * inbox row was settled here. Only an active receipt for this exact
   * conversation intercepts; a permission card has no receipt, so its reply is
   * an ordinary follow-up and never approves anything. */
  private async handlePendingQuestion(input: {
    event: SlackInboundEvent;
    identity: SlackIdentity;
    text: string;
    row: SlackInboxRow;
  }): Promise<boolean> {
    const { event, identity, text, row } = input;
    const messageKey = row.messageKey;
    const rows = slackPendingForConversation(event.teamId, event.channelId, event.rootTs);
    if (rows.length === 0) return false;
    const now = this.now();
    const oldest = rows.find((row) => row.state === "pending" && row.expiresAt > now);

    if (!oldest) {
      const expiredPending = rows.findLast((row) => row.state === "pending" && row.expiresAt <= now);
      if (expiredPending && expiredPending.slackUserId === event.userId && expiredPending.relayUserId === identity.relayUserId) {
        consumeSlackPendingQuestion({
          teamId: event.teamId,
          channelId: event.channelId,
          rootTs: event.rootTs,
          slackUserId: event.userId,
          relayUserId: identity.relayUserId,
          now,
        });
        await this.notifyStaleQuestion(event, messageKey);
        completeSlackInbox(row, "ignored", "question_expired");
        return true;
      }
      const consumed = rows.findLast((row) => row.state === "consumed");
      const expired = rows.findLast((row) => row.state === "expired");
      const closedAt = Math.max(consumed?.consumedAt ?? 0, expired?.expiredAt ?? 0);
      if (closedAt > 0 && now - closedAt <= STALE_REPLY_GRACE_MS) {
        await this.notifyStaleQuestion(event, messageKey);
        completeSlackInbox(row, "ignored", "question_closed");
        return true;
      }
      return false;
    }

    if (oldest.slackUserId !== event.userId || oldest.relayUserId !== identity.relayUserId) return false;
    if (!text) return false;

    const outcome = consumeSlackPendingQuestion({
      teamId: event.teamId,
      channelId: event.channelId,
      rootTs: event.rootTs,
      slackUserId: event.userId,
      relayUserId: identity.relayUserId,
      now,
    });

    if (outcome.kind !== "consumed") {
      await this.notifyStaleQuestion(event, messageKey);
      completeSlackInbox(row, "ignored", outcome.kind === "expired" ? "question_expired" : "question_closed");
      return true;
    }
    if (!this.deps.answerQuestion) {
      this.log({ event: "slack.question.unrouted", requestId: outcome.pending.requestId });
      await this.enqueueNotice({
        dedupeKey: `question-unrouted:${messageKey}`,
        origin: this.originFor(event),
        text: STALE_QUESTION_NOTICE,
      });
      completeSlackInbox(row, "ignored", "question_unrouted");
      return true;
    }

    try {
      const answered = await this.deps.answerQuestion({ pending: outcome.pending, identity, text });
      if (answered === "answered") {
        completeSlackInbox(row, "completed");
        return true;
      }
    } catch (error) {
      this.log({ event: "slack.question.answer-failed", error: errorText(error) });
    }
    await this.notifyStaleQuestion(event, messageKey);
    completeSlackInbox(row, "ignored", "question_unavailable");
    return true;
  }

  private async notifyAuth(event: SlackInboundEvent, messageKey: string): Promise<void> {
    // Slack can deliver a channel mention as a `message` event as well as an
    // `app_mention`; the mention flag, not the event type, says whether this
    // person was asking Relay directly.
    if (!event.direct && !event.mentionsBot) return;
    await this.enqueueNotice({
      dedupeKey: `auth:${messageKey}`,
      origin: this.originFor(event),
      text: this.deps.relayUrl
        ? `This Slack account isn’t linked to a Relay account. Sign in or create an account at ${this.deps.relayUrl}.`
        : AUTH_NOTICE_FALLBACK,
    });
  }

  private async notifyStaleQuestion(event: SlackInboundEvent, messageKey: string): Promise<void> {
    await this.enqueueNotice({
      dedupeKey: `question-closed:${messageKey}`,
      origin: this.originFor(event),
      text: STALE_QUESTION_NOTICE,
    });
  }

  private originFor(event: SlackInboundEvent): SlackOrigin {
    return {
      teamId: event.teamId,
      channelId: event.channelId,
      rootTs: event.rootTs,
      requestTs: event.ts,
      userId: "",
      email: "",
      slackUserId: event.userId,
    };
  }

  private async resolveIdentity(event: { teamId: string; userId: string }): Promise<SlackIdentityResolution> {
    const mapped = this.deps.identities.get(event.teamId, event.userId);
    if (mapped) {
      return this.deps.identities.authorize({
        teamId: event.teamId,
        userId: event.userId,
        email: undefined,
        lookup: this.deps.lookupMember,
      });
    }

    let email: string | undefined;
    let profileFailure: string | undefined;
    try {
      email = await this.profileEmail(event.userId);
    } catch (error) {
      profileFailure = errorText(error);
    }
    if (profileFailure) return { kind: "unavailable", reason: profileFailure };
    if (!email) return { kind: "not_member", reason: "Slack user has no verified email" };

    return this.deps.identities.authorize({
      teamId: event.teamId,
      userId: event.userId,
      email,
      lookup: this.deps.lookupMember,
    });
  }

  private async profileEmail(userId: string): Promise<string | undefined> {
    const info = await this.deps.api.usersInfo(userId);
    if (info.user.deleted || info.user.is_bot) return undefined;
    const email = info.user.profile?.email?.trim().toLowerCase();
    return email || undefined;
  }

  private async drainOutbox(): Promise<void> {
    if (this.stopping) return;
    try {
      await drainSlackOutbox({ api: this.deps.api, log: this.log, now: this.now });
    } catch (error) {
      this.log({ event: "slack.outbox.drain-failed", error: errorText(error) });
    }
  }
}

export function createSlackMonitor(deps: Omit<SlackMonitorDeps, "api"> & {
  botToken: string;
  fetcher?: typeof fetch;
}): SlackMonitor {
  return new SlackMonitor({
    ...deps,
    api: createSlackApi({ botToken: deps.botToken, fetcher: deps.fetcher }),
  });
}
