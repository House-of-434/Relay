/** Minimal Slack Web API gateway for the BFF.
 *
 * The BFF owns the only copies of per-user Slack tokens: it exchanges OAuth
 * codes here and attaches the actor's own user token per request. Tokens
 * never leave this process, and no error message this module produces carries
 * one.
 *
 * Only user-token methods are used. Relay's own Slack app already holds the
 * bot token used for Socket Mode; that token is configured on the harness and
 * deliberately never reaches this gateway. */

export const SLACK_API_BASE = "https://slack.com/api/";
export const SLACK_OAUTH_AUTHORIZE_URL = "https://slack.com/oauth/v2/authorize";
export const SLACK_OAUTH_ACCESS_URL = `${SLACK_API_BASE}oauth.v2.access`;

/** The user scopes one connection asks for. Slack adds scopes on re-authorize
 * and never removes them, so this list is the whole grant a person will hold
 * for this app. `search:read` backs search.messages, which Slack now labels a
 * legacy method; a connection without it still reads channel history. */
export const SLACK_USER_SCOPES = [
  "channels:read",
  "channels:history",
  "groups:read",
  "groups:history",
  "users:read",
  "team:read",
  "search:read",
  "chat:write",
] as const;

const MAX_TOKEN_LENGTH = 16_384;
const MAX_FIELD_LENGTH = 512;

export class SlackApiError extends Error {
  readonly status: number;
  readonly slackError?: string;

  constructor(status: number, message: string, slackError?: string) {
    super(message);
    this.name = "SlackApiError";
    this.status = status;
    if (slackError) this.slackError = slackError;
  }
}

export interface SlackOAuthExchange {
  /** The authed user's token (xoxp-…). The bot token in the same response is
   * ignored: Relay's bot identity is owned by the harness, not this store. */
  accessToken: string;
  teamId: string;
  teamName?: string;
  slackUserId: string;
  /** Space-separated scopes Slack reports for the user token. */
  scopes?: string;
}

function boundedString(value: unknown, max: number): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= max ? value : undefined;
}

function formEncode(values: Record<string, string | number | undefined>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) continue;
    params.set(key, String(value));
  }
  return params.toString();
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  try {
    const parsed = await response.json();
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

/** Map a Slack error code to something a person can act on. Never includes
 * the token, and never guesses when the code is unfamiliar. */
export function slackApiError(error: string, httpStatus: number): SlackApiError {
  const code = error || "unknown_error";
  if (code === "missing_scope") {
    return new SlackApiError(403, "Slack has not granted this connection the scope this needs; reconnect Slack to approve it", code);
  }
  if (code === "not_allowed_token_type") {
    return new SlackApiError(403, "this Slack method is not available to a user token", code);
  }
  if (code === "invalid_auth" || code === "token_revoked" || code === "token_expired" || code === "account_inactive") {
    return new SlackApiError(401, "the Slack connection is no longer valid; reconnect Slack in Apps", code);
  }
  if (code === "ratelimited" || httpStatus === 429) {
    return new SlackApiError(429, "Slack is rate limiting Relay; try again shortly", code);
  }
  if (code === "not_in_channel") {
    return new SlackApiError(403, "the connected Slack account is not in that channel", code);
  }
  if (code === "channel_not_found" || code === "thread_not_found") {
    return new SlackApiError(404, "that Slack channel or thread was not found", code);
  }
  if (code === "is_archived") {
    return new SlackApiError(409, "that Slack channel is archived", code);
  }
  if (code === "no_text" || code === "invalid_arguments" || code === "invalid_arg_name") {
    return new SlackApiError(400, "Slack rejected the request as invalid", code);
  }
  return new SlackApiError(httpStatus >= 400 && httpStatus < 600 ? httpStatus : 502, `Slack refused the request (${code})`, code);
}

export interface SlackRequestOptions {
  accessToken: string;
  /** Slack method name, for example `conversations.history`. */
  method: string;
  /** Query parameters for read methods (sent as the GET query string). */
  query?: Record<string, string | number | undefined>;
  /** Form parameters for write methods (sent as an x-www-form-urlencoded POST). */
  body?: Record<string, string | number | undefined>;
  fetcher?: typeof fetch;
}

export async function slackRequest<T>(options: SlackRequestOptions): Promise<T> {
  const token = options.accessToken;
  if (typeof token !== "string" || !/^xox[a-z]-/.test(token) || Buffer.byteLength(token) > MAX_TOKEN_LENGTH) {
    throw new SlackApiError(409, "the Slack connection has no usable user token; reconnect Slack in Apps");
  }
  const fetcher = options.fetcher ?? fetch;
  const url = new URL(`${SLACK_API_BASE}${options.method}`);
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  let method = "GET";
  let body: string | undefined;
  if (options.body) {
    method = "POST";
    body = formEncode(options.body);
    headers["content-type"] = "application/x-www-form-urlencoded; charset=utf-8";
  } else if (options.query) {
    for (const [key, value] of Object.entries(options.query)) {
      if (value === undefined) continue;
      url.searchParams.set(key, String(value));
    }
  }

  let response: Response;
  try {
    response = await fetcher(url, { method, redirect: "error", headers, ...(body ? { body } : {}) });
  } catch {
    throw new SlackApiError(502, "Slack could not be reached");
  }
  const parsed = await readJson(response);
  if (!response.ok || parsed.ok !== true) {
    const code = typeof parsed.error === "string" ? parsed.error.slice(0, 80) : "";
    throw slackApiError(code, response.status);
  }
  return parsed as T;
}

/** The authorize URL for one person's user-scope grant. `user_scope` alone is
 * valid: a bot-scope list is only needed for a bot install, and Relay's bot
 * identity is already installed through the harness. */
export function slackAuthorizeUrl(input: {
  clientId: string;
  redirectUri: string;
  state: string;
  userScopes?: readonly string[];
}): string {
  const url = new URL(SLACK_OAUTH_AUTHORIZE_URL);
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("state", input.state);
  url.searchParams.set("user_scope", (input.userScopes ?? SLACK_USER_SCOPES).join(","));
  return url.toString();
}

/** Exchange an authorization code for the person's user token. */
export async function exchangeSlackCode(input: {
  code: string;
  redirectUri: string;
  clientId: string;
  clientSecret: string;
  fetcher?: typeof fetch;
}): Promise<SlackOAuthExchange> {
  const fetcher = input.fetcher ?? fetch;
  let response: Response;
  try {
    response = await fetcher(new URL(SLACK_OAUTH_ACCESS_URL), {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
      body: formEncode({
        code: input.code,
        client_id: input.clientId,
        client_secret: input.clientSecret,
        redirect_uri: input.redirectUri,
      }),
    });
  } catch {
    throw new SlackApiError(502, "Slack could not be reached");
  }
  const parsed = await readJson(response);
  if (!response.ok || parsed.ok !== true) {
    const code = typeof parsed.error === "string" ? parsed.error.slice(0, 80) : "";
    throw slackApiError(code, response.status);
  }
  const authed = parsed.authed_user && typeof parsed.authed_user === "object"
    ? parsed.authed_user as Record<string, unknown>
    : {};
  const team = parsed.team && typeof parsed.team === "object" ? parsed.team as Record<string, unknown> : {};
  const accessToken = boundedString(authed.access_token, MAX_TOKEN_LENGTH);
  const teamId = boundedString(team.id, MAX_FIELD_LENGTH);
  const slackUserId = boundedString(authed.id, MAX_FIELD_LENGTH);
  if (!accessToken || !teamId || !slackUserId) {
    throw new SlackApiError(502, "Slack returned no user authorization for this connection");
  }
  const teamName = boundedString(team.name, MAX_FIELD_LENGTH);
  const scopes = boundedString(authed.scope, 4_096);
  return {
    accessToken,
    teamId,
    slackUserId,
    ...(teamName ? { teamName } : {}),
    ...(scopes ? { scopes } : {}),
  };
}
