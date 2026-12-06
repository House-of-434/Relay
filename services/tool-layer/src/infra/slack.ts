/** Slack connector client.
 *
 * The Tool Layer never holds a Slack credential. Access is authenticated per
 * user through the BFF: the client authorizes the operation, then asks the BFF
 * to run it with the signed actor assertion it already verified. The BFF
 * attaches the actor's own user token, so a call reads exactly what that person
 * can read in Slack. */

export const SLACK_INTERNAL_PATHS = {
  search: "/api/internal/slack/search",
  channels: "/api/internal/slack/channels",
  history: "/api/internal/slack/history",
  replies: "/api/internal/slack/replies",
  post: "/api/internal/slack/post",
} as const;

export class SlackRequestError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "SlackRequestError";
    this.status = status;
  }
}

export interface RelaySlackClientOptions {
  bffInternalUrl: string;
  capability: string | undefined;
  fetcher?: typeof fetch;
}

export interface SlackChannelSummary {
  id: string;
  name?: string;
  isPrivate: boolean;
  isMember: boolean;
  topic?: string;
}

export interface SlackMessageSummary {
  ts: string;
  threadTs?: string;
  user?: string;
  botId?: string;
  username?: string;
  text: string;
  replyCount?: number;
  subtype?: string;
}

export interface SlackSearchMatch {
  channel: { id: string; name?: string; isPrivate: boolean };
  ts?: string;
  threadTs?: string;
  user?: string;
  username?: string;
  text: string;
  permalink?: string;
}

export class RelaySlackClient {
  private readonly bffInternalUrl: string;
  private readonly capability: string | undefined;
  private readonly fetcher: typeof fetch;

  constructor(options: RelaySlackClientOptions) {
    this.bffInternalUrl = options.bffInternalUrl.replace(/\/+$/, "");
    this.capability = options.capability;
    this.fetcher = options.fetcher ?? fetch;
  }

  private async call<Result>(path: string, actorAssertion: string, payload: unknown): Promise<Result> {
    if (typeof this.capability !== "string" || Buffer.byteLength(this.capability) < 32) {
      throw new SlackRequestError(503, "the Slack connector service is not configured");
    }
    let response: Response;
    try {
      response = await this.fetcher(new URL(path, this.bffInternalUrl), {
        method: "POST",
        redirect: "error",
        headers: {
          authorization: `Bearer ${this.capability}`,
          "x-relay-actor-user": actorAssertion,
          "content-type": "application/json",
        },
        body: JSON.stringify(payload),
      });
    } catch {
      throw new SlackRequestError(502, "the Slack connector service is unreachable");
    }
    if (!response.ok) throw new SlackRequestError(response.status, await safeErrorMessage(response));
    return await response.json() as Result;
  }

  search(actorAssertion: string, input: { query: string; count?: number }) {
    return this.call<{ matches: SlackSearchMatch[]; total: number }>(SLACK_INTERNAL_PATHS.search, actorAssertion, input);
  }

  listChannels(actorAssertion: string, input: { limit?: number; cursor?: string }) {
    return this.call<{ channels: SlackChannelSummary[]; nextCursor?: string }>(
      SLACK_INTERNAL_PATHS.channels,
      actorAssertion,
      input,
    );
  }

  history(actorAssertion: string, input: {
    channelId: string;
    oldest?: string;
    latest?: string;
    limit?: number;
    cursor?: string;
  }) {
    return this.call<{ messages: SlackMessageSummary[]; hasMore: boolean; nextCursor?: string }>(
      SLACK_INTERNAL_PATHS.history,
      actorAssertion,
      input,
    );
  }

  replies(actorAssertion: string, input: { channelId: string; ts: string; limit?: number; cursor?: string }) {
    return this.call<{ messages: SlackMessageSummary[]; hasMore: boolean; nextCursor?: string }>(
      SLACK_INTERNAL_PATHS.replies,
      actorAssertion,
      input,
    );
  }

  /** Post as the connected person. The BFF refuses any agent but Mercury. */
  postMessage(actorAssertion: string, input: { channelId: string; text: string; threadTs?: string }) {
    return this.call<{ channel: string; ts?: string; threadTs?: string }>(
      SLACK_INTERNAL_PATHS.post,
      actorAssertion,
      input,
    );
  }
}

async function safeErrorMessage(response: Response): Promise<string> {
  try {
    const body = await response.json() as { error?: unknown };
    return typeof body.error === "string" && body.error.length > 0 && body.error.length <= 300
      ? body.error
      : "the Slack request was refused";
  } catch {
    return "the Slack request was refused";
  }
}
