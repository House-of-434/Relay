import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { createRemoteJWKSet, customFetch, jwtVerify, type JWTPayload } from "jose";
import { GOOGLE_API_SCOPE_CATALOG, GoogleApiGateway } from "./google-api.ts";
import { handleInternalGmail, isInternalGmailPath, fetchGmailAttachment } from "./gmail-internal.ts";
import { handleInternalCalendar, isInternalCalendarPath } from "./calendar-internal.ts";
import { handleInternalDrive, isInternalDrivePath } from "./drive-internal.ts";
import { DriveUploadStore } from "./drive-uploads.ts";
import { handleInternalScribeJoin, isInternalScribeJoinPath } from "./scribe-join.ts";
import { handleInternalBrowserTakeover, isInternalBrowserTakeoverPath } from "./browser-takeover.ts";
import { handleInternalGitHub, isInternalGitHubPath } from "./github-internal.ts";
import { handleInternalNotion, isInternalNotionPath } from "./notion-internal.ts";
import { exchangeNotionToken, normalizeNotionId, NOTION_OAUTH_AUTHORIZE_URL } from "./notion-api.ts";
import { NotionConnectionStore } from "./notion-connections.ts";
import { handleInternalSlack, isInternalSlackPath } from "./slack-internal.ts";
import { exchangeSlackCode, slackAuthorizeUrl } from "./slack-api.ts";
import { SlackConnectionStore } from "./slack-connections.ts";
import { jsonResponse, verifyInternalRequest } from "./internal-request.ts";
import { GITHUB_OAUTH_AUTHORIZE_URL, GitHubAppGateway, GitHubApiError } from "./github-api.ts";
import { GitHubUserConnectionStore } from "./github-user-connections.ts";
import {
  GOOGLE_SERVICE_REGISTRY,
  GoogleConnectionStore,
  MissingGoogleRefreshTokenError,
  createGoogleServiceRegistry,
  isGoogleService,
  parseTokenEncryptionKey,
  type GoogleOAuthClientSettings,
  type GoogleServiceClient,
  type GoogleService,
} from "./google-connections.ts";
import type {
  GoogleCalendarEvent,
  GoogleCalendarEventTime,
} from "../../packages/relay-shared/google-calendar.ts";

const COOKIE_NAME = "relay_bff";
const OAUTH_STATE_COOKIE_NAME = "relay_bff_oauth_state";
const GOOGLE_OAUTH_STATE_COOKIE_PREFIX = "relay_google_oauth_state_";
const GITHUB_OAUTH_STATE_COOKIE = "relay_github_oauth_state";
const NOTION_OAUTH_STATE_COOKIE = "relay_notion_oauth_state";
const SLACK_OAUTH_STATE_COOKIE = "relay_slack_oauth_state";
const GITHUB_INSTALL_BASE = "https://github.com/apps";
const DEFAULT_BFF_PORT = 8798;
const DEFAULT_RELAY_PORT = 8799;
const DEFAULT_UI_PORT = 5199;
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const MAX_OAUTH_STATE_TTL_MS = OAUTH_STATE_TTL_MS;
const MAX_LIVE_SESSIONS = 500;
const MAX_PENDING_LOGINS = 500;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** The company sign-in domains. Supabase's "Before User Created" hook is the
 * real sign-up boundary (supabase/migrations/0010_allow_second_signup_domain.sql);
 * this list is the BFF's matching defense-in-depth check, so a Supabase project
 * that starts issuing identities outside those domains cannot mint a Relay
 * session. Adding a domain means updating both places (and the sign-in test). */
export const SIGN_IN_EMAIL_DOMAINS = ["houseof434.com", "434vc.com"] as const;
const SIGN_IN_EMAIL_PATTERN = new RegExp(
  `^[^@\\s]+@(?:${SIGN_IN_EMAIL_DOMAINS.map((domain) => domain.replace(/\./g, "\\.")).join("|")})$`,
  "i",
);

/** Whether a verified Supabase email belongs to a company domain. */
export function isCompanyEmail(email: string): boolean {
  return SIGN_IN_EMAIL_PATTERN.test(email);
}

const RELAY_SESSION_TOKEN_PATTERN = /^relay_sess_[A-Za-z0-9_-]{43}$/;
const OAUTH_CODE_PATTERN = /^[\x21-\x7e]{1,4096}$/;
const RFC3339_PATTERN = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
const CALENDAR_EVENT_PAGE_SIZE = 2500;
const CALENDAR_EVENT_TOTAL_CAP = 10_000;
const CALENDAR_EVENT_PAGE_CAP = 100;
const CALENDAR_EVENT_LOAD_ERROR = "Could not load all events from this calendar.";
const CALENDAR_EVENT_LIMIT_ERROR = "Event limit reached; this calendar is incomplete.";

export interface RelayBffConfig {
  supabaseProjectUrl: string;
  supabaseAnonKey: string;
  relayBffCapability: string;
  relayBffPublicUrl: string;
  bffPort: number;
  harnessPort: number;
  uiPort: number;
  sessionTtlMs?: number;
  oauthStateTtlMs?: number;
  googleOAuthClients?: Partial<Record<GoogleService, GoogleOAuthClientSettings>>;
  googleRedirectUri?: string;
  googleTokenEncryptionKey?: string;
  /** Drive is read + upload; these bound the streaming paths and document
   * extraction independently of the OAuth scope. */
  driveMaxFileBytes?: number;
  driveDocMaxChars?: number;
  /** Optional default destination for uploads. It is validated per user on
   * first use, never trusted at startup. */
  driveUploadFolderId?: string;
  relayToolActorSecret?: string;
  /** Harness-only capability for the trusted mailbox reply route. The Tool
   * Layer never receives it; missing means /reply fails closed. */
  relayMailMirrorCapability?: string;
  /** Relay's own shared Gmail account: the address and the Supabase user id
   * that owns its connection. Both are required for `mailbox: "relay"`. */
  relayMailboxAddress?: string;
  relayMailboxUserId?: string;
  dataDir?: string;
  /** GitHub App used for per-user repository access. */
  githubAppId?: string;
  githubAppPrivateKey?: string;
  githubAppSlug?: string;
  /** Optional organization label shown with the per-user GitHub connection. */
  githubOrg?: string;
  /** GitHub App user OAuth. */
  githubClientId?: string;
  githubClientSecret?: string;
  githubTokenEncryptionKey?: string;
  githubRedirectUri?: string;
  /** Public Notion OAuth integration for per-user workspace connections. */
  notionClientId?: string;
  notionClientSecret?: string;
  notionTokenEncryptionKey?: string;
  notionRedirectUri?: string;
  /** Normalized (32-hex) database ids Notion writes are permitted to target.
   * During evaluation this holds only the Dealflow copy. */
  notionAllowedDatabaseIds?: string[];
  /** Public Slack OAuth app for per-user history access. The bot token Relay
   * uses to converse in Slack is configured on the harness, never here. */
  slackClientId?: string;
  slackClientSecret?: string;
  slackTokenEncryptionKey?: string;
  slackRedirectUri?: string;
}

export interface VerifiedSupabaseIdentity {
  subject: string;
  email: string;
  /** Login-time display claims from the provider metadata. Display-only:
   * never part of any authentication or authorization decision. */
  displayName?: string;
  avatarUrl?: string;
}

interface BffSession extends VerifiedSupabaseIdentity {
  relayToken: string;
  relaySessionId: string;
  expiresAt: number;
}

interface OAuthTransaction {
  codeVerifier: string;
  expiresAt: number;
}

interface BffOptions {
  config: RelayBffConfig;
  fetcher?: typeof fetch;
  jwksFetcher?: typeof fetch;
  now?: () => number;
  googleApi?: GoogleApiGateway;
}

export interface RelayBffApplication {
  server: Server;
  close: () => Promise<void>;
  googleApi: GoogleApiGateway;
}

function parsePort(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value.trim() === "") return fallback;
  if (!/^\d+$/.test(value)) throw new Error(`${name} must be a valid TCP port`);
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`${name} must be a valid TCP port`);
  return port;
}

function parseOptionalPositiveInteger(value: string | undefined, name: string): number | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  if (!/^\d+$/.test(value)) throw new Error(`${name} must be a positive integer`);
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1) throw new Error(`${name} must be a positive integer`);
  return number;
}

export function configFromEnvironment(env: NodeJS.ProcessEnv = process.env): RelayBffConfig {
  const missing = ["SUPABASE_PROJECT_URL", "SUPABASE_ANON_KEY", "RELAY_BFF_CAPABILITY"]
    .filter((name) => !env[name]?.trim());
  if (missing.length) throw new Error(`Missing required configuration: ${missing.join(", ")}`);

  const bffPort = parsePort(env.RELAY_BFF_PORT, DEFAULT_BFF_PORT, "RELAY_BFF_PORT");
  const githubAppId = env.RELAY_CONN_GITHUB_APP_ID?.trim();
  const githubAppPrivateKey = env.RELAY_CONN_GITHUB_APP_PRIVATE_KEY;
  const githubAppSlug = env.RELAY_CONN_GITHUB_APP_SLUG?.trim();
  const githubOrg = env.RELAY_CONN_GITHUB_ORG?.trim();
  const githubClientId = env.RELAY_CONN_GITHUB_CLIENT_ID?.trim();
  const githubClientSecret = env.RELAY_CONN_GITHUB_CLIENT_SECRET?.trim();
  const githubTokenEncryptionKey = env.RELAY_CONN_GITHUB_TOKEN_KEY?.trim() || env.RELAY_TOKEN_ENCRYPTION_KEY?.trim();
  const githubRedirectUri = env.RELAY_GITHUB_REDIRECT_URI?.trim();
  const notionClientId = env.RELAY_CONN_NOTION_CLIENT_ID?.trim();
  const notionClientSecret = env.RELAY_CONN_NOTION_CLIENT_SECRET?.trim();
  const notionTokenEncryptionKey = env.RELAY_CONN_NOTION_TOKEN_KEY?.trim() || env.RELAY_TOKEN_ENCRYPTION_KEY?.trim();
  const notionRedirectUri = env.RELAY_NOTION_REDIRECT_URI?.trim();
  const notionAllowedDatabaseIds = (env.RELAY_CONN_NOTION_ALLOWED_DATABASE_IDS ?? "")
    .split(",")
    .map((entry) => normalizeNotionId(entry))
    .filter((entry): entry is string => entry !== undefined);
  const slackClientId = env.RELAY_CONN_SLACK_CLIENT_ID?.trim();
  const slackClientSecret = env.RELAY_CONN_SLACK_CLIENT_SECRET?.trim();
  // One connector key for every store, on purpose: rotating it rotates Google,
  // Notion and Slack together instead of leaving a connector on a stale key.
  const slackTokenEncryptionKey = env.RELAY_TOKEN_ENCRYPTION_KEY?.trim();
  const slackRedirectUri = env.RELAY_SLACK_REDIRECT_URI?.trim();
  const driveMaxFileBytes = parseOptionalPositiveInteger(env.RELAY_DRIVE_MAX_FILE_BYTES, "RELAY_DRIVE_MAX_FILE_BYTES");
  const driveDocMaxChars = parseOptionalPositiveInteger(env.RELAY_DRIVE_DOC_MAX_CHARS, "RELAY_DRIVE_DOC_MAX_CHARS");
  const driveUploadFolderId = env.RELAY_DRIVE_UPLOAD_FOLDER_ID?.trim();
  return validateConfig({
    supabaseProjectUrl: env.SUPABASE_PROJECT_URL!,
    supabaseAnonKey: env.SUPABASE_ANON_KEY!,
    relayBffCapability: env.RELAY_BFF_CAPABILITY!,
    relayToolActorSecret: env.RELAY_TOOL_ACTOR_SECRET,
    relayMailMirrorCapability: env.RELAY_MAIL_MIRROR_CAPABILITY?.trim(),
    relayMailboxAddress: env.RELAY_MAILBOX_ADDRESS?.trim(),
    relayMailboxUserId: env.RELAY_MAILBOX_USER_ID?.trim(),
    relayBffPublicUrl: env.RELAY_BFF_PUBLIC_URL?.trim() || `http://localhost:${bffPort}`,
    bffPort,
    harnessPort: parsePort(env.RELAY_PORT, DEFAULT_RELAY_PORT, "RELAY_PORT"),
    uiPort: parsePort(env.RELAY_UI_PORT, DEFAULT_UI_PORT, "RELAY_UI_PORT"),
    googleOAuthClients: {
      gmail: {
        clientId: env[GOOGLE_SERVICE_REGISTRY.gmail.clientIdEnvironmentVariable]?.trim(),
        clientSecret: env[GOOGLE_SERVICE_REGISTRY.gmail.clientSecretEnvironmentVariable]?.trim(),
      },
      "google-calendar": {
        clientId: env[GOOGLE_SERVICE_REGISTRY["google-calendar"].clientIdEnvironmentVariable]?.trim(),
        clientSecret: env[GOOGLE_SERVICE_REGISTRY["google-calendar"].clientSecretEnvironmentVariable]?.trim(),
      },
      "google-drive": {
        clientId: env[GOOGLE_SERVICE_REGISTRY["google-drive"].clientIdEnvironmentVariable]?.trim(),
        clientSecret: env[GOOGLE_SERVICE_REGISTRY["google-drive"].clientSecretEnvironmentVariable]?.trim(),
      },
    },
    googleRedirectUri: env.RELAY_GOOGLE_REDIRECT_URI?.trim(),
    googleTokenEncryptionKey: env.RELAY_TOKEN_ENCRYPTION_KEY,
    ...(driveMaxFileBytes !== undefined ? { driveMaxFileBytes } : {}),
    ...(driveDocMaxChars !== undefined ? { driveDocMaxChars } : {}),
    ...(driveUploadFolderId ? { driveUploadFolderId } : {}),
    dataDir: env.RELAY_DATA_DIR?.trim() || join(homedir(), ".relay"),
    ...(githubAppId ? { githubAppId } : {}),
    ...(githubAppPrivateKey ? { githubAppPrivateKey } : {}),
    ...(githubAppSlug ? { githubAppSlug } : {}),
    ...(githubOrg ? { githubOrg } : {}),
    ...(githubClientId ? { githubClientId } : {}),
    ...(githubClientSecret ? { githubClientSecret } : {}),
    ...(githubTokenEncryptionKey ? { githubTokenEncryptionKey } : {}),
    ...(githubRedirectUri ? { githubRedirectUri } : {}),
    ...(notionClientId ? { notionClientId } : {}),
    ...(notionClientSecret ? { notionClientSecret } : {}),
    ...(notionTokenEncryptionKey ? { notionTokenEncryptionKey } : {}),
    ...(notionRedirectUri ? { notionRedirectUri } : {}),
    ...(notionAllowedDatabaseIds.length ? { notionAllowedDatabaseIds } : {}),
    ...(slackClientId ? { slackClientId } : {}),
    ...(slackClientSecret ? { slackClientSecret } : {}),
    ...(slackTokenEncryptionKey ? { slackTokenEncryptionKey } : {}),
    ...(slackRedirectUri ? { slackRedirectUri } : {}),
  });
}

function validateConfig(config: RelayBffConfig): RelayBffConfig {
  let projectUrl: URL;
  try {
    projectUrl = new URL(config.supabaseProjectUrl);
  } catch {
    throw new Error("SUPABASE_PROJECT_URL must be a valid HTTPS project URL");
  }
  if (
    projectUrl.protocol !== "https:" || projectUrl.username || projectUrl.password ||
    projectUrl.pathname !== "/" || projectUrl.search || projectUrl.hash
  ) throw new Error("SUPABASE_PROJECT_URL must be a valid HTTPS project URL");
  let publicUrl: URL;
  try {
    publicUrl = new URL(config.relayBffPublicUrl);
  } catch {
    throw new Error("RELAY_BFF_PUBLIC_URL must be a valid HTTP or HTTPS origin");
  }
  if (
    !["http:", "https:"].includes(publicUrl.protocol) || publicUrl.username || publicUrl.password ||
    publicUrl.pathname !== "/" || publicUrl.search || publicUrl.hash
  ) throw new Error("RELAY_BFF_PUBLIC_URL must be a valid HTTP or HTTPS origin");
  if (!config.supabaseAnonKey.trim()) throw new Error("SUPABASE_ANON_KEY is required");
  if (Buffer.byteLength(config.relayBffCapability) < 32) {
    throw new Error("RELAY_BFF_CAPABILITY must be at least 32 bytes");
  }
  if (config.relayMailMirrorCapability !== undefined &&
      Buffer.byteLength(config.relayMailMirrorCapability) < 32) {
    throw new Error("RELAY_MAIL_MIRROR_CAPABILITY must be at least 32 bytes");
  }
  for (const [name, port] of [["RELAY_BFF_PORT", config.bffPort], ["RELAY_PORT", config.harnessPort], ["RELAY_UI_PORT", config.uiPort]] as const) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`${name} must be a valid TCP port`);
  }
  if (config.sessionTtlMs !== undefined && (!Number.isFinite(config.sessionTtlMs) || config.sessionTtlMs <= 0)) {
    throw new Error("BFF session lifetime must be positive");
  }
  if (config.oauthStateTtlMs !== undefined && (
    !Number.isFinite(config.oauthStateTtlMs) || config.oauthStateTtlMs <= 0 ||
    config.oauthStateTtlMs > MAX_OAUTH_STATE_TTL_MS
  )) {
    throw new Error("OAuth state lifetime must be positive and no longer than 10 minutes");
  }
  return {
    ...config,
    supabaseProjectUrl: projectUrl.origin,
    relayBffPublicUrl: publicUrl.origin,
  };
}

function asJwtIdentity(payload: JWTPayload): VerifiedSupabaseIdentity {
  const subject = payload.sub;
  const email = payload.email;
  if (typeof subject !== "string" || !UUID_PATTERN.test(subject)) throw new Error("Invalid Supabase identity");
  if (
    typeof email !== "string" || email.length > 320 || email.trim() !== email ||
    !isCompanyEmail(email)
  ) throw new Error("Invalid Supabase identity");
  return { subject, email };
}

function asVerifiedIdentity(jwtIdentity: VerifiedSupabaseIdentity, profile: unknown): VerifiedSupabaseIdentity {
  const id = profile && typeof profile === "object" ? Reflect.get(profile, "id") : undefined;
  const email = profile && typeof profile === "object" ? Reflect.get(profile, "email") : undefined;
  const emailConfirmedAt = profile && typeof profile === "object"
    ? Reflect.get(profile, "email_confirmed_at")
    : undefined;
  const confirmedAt = profile && typeof profile === "object" ? Reflect.get(profile, "confirmed_at") : undefined;
  const hasCanonicalConfirmation = [emailConfirmedAt, confirmedAt].some(
    (value) => typeof value === "string" && value.length > 0,
  );
  if (
    id !== jwtIdentity.subject || typeof email !== "string" || email.length > 320 || email.trim() !== email ||
    email.toLowerCase() !== jwtIdentity.email.toLowerCase() ||
    !isCompanyEmail(email) || !hasCanonicalConfirmation
  ) throw new Error("Invalid Supabase identity");
  return { subject: jwtIdentity.subject, email, ...supabaseDisplayClaims(profile) };
}

/** Optional display claims from the provider metadata Supabase maintains.
 * Extracted from the user lookup the login already performs — never a new
 * request. Anything missing or malformed is omitted, never fatal: a sign-in
 * must not fail over a display name or photo. */
export function supabaseDisplayClaims(profile: unknown): Pick<VerifiedSupabaseIdentity, "displayName" | "avatarUrl"> {
  const metadata = profile && typeof profile === "object" ? Reflect.get(profile, "user_metadata") : undefined;
  const record = metadata && typeof metadata === "object" ? metadata as Record<string, unknown> : undefined;
  const firstString = (...keys: string[]): string | undefined => {
    for (const key of keys) {
      const value = record?.[key];
      if (typeof value === "string" && value.trim()) return value.trim();
    }
    return undefined;
  };
  const claims: Pick<VerifiedSupabaseIdentity, "displayName" | "avatarUrl"> = {};
  const displayName = firstString("full_name", "name");
  if (displayName && displayName.length <= 120) claims.displayName = displayName;
  const avatarUrl = firstString("avatar_url", "picture");
  if (avatarUrl && isPermittedAvatarUrl(avatarUrl)) claims.avatarUrl = avatarUrl;
  return claims;
}

/** Provider photos are untrusted display data even though Supabase vouched
 * for the login: allow only Google's image hosts over HTTPS, bounded length,
 * so a compromised metadata value cannot point the UI at an arbitrary host. */
const GOOGLE_AVATAR_HOST = /(^|\.)googleusercontent\.com$/i;
const MAX_AVATAR_URL_LENGTH = 2048;

export function isPermittedAvatarUrl(value: string): boolean {
  if (!value || value.length > MAX_AVATAR_URL_LENGTH) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return url.protocol === "https:" && GOOGLE_AVATAR_HOST.test(url.hostname);
}

export function createSupabaseJwtVerifier(options: {
  projectUrl: string;
  anonKey: string;
  fetcher?: typeof fetch;
  jwksFetcher?: typeof fetch;
  now?: () => number;
}): (accessToken: string) => Promise<VerifiedSupabaseIdentity> {
  const projectUrl = new URL(options.projectUrl);
  const issuer = `${projectUrl.origin}/auth/v1`;
  const jwksUrl = new URL(`${issuer}/.well-known/jwks.json`);
  const jwksFetcher = options.jwksFetcher ?? fetch;
  const fetcher = options.fetcher ?? fetch;
  const userUrl = new URL("/auth/v1/user", projectUrl);
  const jwks = createRemoteJWKSet(jwksUrl, {
    [customFetch]: (url, init) => jwksFetcher(url, init),
  });
  const now = options.now ?? Date.now;

  return async (accessToken) => {
    try {
      const { payload } = await jwtVerify(accessToken, jwks, {
        algorithms: ["ES256"],
        issuer,
        audience: "authenticated",
        currentDate: new Date(now()),
      });
      const jwtIdentity = asJwtIdentity(payload);
      const response = await fetcher(userUrl, {
        method: "GET",
        headers: {
          apikey: options.anonKey,
          authorization: `Bearer ${accessToken}`,
        },
        redirect: "error",
      });
      if (!response.ok) throw new Error("Supabase user lookup failed");
      const profile: unknown = await response.json();
      return asVerifiedIdentity(jwtIdentity, profile);
    } catch {
      throw new Error("Invalid Supabase identity");
    }
  };
}

class OAuthTransactions {
  private readonly transactions = new Map<string, OAuthTransaction>();
  private readonly now: () => number;
  private readonly ttlMs: number;

  constructor(now: () => number, ttlMs: number) {
    this.now = now;
    this.ttlMs = ttlMs;
  }

  create(): { state: string; codeVerifier: string } {
    this.prune();
    while (this.transactions.size >= MAX_PENDING_LOGINS) {
      const oldest = this.transactions.keys().next().value;
      if (oldest === undefined) break;
      this.transactions.delete(oldest);
    }
    let state: string;
    do state = randomBytes(32).toString("base64url"); while (this.transactions.has(state));
    const codeVerifier = randomBytes(32).toString("base64url");
    this.transactions.set(state, { codeVerifier, expiresAt: this.now() + this.ttlMs });
    return { state, codeVerifier };
  }

  consume(state: string): OAuthTransaction | undefined {
    this.prune();
    const transaction = this.transactions.get(state);
    this.transactions.delete(state);
    return transaction;
  }

  private prune(): void {
    const now = this.now();
    for (const [state, transaction] of this.transactions) {
      if (transaction.expiresAt <= now) this.transactions.delete(state);
    }
  }
}

interface GoogleOAuthTransaction {
  codeVerifier: string;
  expiresAt: number;
  service: GoogleService;
  userId: string;
  sessionId: string;
  clientId: string;
}

class GoogleOAuthTransactions {
  private readonly transactions = new Map<string, GoogleOAuthTransaction>();
  private readonly now: () => number;
  private readonly ttlMs: number;

  constructor(now: () => number, ttlMs: number) {
    this.now = now;
    this.ttlMs = ttlMs;
  }

  create(input: Omit<GoogleOAuthTransaction, "codeVerifier" | "expiresAt">): { state: string; codeVerifier: string } {
    this.prune();
    while (this.transactions.size >= MAX_PENDING_LOGINS) {
      const oldest = this.transactions.keys().next().value;
      if (oldest === undefined) break;
      this.transactions.delete(oldest);
    }
    let state: string;
    do state = randomBytes(32).toString("base64url"); while (this.transactions.has(state));
    const codeVerifier = randomBytes(32).toString("base64url");
    this.transactions.set(state, { ...input, codeVerifier, expiresAt: this.now() + this.ttlMs });
    return { state, codeVerifier };
  }

  get(state: string): GoogleOAuthTransaction | undefined {
    this.prune();
    return this.transactions.get(state);
  }

  consume(state: string): GoogleOAuthTransaction | undefined {
    const transaction = this.get(state);
    this.transactions.delete(state);
    return transaction;
  }

  private prune(): void {
    const now = this.now();
    for (const [state, transaction] of this.transactions) {
      if (transaction.expiresAt <= now) this.transactions.delete(state);
    }
  }
}

class BffSessions {
  private readonly sessions = new Map<string, BffSession>();
  private readonly now: () => number;
  private readonly ttlMs: number;

  constructor(now: () => number, ttlMs: number) {
    this.now = now;
    this.ttlMs = ttlMs;
  }

  create(identity: VerifiedSupabaseIdentity, relayToken: string, relaySessionId: string): { id: string; expiresAt: number } {
    this.prune();
    while (this.sessions.size >= MAX_LIVE_SESSIONS) {
      const oldest = this.sessions.keys().next().value;
      if (oldest === undefined) break;
      this.sessions.delete(oldest);
    }
    let id: string;
    do id = randomBytes(32).toString("base64url"); while (this.sessions.has(id));
    const expiresAt = this.now() + this.ttlMs;
    this.sessions.set(id, { ...identity, relayToken, relaySessionId, expiresAt });
    return { id, expiresAt };
  }

  get(id: string): BffSession | undefined {
    this.prune();
    return this.sessions.get(id);
  }

  delete(id: string): void {
    this.sessions.delete(id);
  }

  private prune(): void {
    const now = this.now();
    for (const [id, session] of this.sessions) {
      if (session.expiresAt <= now) this.sessions.delete(id);
    }
  }
}

function cookieValue(
  req: IncomingMessage,
  name = COOKIE_NAME,
  pattern = /^[A-Za-z0-9_-]{43}$/,
): string | undefined {
  const header = req.headers.cookie;
  if (typeof header !== "string" || header.length > 8192) return undefined;
  let result: string | undefined;
  for (const item of header.split(";")) {
    const separator = item.indexOf("=");
    if (separator < 0 || item.slice(0, separator).trim() !== name) continue;
    if (result !== undefined) return undefined;
    const candidate = item.slice(separator + 1).trim();
    if (!pattern.test(candidate)) return undefined;
    result = candidate;
  }
  return result;
}

function singleQueryValue(url: URL, key: string, pattern: RegExp): string | undefined {
  const values = url.searchParams.getAll(key);
  return values.length === 1 && pattern.test(values[0]!) ? values[0] : undefined;
}

function validCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysByMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= daysByMonth[month - 1]!;
}

function validRfc3339Timestamp(value: string): boolean {
  if (!RFC3339_PATTERN.test(value)) return false;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  return validCalendarDate(year, month, day) && Number.isFinite(Date.parse(value));
}

function calendarEventBounds(url: URL): { timeMin: string; timeMax: string } | undefined {
  const timeMin = singleQueryValue(url, "timeMin", RFC3339_PATTERN);
  const timeMax = singleQueryValue(url, "timeMax", RFC3339_PATTERN);
  if (!timeMin || !timeMax || !validRfc3339Timestamp(timeMin) || !validRfc3339Timestamp(timeMax)) return undefined;
  const min = Date.parse(timeMin);
  const max = Date.parse(timeMax);
  if (!Number.isFinite(min) || !Number.isFinite(max) || max <= min || max - min > 366 * 24 * 60 * 60_000) {
    return undefined;
  }
  return { timeMin, timeMax };
}

function safeCalendarEventTime(value: unknown): GoogleCalendarEventTime | undefined {
  if (!value || typeof value !== "object") return undefined;
  const dateTime = Reflect.get(value, "dateTime");
  const date = Reflect.get(value, "date");
  if (typeof dateTime === "string" && dateTime.length <= 64 && validRfc3339Timestamp(dateTime)) {
    return { dateTime };
  }
  if (typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date) &&
    validCalendarDate(Number(date.slice(0, 4)), Number(date.slice(5, 7)), Number(date.slice(8, 10))) &&
    Number.isFinite(Date.parse(`${date}T00:00:00Z`))) {
    return { date };
  }
  return undefined;
}

function safeCalendarEvent(
  account: { id: string; email: string },
  value: unknown,
): GoogleCalendarEvent | undefined {
  if (!value || typeof value !== "object") return undefined;
  const eventId = Reflect.get(value, "id");
  const rawStart = Reflect.get(value, "start");
  const rawEnd = Reflect.get(value, "end");
  const start = safeCalendarEventTime(rawStart);
  const end = safeCalendarEventTime(rawEnd);
  if (
    typeof eventId !== "string" || !eventId || eventId.length > 1024 || !start || !end ||
    ("date" in start) !== ("date" in end)
  ) return undefined;

  const rawStatus = Reflect.get(value, "status");
  const status = rawStatus === "cancelled" || rawStatus === "tentative" ? rawStatus : "confirmed";
  const rawTitle = Reflect.get(value, "summary");
  const rawDescription = Reflect.get(value, "description");
  const rawLink = Reflect.get(value, "htmlLink");
  const rawZone = Reflect.get(rawStart as object, "timeZone") ?? Reflect.get(rawEnd as object, "timeZone");
  const event: GoogleCalendarEvent = {
    id: `${account.id}:${eventId}`,
    accountId: account.id,
    accountEmail: account.email,
    eventId,
    title: typeof rawTitle === "string" && rawTitle.trim() ? rawTitle.slice(0, 500) : "Untitled event",
    status,
    start,
    end,
    allDay: "date" in start,
  };
  if (typeof rawDescription === "string" && rawDescription) event.description = rawDescription.slice(0, 4000);
  if (typeof rawLink === "string" && rawLink.length <= 2048) {
    try {
      if (new URL(rawLink).protocol === "https:") event.htmlLink = rawLink;
    } catch {
      // Omit malformed provider links from the UI response.
    }
  }
  if (typeof rawZone === "string" && rawZone.length <= 128) event.timeZone = rawZone;
  return event;
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.end(JSON.stringify(body));
}

function reject(req: IncomingMessage, res: ServerResponse, status: number, message: string): void {
  req.resume();
  json(res, status, { error: message });
}

function appendSetCookie(res: ServerResponse, cookie: string): void {
  const existing = res.getHeader("set-cookie");
  const cookies = Array.isArray(existing) ? existing.map(String) : existing === undefined ? [] : [String(existing)];
  res.setHeader("set-cookie", [...cookies, cookie]);
}

function cookieSecurity(publicUrl: URL): string {
  return publicUrl.protocol === "https:" ? "; Secure" : "";
}

function setOAuthStateCookie(res: ServerResponse, state: string, ttlMs: number, publicUrl: URL): void {
  const maxAge = Math.max(1, Math.floor(ttlMs / 1000));
  appendSetCookie(
    res,
    `${OAUTH_STATE_COOKIE_NAME}=${state}; Path=/auth/callback; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${cookieSecurity(publicUrl)}`,
  );
}

function clearOAuthStateCookie(res: ServerResponse, publicUrl: URL): void {
  appendSetCookie(
    res,
    `${OAUTH_STATE_COOKIE_NAME}=; Path=/auth/callback; HttpOnly; SameSite=Lax; Max-Age=0${cookieSecurity(publicUrl)}`,
  );
}

function googleOAuthStateCookieName(service: GoogleService): string {
  return `${GOOGLE_OAUTH_STATE_COOKIE_PREFIX}${service.replace("-", "_")}`;
}

function signedGoogleOAuthState(state: string, service: GoogleService, signingKey: string): string {
  const signature = createHmac("sha256", signingKey).update(`${service}\0${state}`).digest("base64url");
  return `${state}.${signature}`;
}

function googleOAuthStateCookieValue(req: IncomingMessage, service: GoogleService, signingKey: string): string | undefined {
  const candidate = cookieValue(
    req,
    googleOAuthStateCookieName(service),
    /^([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{43})$/,
  );
  if (!candidate) return undefined;
  const [state, signature] = candidate.split(".");
  if (!state || !signature) return undefined;
  const expected = createHmac("sha256", signingKey).update(`${service}\0${state}`).digest();
  const received = Buffer.from(signature, "base64url");
  return received.toString("base64url") === signature && received.length === expected.length && timingSafeEqual(received, expected)
    ? state
    : undefined;
}

function setGoogleOAuthStateCookie(
  res: ServerResponse,
  service: GoogleService,
  state: string,
  signingKey: string,
  ttlMs: number,
  publicUrl: URL,
): void {
  const maxAge = Math.max(1, Math.floor(ttlMs / 1000));
  appendSetCookie(
    res,
    `${googleOAuthStateCookieName(service)}=${signedGoogleOAuthState(state, service, signingKey)}; Path=/api/google/oauth/callback; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${cookieSecurity(publicUrl)}`,
  );
}

function clearGoogleOAuthStateCookie(res: ServerResponse, service: GoogleService, publicUrl: URL): void {
  appendSetCookie(
    res,
    `${googleOAuthStateCookieName(service)}=; Path=/api/google/oauth/callback; HttpOnly; SameSite=Lax; Max-Age=0${cookieSecurity(publicUrl)}`,
  );
}

function setSessionCookie(res: ServerResponse, id: string, ttlMs: number, publicUrl: URL): void {
  const maxAge = Math.max(1, Math.floor(ttlMs / 1000));
  appendSetCookie(res, `${COOKIE_NAME}=${id}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${cookieSecurity(publicUrl)}`);
}

function clearSessionCookie(res: ServerResponse, publicUrl: URL): void {
  appendSetCookie(res, `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${cookieSecurity(publicUrl)}`);
}

function isLocalHost(hostname: string): boolean {
  return ["127.0.0.1", "localhost", "::1", "[::1]"].includes(hostname);
}

function isAllowedUiOrigin(origin: string, publicUiOrigin: string, uiPort: number): boolean {
  try {
    const parsed = new URL(origin);
    const port = parsed.port ? Number(parsed.port) : (parsed.protocol === "https:" ? 443 : 80);
    const validOrigin = parsed.username === "" && parsed.password === "" &&
      parsed.pathname === "/" && !parsed.search && !parsed.hash;
    return validOrigin && (parsed.origin === publicUiOrigin ||
      (parsed.protocol === "http:" && port === uiPort && isLocalHost(parsed.hostname)));
  } catch {
    return false;
  }
}

const REQUEST_HOP_HEADERS = new Set([
  "connection", "content-length", "expect", "host", "keep-alive", "proxy-authenticate",
  "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", "via",
  "authorization", "apikey", "cookie", "forwarded", "x-api-key", "x-forwarded-for", "x-forwarded-host",
  "x-forwarded-port", "x-forwarded-prefix", "x-forwarded-proto", "x-real-ip",
]);

const RESPONSE_HOP_HEADERS = new Set([
  "connection", "content-encoding", "content-length", "keep-alive", "proxy-authenticate",
  "proxy-authorization", "set-cookie", "te", "trailer", "transfer-encoding", "upgrade",
]);

function requestHeaders(req: IncomingMessage, harnessOrigin: string): Headers | undefined {
  const headers = new Headers();
  for (const [name, rawValue] of Object.entries(req.headers)) {
    const lowerName = name.toLowerCase();
    if (REQUEST_HOP_HEADERS.has(lowerName) || lowerName.startsWith("x-supabase-") || rawValue === undefined) continue;
    const values = Array.isArray(rawValue) ? rawValue : [rawValue];
    headers.set(name, values.join(", "));
  }

  const origin = req.headers.origin;
  if (origin !== undefined) {
    if (typeof origin !== "string") return undefined;
    headers.set("origin", harnessOrigin);
  }
  return headers;
}

async function sendUpstreamResponse(req: IncomingMessage, res: ServerResponse, response: Response, upstreamOrigin: string): Promise<void> {
  res.statusCode = response.status;
  for (const [name, value] of response.headers) {
    if (RESPONSE_HOP_HEADERS.has(name.toLowerCase())) continue;
    if (name.toLowerCase() === "location") {
      try {
        const location = new URL(value, upstreamOrigin);
        res.setHeader(name, location.origin === upstreamOrigin ? `${location.pathname}${location.search}${location.hash}` : value);
      } catch {
        res.setHeader(name, value);
      }
      continue;
    }
    res.setHeader(name, value);
  }
  if (req.method === "HEAD" || response.body === null || response.status === 204 || response.status === 304) {
    req.resume();
    res.end();
    return;
  }
  try {
    await pipeline(Readable.fromWeb(response.body as unknown as NodeReadableStream<Uint8Array>), res);
  } catch {
    if (!res.destroyed) res.destroy();
  }
}

function hasRequestBody(req: IncomingMessage): boolean {
  return req.headers["content-length"] !== undefined || req.headers["transfer-encoding"] !== undefined;
}

const GOOGLE_AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_USERINFO_URL = "https://openidconnect.googleapis.com/v1/userinfo";
const GOOGLE_REVOKE_URL = "https://oauth2.googleapis.com/revoke";

function googleRedirectUri(config: RelayBffConfig, publicUrl: URL): URL | undefined {
  if (!config.googleRedirectUri) return undefined;
  try {
    const redirectUri = new URL(config.googleRedirectUri);
    if (
      !["http:", "https:"].includes(redirectUri.protocol) || redirectUri.username || redirectUri.password ||
      redirectUri.origin !== publicUrl.origin || redirectUri.pathname !== "/api/google/oauth/callback" ||
      redirectUri.search || redirectUri.hash
    ) return undefined;
    return redirectUri;
  } catch {
    return undefined;
  }
}

function googleServiceConfigured(
  service: GoogleService,
  registry: Record<GoogleService, GoogleServiceClient>,
  config: RelayBffConfig,
  publicUrl: URL,
): boolean {
  const client = registry[service];
  if (!client.clientId?.trim() || !client.clientSecret?.trim() || !googleRedirectUri(config, publicUrl)) return false;
  try {
    parseTokenEncryptionKey(config.googleTokenEncryptionKey);
    return true;
  } catch {
    return false;
  }
}

function googleServiceStatus(
  registry: Record<GoogleService, GoogleServiceClient>,
  config: RelayBffConfig,
  publicUrl: URL,
): Record<GoogleService, boolean> {
  return {
    gmail: googleServiceConfigured("gmail", registry, config, publicUrl),
    "google-calendar": googleServiceConfigured("google-calendar", registry, config, publicUrl),
    "google-drive": googleServiceConfigured("google-drive", registry, config, publicUrl),
  };
}

function googleUserIdentity(value: unknown): { sub: string; email: string } | undefined {
  if (!value || typeof value !== "object") return undefined;
  const sub = Reflect.get(value, "sub");
  const email = Reflect.get(value, "email");
  const verified = Reflect.get(value, "email_verified");
  if (
    typeof sub !== "string" || !sub || sub.length > 255 ||
    typeof email !== "string" || email.length > 320 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
    verified !== true
  ) return undefined;
  return { sub, email };
}

/** Sign-in and connector calls are the ones that fail silently, so record their
 * outcome. Only the path is ever logged: the query string carries OAuth codes. */
const AUTH_LOG_PATHS = /^\/(?:auth|api\/google|api\/slack|api\/internal)\b/;

function logAuthRequest(_req: IncomingMessage, res: ServerResponse, method: string, pathname: string): void {
  if (!AUTH_LOG_PATHS.test(pathname)) return;
  res.on("finish", () => {
    console.log(`[relay-bff] ${method} ${pathname} -> ${res.statusCode}`);
  });
}

function isAllowedRequestOrigin(req: IncomingMessage, publicUrl: URL, uiPort: number): boolean {
  const origin = req.headers.origin;
  return origin === undefined || (
    typeof origin === "string" && isAllowedUiOrigin(origin, publicUrl.origin, uiPort)
  );
}

async function proxyRequest(options: {
  req: IncomingMessage;
  res: ServerResponse;
  target: URL;
  relayToken?: string;
  fetcher: typeof fetch;
  origin?: string;
}): Promise<void> {
  const { req, res, target, relayToken, fetcher, origin } = options;
  const headers = requestHeaders(req, origin ?? target.origin);
  if (!headers) {
    reject(req, res, 403, "forbidden");
    return;
  }
  if (relayToken !== undefined) headers.set("authorization", `Bearer ${relayToken}`);
  const method = req.method ?? "GET";
  const requestInit: RequestInit & { duplex?: "half" } = { method, headers, redirect: "manual" };
  if (method !== "GET" && method !== "HEAD" && hasRequestBody(req)) {
    requestInit.body = Readable.toWeb(req) as ReadableStream<Uint8Array>;
    requestInit.duplex = "half";
  }

  const abort = new AbortController();
  const onAborted = () => abort.abort();
  const onClosed = () => { if (!res.writableEnded) abort.abort(); };
  req.once("aborted", onAborted);
  res.once("close", onClosed);
  try {
    const upstream = await fetcher(target, { ...requestInit, signal: abort.signal });
    await sendUpstreamResponse(req, res, upstream, target.origin);
  } catch {
    if (!res.headersSent) json(res, 502, { error: "upstream service unavailable" });
    else if (!res.destroyed) res.destroy();
  } finally {
    req.off("aborted", onAborted);
    res.off("close", onClosed);
  }
}

export function createRelayBff(options: BffOptions): RelayBffApplication {
  const config = validateConfig(options.config);
  const fetcher = options.fetcher ?? fetch;
  const now = options.now ?? Date.now;
  const sessionTtlMs = config.sessionTtlMs ?? SESSION_TTL_MS;
  const oauthStateTtlMs = config.oauthStateTtlMs ?? OAUTH_STATE_TTL_MS;
  const supabaseTokenUrl = new URL("/auth/v1/token?grant_type=pkce", config.supabaseProjectUrl);
  const supabaseAuthorizeUrl = new URL("/auth/v1/authorize", config.supabaseProjectUrl);
  const publicUrl = new URL(config.relayBffPublicUrl);
  const harnessOrigin = `http://127.0.0.1:${config.harnessPort}`;
  const harnessBase = new URL(harnessOrigin);
  const bffOrigin = publicUrl.origin;
  const uiLocation = isLocalHost(publicUrl.hostname)
    ? `http://localhost:${config.uiPort}/`
    : `${publicUrl.origin}/`;
  const transactions = new OAuthTransactions(now, oauthStateTtlMs);
  const googleTransactions = new GoogleOAuthTransactions(now, oauthStateTtlMs);
  const sessions = new BffSessions(now, sessionTtlMs);
  const googleRegistry = createGoogleServiceRegistry(config.googleOAuthClients);
  const googleStore = new GoogleConnectionStore({
    dataDir: config.dataDir,
    encryptionKey: config.googleTokenEncryptionKey,
  });
  const driveUploads = new DriveUploadStore({ dataDir: config.dataDir ?? join(homedir(), ".relay"), now });
  const googleApi = options.googleApi ?? new GoogleApiGateway({
    connectionStore: googleStore,
    clients: googleRegistry,
    redirectUri: googleRedirectUri(config, publicUrl)?.toString(),
  });
  const githubUsers = new GitHubUserConnectionStore({
    dataDir: config.dataDir,
    encryptionKey: config.githubTokenEncryptionKey,
    now,
  });
  const githubApp = config.githubAppId && config.githubAppPrivateKey
    ? new GitHubAppGateway({ appId: config.githubAppId, privateKey: config.githubAppPrivateKey, fetcher })
    : undefined;
  const githubInstallUrl = config.githubAppSlug
    ? `${GITHUB_INSTALL_BASE}/${config.githubAppSlug}/installations/new`
    : undefined;
  const githubOAuthConfigured = Boolean(
    config.githubClientId && config.githubClientSecret && config.githubTokenEncryptionKey && githubApp,
  );
  const githubTransactions = new Map<string, {
    userId: string;
    sessionId: string;
    codeVerifier: string;
    redirectUri: string;
    expiresAt: number;
  }>();
  const githubTokenRefreshes = new Map<string, Promise<string | undefined>>();
  const githubUserTokenFor = async (userId: string): Promise<string | undefined> => {
    const running = githubTokenRefreshes.get(userId);
    if (running) return running;
    const task = (async () => {
      const record = await githubUsers.tokensFor(userId);
      if (!record || record.connection.reauthRequired) return undefined;
      if (record.connection.accessExpiresAt - 60_000 > now()) return record.accessToken;
      if (!record.refreshToken || !config.githubClientId || !config.githubClientSecret || !githubApp) {
        await githubUsers.markReauthRequired(userId);
        return undefined;
      }
      try {
        const refreshed = await githubApp.refreshUserToken({
          clientId: config.githubClientId,
          clientSecret: config.githubClientSecret,
          refreshToken: record.refreshToken,
        });
        await githubUsers.updateTokens({
          userId,
          accessToken: refreshed.accessToken,
          ...(refreshed.refreshToken ? { refreshToken: refreshed.refreshToken } : {}),
          accessExpiresAt: refreshed.accessExpiresAt,
          refreshExpiresAt: refreshed.refreshExpiresAt,
        });
        return refreshed.accessToken;
      } catch {
        await githubUsers.markReauthRequired(userId);
        return undefined;
      }
    })().finally(() => {
      githubTokenRefreshes.delete(userId);
    });
    githubTokenRefreshes.set(userId, task);
    return task;
  };
  const notionConnections = new NotionConnectionStore({
    dataDir: config.dataDir,
    encryptionKey: config.notionTokenEncryptionKey,
  });
  const notionConfigured = Boolean(
    config.notionClientId && config.notionClientSecret && config.notionTokenEncryptionKey,
  );
  const notionTransactions = new Map<string, { userId: string; sessionId: string; redirectUri: string; expiresAt: number }>();
  const slackConnections = new SlackConnectionStore({
    dataDir: config.dataDir,
    encryptionKey: config.slackTokenEncryptionKey,
  });
  const slackConfigured = Boolean(
    config.slackClientId && config.slackClientSecret && config.slackTokenEncryptionKey,
  );
  const slackTransactions = new Map<string, { userId: string; sessionId: string; redirectUri: string; expiresAt: number }>();
  console.log(`[relay-bff] slack connector ${slackConfigured ? "configured" : "not configured (set RELAY_CONN_SLACK_CLIENT_ID and _SECRET)"}`);
  const verifySupabaseToken = createSupabaseJwtVerifier({
    projectUrl: config.supabaseProjectUrl,
    anonKey: config.supabaseAnonKey,
    fetcher,
    jwksFetcher: options.jwksFetcher,
    now,
  });

  const handleGoogleOAuthCallback = async (req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> => {
    res.setHeader("cache-control", "no-store");
    const state = singleQueryValue(url, "state", /^[A-Za-z0-9_-]{43}$/);
    const transaction = state ? googleTransactions.get(state) : undefined;
    if (!state || !transaction) {
      reject(req, res, 400, "Google connection could not be completed");
      return;
    }
    const stateCookie = googleOAuthStateCookieValue(req, transaction.service, config.relayBffCapability);
    if (stateCookie !== state) {
      reject(req, res, 400, "Google connection could not be completed");
      return;
    }
    googleTransactions.consume(state);
    clearGoogleOAuthStateCookie(res, transaction.service, publicUrl);

    const activeSessionId = cookieValue(req);
    const activeSession = activeSessionId ? sessions.get(activeSessionId) : undefined;
    if (
      activeSessionId !== transaction.sessionId || !activeSession ||
      activeSession.subject !== transaction.userId
    ) {
      reject(req, res, 401, "The sign-in session changed; reconnect Google");
      return;
    }

    const client = googleRegistry[transaction.service];
    const redirectUri = googleRedirectUri(config, publicUrl);
    if (
      !client.clientId || !client.clientSecret || client.clientId !== transaction.clientId ||
      !redirectUri || !googleServiceConfigured(transaction.service, googleRegistry, config, publicUrl)
    ) {
      reject(req, res, 503, "Google service is not configured");
      return;
    }
    const code = singleQueryValue(url, "code", OAUTH_CODE_PATTERN);
    if (url.searchParams.has("error") || !code) {
      reject(req, res, 400, "Google connection could not be completed");
      return;
    }

    let accessToken: string;
    let refreshToken: string | undefined;
    let grantedScopes: string[] | undefined;
    try {
      const exchanged = await fetcher(GOOGLE_TOKEN_URL, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          code,
          client_id: client.clientId,
          client_secret: client.clientSecret,
          redirect_uri: redirectUri.toString(),
          grant_type: "authorization_code",
          code_verifier: transaction.codeVerifier,
        }),
        redirect: "error",
      });
      if (!exchanged.ok) throw new Error("Google token exchange failed");
      const tokenBody: unknown = await exchanged.json();
      const candidateAccessToken = tokenBody && typeof tokenBody === "object" ? Reflect.get(tokenBody, "access_token") : undefined;
      const candidateRefreshToken = tokenBody && typeof tokenBody === "object" ? Reflect.get(tokenBody, "refresh_token") : undefined;
      const candidateScopes = tokenBody && typeof tokenBody === "object" ? Reflect.get(tokenBody, "scope") : undefined;
      if (typeof candidateAccessToken !== "string" || candidateAccessToken.length < 1 || candidateAccessToken.length > 16_384) {
        throw new Error("Google token exchange failed");
      }
      if (
        candidateRefreshToken !== undefined &&
        (typeof candidateRefreshToken !== "string" || candidateRefreshToken.length > 16_384)
      ) {
        throw new Error("Google token exchange failed");
      }
      if (candidateScopes !== undefined && (typeof candidateScopes !== "string" || candidateScopes.length > 16_384)) {
        throw new Error("Google token exchange failed");
      }
      if (typeof candidateScopes === "string") {
        grantedScopes = candidateScopes.trim().split(/\s+/).filter(Boolean);
        if (!grantedScopes.length) throw new Error("Google token exchange failed");
      }
      accessToken = candidateAccessToken;
      refreshToken = typeof candidateRefreshToken === "string" && candidateRefreshToken.length > 0
        ? candidateRefreshToken
        : undefined;
    } catch {
      reject(req, res, 401, "Google connection could not be completed");
      return;
    }

    let googleIdentity: { sub: string; email: string } | undefined;
    try {
      const userInfoResponse = await fetcher(GOOGLE_USERINFO_URL, {
        method: "GET",
        headers: { authorization: `Bearer ${accessToken}` },
        redirect: "error",
      });
      if (!userInfoResponse.ok) throw new Error("Google userinfo lookup failed");
      googleIdentity = googleUserIdentity(await userInfoResponse.json());
    } catch {
      reject(req, res, 401, "Google account email could not be verified");
      return;
    }
    if (!googleIdentity) {
      reject(req, res, 401, "Google account email could not be verified");
      return;
    }

    try {
      await googleStore.save({
        userId: transaction.userId,
        service: transaction.service,
        googleSub: googleIdentity.sub,
        email: googleIdentity.email,
        refreshToken,
        scopes: grantedScopes,
        now: now(),
      });
    } catch (error) {
      if (error instanceof MissingGoogleRefreshTokenError) {
        reject(req, res, 400, "Google did not return a refresh token. Reconnect and approve consent.");
        return;
      }
      reject(req, res, 500, "Google connection could not be saved");
      return;
    }

    res.statusCode = 303;
    const connectedLocation = new URL(uiLocation);
    connectedLocation.searchParams.set("connections", "connected");
    res.setHeader("location", connectedLocation.toString());
    res.end();
  };

  const setGitHubStateCookie = (res: ServerResponse, state: string): void => {
    const maxAge = Math.max(1, Math.floor(oauthStateTtlMs / 1000));
    appendSetCookie(
      res,
      `${GITHUB_OAUTH_STATE_COOKIE}=${state}; Path=/api/github/callback; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${cookieSecurity(publicUrl)}`,
    );
  };
  const clearGitHubStateCookie = (res: ServerResponse): void => {
    appendSetCookie(
      res,
      `${GITHUB_OAUTH_STATE_COOKIE}=; Path=/api/github/callback; HttpOnly; SameSite=Lax; Max-Age=0${cookieSecurity(publicUrl)}`,
    );
  };
  const githubCallbackUri = (): URL => new URL(
    config.githubRedirectUri ?? `${publicUrl.origin}/api/github/callback`,
  );
  const createGitHubState = (userId: string, sessionId: string, redirectUri: string): { state: string; codeVerifier: string; codeChallenge: string } => {
    if (githubTransactions.size >= MAX_PENDING_LOGINS) {
      const oldest = githubTransactions.keys().next().value;
      if (oldest !== undefined) githubTransactions.delete(oldest);
    }
    const state = randomBytes(32).toString("base64url");
    const codeVerifier = randomBytes(48).toString("base64url");
    const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
    githubTransactions.set(state, {
      userId,
      sessionId,
      codeVerifier,
      redirectUri,
      expiresAt: now() + oauthStateTtlMs,
    });
    return { state, codeVerifier, codeChallenge };
  };

  const notionCallbackUri = (): URL => new URL(
    config.notionRedirectUri ?? `${publicUrl.origin}/api/notion/callback`,
  );
  const setNotionStateCookie = (res: ServerResponse, state: string): void => {
    const maxAge = Math.floor(oauthStateTtlMs / 1000);
    appendSetCookie(
      res,
      `${NOTION_OAUTH_STATE_COOKIE}=${state}; Path=/api/notion/callback; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${cookieSecurity(publicUrl)}`,
    );
  };
  const clearNotionStateCookie = (res: ServerResponse): void => {
    appendSetCookie(
      res,
      `${NOTION_OAUTH_STATE_COOKIE}=; Path=/api/notion/callback; HttpOnly; SameSite=Lax; Max-Age=0${cookieSecurity(publicUrl)}`,
    );
  };
  const createNotionState = (userId: string, sessionId: string, redirectUri: string): string => {
    if (notionTransactions.size >= MAX_PENDING_LOGINS) {
      const oldest = notionTransactions.keys().next().value;
      if (oldest !== undefined) notionTransactions.delete(oldest);
    }
    const state = randomBytes(32).toString("base64url");
    notionTransactions.set(state, { userId, sessionId, redirectUri, expiresAt: now() + oauthStateTtlMs });
    return state;
  };

  const slackCallbackUri = (): URL => new URL(
    config.slackRedirectUri ?? `${publicUrl.origin}/api/slack/callback`,
  );
  const setSlackStateCookie = (res: ServerResponse, state: string): void => {
    const maxAge = Math.floor(oauthStateTtlMs / 1000);
    appendSetCookie(
      res,
      `${SLACK_OAUTH_STATE_COOKIE}=${state}; Path=/api/slack/callback; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${cookieSecurity(publicUrl)}`,
    );
  };
  const clearSlackStateCookie = (res: ServerResponse): void => {
    appendSetCookie(
      res,
      `${SLACK_OAUTH_STATE_COOKIE}=; Path=/api/slack/callback; HttpOnly; SameSite=Lax; Max-Age=0${cookieSecurity(publicUrl)}`,
    );
  };
  const createSlackState = (userId: string, sessionId: string, redirectUri: string): string => {
    if (slackTransactions.size >= MAX_PENDING_LOGINS) {
      const oldest = slackTransactions.keys().next().value;
      if (oldest !== undefined) slackTransactions.delete(oldest);
    }
    const state = randomBytes(32).toString("base64url");
    slackTransactions.set(state, { userId, sessionId, redirectUri, expiresAt: now() + oauthStateTtlMs });
    return state;
  };

  /** Slack OAuth callback. Same binding as Notion's: the state must match its
   * HttpOnly cookie and the live session, so a stolen state cannot attach a
   * workspace to another account. Only the person's user token is stored; the
   * bot half of the OAuth response is ignored. */
  const handleSlackCallback = async (req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> => {
    res.setHeader("cache-control", "no-store");
    clearSlackStateCookie(res);
    const state = url.searchParams.get("state");
    const cookieState = cookieValue(req, SLACK_OAUTH_STATE_COOKIE);
    const transaction = state && cookieState === state ? slackTransactions.get(state) : undefined;
    if (state) slackTransactions.delete(state);
    if (!transaction || transaction.expiresAt <= now() || !slackConfigured) {
      reject(req, res, 400, "Slack connection could not be completed");
      return;
    }
    const activeId = cookieValue(req);
    const activeSession = activeId ? sessions.get(activeId) : undefined;
    if (activeId !== transaction.sessionId || !activeSession || activeSession.subject !== transaction.userId) {
      reject(req, res, 401, "Slack connection could not be completed");
      return;
    }
    const code = singleQueryValue(url, "code", OAUTH_CODE_PATTERN);
    if (url.searchParams.has("error") || !code) {
      reject(req, res, 400, "Slack connection could not be completed");
      return;
    }
    try {
      const exchanged = await exchangeSlackCode({
        code,
        redirectUri: transaction.redirectUri,
        clientId: config.slackClientId!,
        clientSecret: config.slackClientSecret!,
        fetcher,
      });
      await slackConnections.save({
        userId: transaction.userId,
        teamId: exchanged.teamId,
        ...(exchanged.teamName ? { teamName: exchanged.teamName } : {}),
        ...(exchanged.slackUserId ? { slackUserId: exchanged.slackUserId } : {}),
        ...(exchanged.scopes ? { scopes: exchanged.scopes } : {}),
        accessToken: exchanged.accessToken,
        now: now(),
      });
    } catch {
      reject(req, res, 502, "Slack connection could not be saved");
      return;
    }
    res.statusCode = 303;
    const connectedLocation = new URL(uiLocation);
    connectedLocation.searchParams.set("connections", "connected");
    res.setHeader("location", connectedLocation.toString());
    res.end();
  };

  /** Notion OAuth callback. Mirrors the GitHub callback's binding: the state
   * must match its HttpOnly cookie and the *live* session, so a stolen state
   * cannot attach a workspace to another account. */
  const handleNotionCallback = async (req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> => {
    res.setHeader("cache-control", "no-store");
    clearNotionStateCookie(res);
    const state = url.searchParams.get("state");
    const cookieState = cookieValue(req, NOTION_OAUTH_STATE_COOKIE);
    const transaction = state && cookieState === state ? notionTransactions.get(state) : undefined;
    if (state) notionTransactions.delete(state);
    if (!transaction || transaction.expiresAt <= now() || !notionConfigured) {
      reject(req, res, 400, "Notion connection could not be completed");
      return;
    }
    const activeId = cookieValue(req);
    const activeSession = activeId ? sessions.get(activeId) : undefined;
    if (activeId !== transaction.sessionId || !activeSession || activeSession.subject !== transaction.userId) {
      reject(req, res, 401, "Notion connection could not be completed");
      return;
    }
    const code = singleQueryValue(url, "code", OAUTH_CODE_PATTERN);
    if (url.searchParams.has("error") || !code) {
      reject(req, res, 400, "Notion connection could not be completed");
      return;
    }
    try {
      const exchanged = await exchangeNotionToken({
        code,
        redirectUri: transaction.redirectUri,
        clientId: config.notionClientId!,
        clientSecret: config.notionClientSecret!,
        fetcher,
      });
      await notionConnections.save({
        userId: transaction.userId,
        workspaceId: exchanged.workspaceId,
        ...(exchanged.workspaceName ? { workspaceName: exchanged.workspaceName } : {}),
        ...(exchanged.notionUserId ? { notionUserId: exchanged.notionUserId } : {}),
        accessToken: exchanged.accessToken,
        now: now(),
      });
    } catch {
      reject(req, res, 502, "Notion connection could not be saved");
      return;
    }
    res.statusCode = 303;
    const connectedLocation = new URL(uiLocation);
    connectedLocation.searchParams.set("connections", "connected");
    res.setHeader("location", connectedLocation.toString());
    res.end();
  };

  /** GitHub user authorization callback. The App install/update redirect may
   * also arrive here with no code; that is not a user authorization, so it
   * only sends the person back to Relay to connect their own account. The
   * user token is the one credential every GitHub action uses. */
  const handleGitHubCallback = async (req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> => {
    res.setHeader("cache-control", "no-store");
    clearGitHubStateCookie(res);
    const state = url.searchParams.get("state");
    const cookieState = cookieValue(req, GITHUB_OAUTH_STATE_COOKIE);
    const transaction = state && cookieState === state ? githubTransactions.get(state) : undefined;
    if (state) githubTransactions.delete(state);
    if (!transaction || transaction.expiresAt <= now() || !githubApp) {
      reject(req, res, 400, "GitHub connection could not be completed");
      return;
    }
    const activeId = cookieValue(req);
    const activeSession = activeId ? sessions.get(activeId) : undefined;
    if (activeId !== transaction.sessionId || !activeSession || activeSession.subject !== transaction.userId) {
      reject(req, res, 401, "GitHub connection could not be completed");
      return;
    }
    const code = url.searchParams.get("code");
    if (!code) {
      // The App install/update redirect can reach this route without a code.
      // It only means the App was installed; the person still connects their
      // own account, which is the credential every GitHub action uses.
      res.statusCode = 303;
      const installLocation = new URL(uiLocation);
      installLocation.searchParams.set("connections", url.searchParams.get("setup_action") === "update" ? "updated" : "installed");
      res.setHeader("location", installLocation.toString());
      res.end();
      return;
    }
    if (!githubOAuthConfigured) {
      reject(req, res, 503, "GitHub OAuth is not configured");
      return;
    }
    try {
      const tokens = await githubApp.exchangeUserCode({
        clientId: config.githubClientId!,
        clientSecret: config.githubClientSecret!,
        code,
        redirectUri: transaction.redirectUri,
        codeVerifier: transaction.codeVerifier,
      });
      const identity = await githubApp.getUser(tokens.accessToken);
      await githubUsers.save({
        userId: transaction.userId,
        githubUserId: identity.id,
        login: identity.login,
        accessToken: tokens.accessToken,
        ...(tokens.refreshToken ? { refreshToken: tokens.refreshToken } : {}),
        accessExpiresAt: tokens.accessExpiresAt,
        refreshExpiresAt: tokens.refreshExpiresAt,
      });
    } catch (error) {
      reject(req, res, error instanceof GitHubApiError && error.status === 401 ? 401 : 502, "GitHub connection could not be saved");
      return;
    }
    res.statusCode = 303;
    const connectedLocation = new URL(uiLocation);
    connectedLocation.searchParams.set("connections", "connected");
    res.setHeader("location", connectedLocation.toString());
    res.end();
  };

  const handleConnectorRoutes = async (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    method: string,
  ): Promise<void> => {
    // GitHub's install/update redirect has no Relay session or OAuth state.
    // It is a public landing route, not an authorization: send the browser
    // back to Relay, where Connect starts the real OAuth flow.
    if (url.pathname === "/api/github/setup" && method === "GET") {
      res.statusCode = 303;
      const installedLocation = new URL(uiLocation);
      installedLocation.searchParams.set(
        "connections",
        url.searchParams.get("setup_action") === "update" ? "updated" : "installed",
      );
      res.setHeader("location", installedLocation.toString());
      res.end();
      return;
    }
    const sessionId = cookieValue(req);
    const session = sessionId ? sessions.get(sessionId) : undefined;
    if (!session) {
      clearSessionCookie(res, publicUrl);
      reject(req, res, 401, "sign-in required");
      return;
    }
    if (!isAllowedRequestOrigin(req, publicUrl, config.uiPort)) {
      reject(req, res, 403, "forbidden");
      return;
    }
    req.resume();

    if (url.pathname === "/api/connectors" && method === "GET") {
      const githubUser = await githubUsers.get(session.subject);
      const notionList = await notionConnections.list(session.subject);
      const slackList = await slackConnections.list(session.subject);
      json(res, 200, {
        github: {
          configured: githubOAuthConfigured,
          connected: Boolean(githubUser) && githubUser?.reauthRequired !== true,
          reauthorizationRequired: githubUser?.reauthRequired === true,
          account: githubUser?.login,
          organization: config.githubOrg,
          installUrl: githubInstallUrl,
        },
        notion: {
          configured: notionConfigured,
          connected: notionList.length > 0,
          workspace: notionList.at(-1)?.workspaceName,
          connections: notionList.map((connection) => ({
            id: connection.id,
            workspace: connection.workspaceName ?? connection.workspaceId,
          })),
        },
        slack: {
          configured: slackConfigured,
          connected: slackList.length > 0,
          team: slackList.at(-1)?.teamName,
          connections: slackList.map((connection) => ({
            id: connection.id,
            team: connection.teamName ?? connection.teamId,
          })),
        },
      });
      return;
    }

    if (url.pathname === "/api/github/connection/connect" && method === "POST") {
      if (typeof req.headers.origin !== "string") {
        reject(req, res, 403, "forbidden");
        return;
      }
      if (!githubOAuthConfigured || !githubApp) {
        json(res, 503, { error: "GitHub is not configured" });
        return;
      }
      const redirectUri = githubCallbackUri().toString();
      const { state, codeChallenge } = createGitHubState(session.subject, sessionId!, redirectUri);
      setGitHubStateCookie(res, state);
      const authorize = new URL(GITHUB_OAUTH_AUTHORIZE_URL);
      authorize.searchParams.set("client_id", config.githubClientId!);
      authorize.searchParams.set("redirect_uri", redirectUri);
      authorize.searchParams.set("state", state);
      authorize.searchParams.set("scope", "offline_access");
      authorize.searchParams.set("code_challenge", codeChallenge);
      authorize.searchParams.set("code_challenge_method", "S256");
      json(res, 200, { authorizationUrl: authorize.toString() });
      return;
    }

    if (url.pathname === "/api/github/callback" && method === "GET") {
      await handleGitHubCallback(req, res, url);
      return;
    }

    if (url.pathname === "/api/notion/connection/connect" && method === "POST") {
      if (typeof req.headers.origin !== "string") {
        reject(req, res, 403, "forbidden");
        return;
      }
      if (!notionConfigured) {
        json(res, 503, { error: "Notion is not configured" });
        return;
      }
      const redirectUri = notionCallbackUri().toString();
      const state = createNotionState(session.subject, sessionId!, redirectUri);
      setNotionStateCookie(res, state);
      const authorize = new URL(NOTION_OAUTH_AUTHORIZE_URL);
      authorize.searchParams.set("client_id", config.notionClientId!);
      authorize.searchParams.set("redirect_uri", redirectUri);
      authorize.searchParams.set("response_type", "code");
      authorize.searchParams.set("owner", "user");
      authorize.searchParams.set("state", state);
      json(res, 200, { authorizationUrl: authorize.toString() });
      return;
    }

    if (url.pathname === "/api/notion/callback" && method === "GET") {
      await handleNotionCallback(req, res, url);
      return;
    }

    if (url.pathname === "/api/notion/connection" && method === "GET") {
      const notionList = await notionConnections.list(session.subject);
      json(res, 200, {
        configured: notionConfigured,
        connections: notionList.map((connection) => ({
          id: connection.id,
          workspace: connection.workspaceName ?? connection.workspaceId,
        })),
      });
      return;
    }

    if (url.pathname === "/api/slack/connection/connect" && method === "POST") {
      if (typeof req.headers.origin !== "string") {
        reject(req, res, 403, "forbidden");
        return;
      }
      if (!slackConfigured) {
        json(res, 503, { error: "Slack is not configured" });
        return;
      }
      const redirectUri = slackCallbackUri().toString();
      const state = createSlackState(session.subject, sessionId!, redirectUri);
      setSlackStateCookie(res, state);
      json(res, 200, {
        authorizationUrl: slackAuthorizeUrl({
          clientId: config.slackClientId!,
          redirectUri,
          state,
        }),
      });
      return;
    }

    if (url.pathname === "/api/slack/callback" && method === "GET") {
      await handleSlackCallback(req, res, url);
      return;
    }

    if (url.pathname === "/api/slack/connection" && method === "GET") {
      const slackList = await slackConnections.list(session.subject);
      json(res, 200, {
        configured: slackConfigured,
        connections: slackList.map((connection) => ({
          id: connection.id,
          team: connection.teamName ?? connection.teamId,
        })),
      });
      return;
    }

    if (url.pathname === "/api/github/connection" && method === "GET") {
      const githubUser = await githubUsers.get(session.subject);
      json(res, 200, {
        configured: githubOAuthConfigured,
        connected: Boolean(githubUser) && githubUser?.reauthRequired !== true,
        reauthorizationRequired: githubUser?.reauthRequired === true,
        account: githubUser?.login,
        organization: config.githubOrg,
        installUrl: githubInstallUrl,
      });
      return;
    }

    if (url.pathname === "/api/github/connection" && method === "DELETE") {
      const githubUser = await githubUsers.get(session.subject);
      if (!githubUser) {
        json(res, 404, { error: "GitHub connection not found" });
        return;
      }
      // Revoke only this user's token. The GitHub App installation is shared
      // by every user in the organization and must stay installed.
      if (githubUser && githubApp && config.githubClientId && config.githubClientSecret) {
        try {
          const tokens = await githubUsers.tokensFor(session.subject);
          if (tokens) {
            await githubApp.revokeUserToken({
              clientId: config.githubClientId,
              clientSecret: config.githubClientSecret,
              accessToken: tokens.accessToken,
            });
          }
        } catch {
          // Local removal still wins when GitHub's revocation endpoint fails.
        }
      }
      await githubUsers.delete(session.subject);
      json(res, 200, { ok: true, disconnected: true });
      return;
    }

    // Local removal only: the token is deleted from Relay either way. Until
    // the token-revocation call is verified against the live API, revoke the
    // integration from the Notion workspace settings after disconnecting.
    const notionDisconnectMatch = method === "DELETE" ? /^\/api\/notion\/connection\/([a-f0-9]{64})$/.exec(url.pathname) : null;
    if (notionDisconnectMatch) {
      const id = notionDisconnectMatch[1]!;
      const removed = await notionConnections.delete(session.subject, id);
      if (removed === "not-found") {
        json(res, 404, { error: "Notion connection not found" });
        return;
      }
      json(res, 200, { ok: true, disconnected: true });
      return;
    }

    // Local removal only, like Notion. Slack keeps its grant until the person
    // removes Relay from their Slack account settings.
    const slackDisconnectMatch = method === "DELETE" ? /^\/api\/slack\/connection\/([a-f0-9]{64})$/.exec(url.pathname) : null;
    if (slackDisconnectMatch) {
      const id = slackDisconnectMatch[1]!;
      const removed = await slackConnections.delete(session.subject, id);
      if (removed === "not-found") {
        json(res, 404, { error: "Slack connection not found" });
        return;
      }
      json(res, 200, { ok: true, disconnected: true });
      return;
    }

    reject(req, res, 404, "not found");
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? "/", "http://relay-bff.invalid");
    const method = req.method ?? "GET";
    logAuthRequest(req, res, method, url.pathname);
    if (url.pathname === "/auth/status" && method === "GET") {
      res.setHeader("cache-control", "no-store");
      return json(res, 200, { available: true, provider: "google", domains: [...SIGN_IN_EMAIL_DOMAINS] });
    }

    if (url.pathname === "/auth/login" && method === "GET") {
      res.setHeader("cache-control", "no-store");
      // The PKCE state cookie is host-only and the provider always returns
      // to the localhost callback, so a flow started via 127.0.0.1 loses its
      // transaction. Normalize the browser to the localhost UI origin first.
      const host = String(req.headers.host ?? "");
      if (host === `127.0.0.1:${config.uiPort}` && publicUrl.hostname === "localhost") {
        res.statusCode = 302;
        res.setHeader("location", `http://localhost:${config.uiPort}/auth/login`);
        res.end();
        return;
      }
      const { state, codeVerifier } = transactions.create();
      setOAuthStateCookie(res, state, oauthStateTtlMs, publicUrl);
      const challenge = createHash("sha256").update(codeVerifier).digest("base64url");
      const callback = new URL("/auth/callback", bffOrigin);
      const authorize = new URL(supabaseAuthorizeUrl);
      authorize.searchParams.set("provider", "google");
      authorize.searchParams.set("redirect_to", callback.toString());
      authorize.searchParams.set("code_challenge", challenge);
      authorize.searchParams.set("code_challenge_method", "S256");
      res.statusCode = 302;
      res.setHeader("location", authorize.toString());
      res.end();
      return;
    }

    if (url.pathname === "/auth/callback" && method === "GET") {
      res.setHeader("cache-control", "no-store");
      const stateCookie = cookieValue(req, OAUTH_STATE_COOKIE_NAME);
      const callbackState = url.searchParams.getAll("state");
      const stateMatches = callbackState.length === 0 ||
        (callbackState.length === 1 && callbackState[0] === stateCookie);
      const transaction = stateCookie && stateMatches ? transactions.consume(stateCookie) : undefined;
      clearOAuthStateCookie(res, publicUrl);
      if (!transaction) {
        console.log(`[relay-bff] auth callback rejected: no transaction (state cookie ${stateCookie ? "present" : "absent"}, callback state params ${callbackState.length})`);
        reject(req, res, 400, "sign-in could not be completed");
        return;
      }
      const code = singleQueryValue(url, "code", OAUTH_CODE_PATTERN);
      if (url.searchParams.has("error") || !code) {
        console.log(`[relay-bff] auth callback rejected: provider error ${url.searchParams.get("error") ?? "(none)"}, code ${code ? "present" : "absent"}`);
        reject(req, res, 400, "sign-in could not be completed");
        return;
      }

      let accessToken: string;
      try {
        const exchanged = await fetcher(supabaseTokenUrl, {
          method: "POST",
          headers: { apikey: config.supabaseAnonKey, "content-type": "application/json" },
          body: JSON.stringify({ grant_type: "pkce", auth_code: code, code_verifier: transaction.codeVerifier }),
          redirect: "error",
        });
        if (!exchanged.ok) throw new Error("PKCE exchange failed");
        const tokenResponse: unknown = await exchanged.json();
        const candidate = tokenResponse && typeof tokenResponse === "object"
          ? Reflect.get(tokenResponse, "access_token")
          : undefined;
        if (typeof candidate !== "string" || candidate.length > 16_384) throw new Error("PKCE exchange failed");
        accessToken = candidate;
      } catch {
        reject(req, res, 401, "sign-in could not be completed");
        return;
      }

      let identity: VerifiedSupabaseIdentity;
      try {
        identity = await verifySupabaseToken(accessToken);
      } catch {
        reject(req, res, 401, "sign-in could not be completed");
        return;
      }

      let relayToken: string;
      let relaySessionId: string;
      try {
        const bridgeResponse = await fetcher(new URL("/api/internal/portal-session", harnessBase), {
          method: "POST",
          headers: {
            authorization: `Bearer ${config.relayBffCapability}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            userId: identity.subject,
            email: identity.email,
            scopes: ["client"],
            ...(identity.displayName ? { displayName: identity.displayName } : {}),
            ...(identity.avatarUrl ? { avatarUrl: identity.avatarUrl } : {}),
          }),
          redirect: "error",
        });
        if (!bridgeResponse.ok) throw new Error("Session issuance failed");
        const issued: unknown = await bridgeResponse.json();
        const candidate = issued && typeof issued === "object" ? Reflect.get(issued, "token") : undefined;
        const issuedSession = issued && typeof issued === "object" ? Reflect.get(issued, "session") : undefined;
        const sessionId = issuedSession && typeof issuedSession === "object" ? Reflect.get(issuedSession, "id") : undefined;
        if (
          typeof candidate !== "string" || !RELAY_SESSION_TOKEN_PATTERN.test(candidate) ||
          typeof sessionId !== "string" || !UUID_PATTERN.test(sessionId)
        ) {
          throw new Error("Session issuance failed");
        }
        relayToken = candidate;
        relaySessionId = sessionId;
      } catch {
        reject(req, res, 502, "sign-in could not be completed");
        return;
      }

      const previousId = cookieValue(req);
      const previousSession = previousId ? sessions.get(previousId) : undefined;
      if (previousId && previousSession) {
        try {
          const revokeResponse = await fetcher(new URL("/api/internal/portal-session/revoke", harnessBase), {
            method: "POST",
            headers: {
              authorization: `Bearer ${config.relayBffCapability}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ sessionId: previousSession.relaySessionId }),
            redirect: "error",
          });
          if (!revokeResponse.ok) throw new Error("Session revocation failed");
        } catch {
          try {
            await fetcher(new URL("/api/internal/portal-session/revoke", harnessBase), {
              method: "POST",
              headers: {
                authorization: `Bearer ${config.relayBffCapability}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({ sessionId: relaySessionId }),
              redirect: "error",
            });
          } catch {
            // Preserve the old browser session and do not surface internal details.
          }
          reject(req, res, 502, "sign-in could not be completed");
          return;
        }
        sessions.delete(previousId);
      }
      const issuedSession = sessions.create(identity, relayToken, relaySessionId);
      setSessionCookie(res, issuedSession.id, sessionTtlMs, publicUrl);
      res.statusCode = 303;
      res.setHeader("location", uiLocation);
      res.setHeader("cache-control", "no-store");
      res.end();
      return;
    }

    if (url.pathname === "/api/google/oauth/callback" && method === "GET") {
      await handleGoogleOAuthCallback(req, res, url);
      return;
    }

    if (url.pathname === "/api/google/calendar/events") {
      if (method !== "GET") {
        req.resume();
        res.setHeader("allow", "GET");
        json(res, 405, { error: "method not allowed" });
        return;
      }
      const sessionId = cookieValue(req);
      const session = sessionId ? sessions.get(sessionId) : undefined;
      if (!session) {
        clearSessionCookie(res, publicUrl);
        reject(req, res, 401, "sign-in required");
        return;
      }
      if (!isAllowedRequestOrigin(req, publicUrl, config.uiPort)) {
        reject(req, res, 403, "forbidden");
        return;
      }
      req.resume();
      const bounds = calendarEventBounds(url);
      if (!bounds) {
        json(res, 400, { error: "timeMin and timeMax must be RFC3339 timestamps within a 366-day window." });
        return;
      }

      try {
        const configured = googleServiceConfigured("google-calendar", googleRegistry, config, publicUrl);
        const accounts = (await googleStore.list(session.subject))
          .filter((account) => account.service === "google-calendar");
        const events: GoogleCalendarEvent[] = [];
        const errors: Array<{ accountId: string; email: string; error: string }> = [];
        const seenEventIds = new Set<string>();
        let totalScanned = 0;

        for (const account of accounts) {
          if (!configured) {
            errors.push({ accountId: account.id, email: account.email, error: "Google Calendar is not configured." });
            continue;
          }
          if (totalScanned >= CALENDAR_EVENT_TOTAL_CAP) {
            errors.push({ accountId: account.id, email: account.email, error: CALENDAR_EVENT_LIMIT_ERROR });
            continue;
          }

          const accountEvents: GoogleCalendarEvent[] = [];
          let accountScanned = 0;
          let accountError: string | undefined;
          try {
            await googleApi.withClient(
              session.subject,
              "google-calendar",
              account.id,
              [GOOGLE_API_SCOPE_CATALOG["google-calendar"].read],
              async (client) => {
                let pageToken: string | undefined;
                const seenPageTokens = new Set<string>();
                let pageCount = 0;
                while (true) {
                  if (pageCount >= CALENDAR_EVENT_PAGE_CAP) {
                    accountError = CALENDAR_EVENT_LIMIT_ERROR;
                    break;
                  }
                  const remaining = CALENDAR_EVENT_TOTAL_CAP - totalScanned - accountScanned;
                  if (remaining <= 0) {
                    accountError = CALENDAR_EVENT_LIMIT_ERROR;
                    break;
                  }
                  pageCount += 1;
                  const response = await client.events.list({
                    calendarId: "primary",
                    timeMin: bounds.timeMin,
                    timeMax: bounds.timeMax,
                    singleEvents: true,
                    orderBy: "startTime",
                    maxResults: CALENDAR_EVENT_PAGE_SIZE,
                    ...(pageToken ? { pageToken } : {}),
                  });
                  const pageItems = response.data.items ?? [];
                  const includedItems = pageItems.slice(0, remaining);
                  for (const providerEvent of includedItems) {
                    accountScanned += 1;
                    const event = safeCalendarEvent(account, providerEvent);
                    if (event && !seenEventIds.has(event.id)) {
                      seenEventIds.add(event.id);
                      accountEvents.push(event);
                    }
                  }
                  if (pageItems.length > includedItems.length) {
                    accountError = CALENDAR_EVENT_LIMIT_ERROR;
                    break;
                  }

                  const nextPageToken = response.data.nextPageToken;
                  if (nextPageToken === undefined || nextPageToken === null || nextPageToken === "") break;
                  if (
                    typeof nextPageToken !== "string" || nextPageToken.length > 4096 ||
                    seenPageTokens.has(nextPageToken)
                  ) {
                    accountError = CALENDAR_EVENT_LOAD_ERROR;
                    break;
                  }
                  if (totalScanned + accountScanned >= CALENDAR_EVENT_TOTAL_CAP) {
                    accountError = CALENDAR_EVENT_LIMIT_ERROR;
                    break;
                  }
                  seenPageTokens.add(nextPageToken);
                  pageToken = nextPageToken;
                }
              },
            );
          } catch {
            accountError = CALENDAR_EVENT_LOAD_ERROR;
          }
          totalScanned += accountScanned;
          events.push(...accountEvents);
          if (accountError) errors.push({ accountId: account.id, email: account.email, error: accountError });
        }

        json(res, 200, {
          configured,
          connected: accounts.length > 0,
          events,
          errors,
        });
      } catch {
        json(res, 503, { error: "Google Calendar is temporarily unavailable." });
      }
      return;
    }

    if (url.pathname === "/api/google" || url.pathname.startsWith("/api/google/")) {
      const isList = url.pathname === "/api/google/connections" && method === "GET";
      const connectMatch = method === "POST"
        ? /^\/api\/google\/connections\/([^/]+)\/connect$/.exec(url.pathname)
        : null;
      const disconnectMatch = method === "DELETE"
        ? /^\/api\/google\/connections\/([^/]+)\/([A-Za-z0-9_-]{43})$/.exec(url.pathname)
        : null;
      const connectService = connectMatch && isGoogleService(connectMatch[1]!) ? connectMatch[1] : undefined;
      const disconnectService = disconnectMatch && isGoogleService(disconnectMatch[1]!) ? disconnectMatch[1] : undefined;
      if (!isList && !connectService && !disconnectService) {
        reject(req, res, 404, "not found");
        return;
      }

      const sessionId = cookieValue(req);
      const session = sessionId ? sessions.get(sessionId) : undefined;
      if (!session) {
        clearSessionCookie(res, publicUrl);
        reject(req, res, 401, "sign-in required");
        return;
      }
      if (!isAllowedRequestOrigin(req, publicUrl, config.uiPort)) {
        reject(req, res, 403, "forbidden");
        return;
      }
      req.resume();

      if (isList) {
        const services = googleServiceStatus(googleRegistry, config, publicUrl);
        const connections = await googleStore.list(session.subject);
        json(res, 200, {
          accounts: connections,
          configured: services.gmail || services["google-calendar"] || services["google-drive"],
          services,
        });
        return;
      }

      if (connectService) {
        if (!isAllowedRequestOrigin(req, publicUrl, config.uiPort) || typeof req.headers.origin !== "string") {
          reject(req, res, 403, "forbidden");
          return;
        }
        const client = googleRegistry[connectService];
        const redirectUri = googleRedirectUri(config, publicUrl);
        if (!googleServiceConfigured(connectService, googleRegistry, config, publicUrl) || !client.clientId || !redirectUri) {
          json(res, 503, { error: "Google service is not configured" });
          return;
        }
        req.resume();
        const { state, codeVerifier } = googleTransactions.create({
          service: connectService,
          userId: session.subject,
          sessionId: sessionId!,
          clientId: client.clientId,
        });
        setGoogleOAuthStateCookie(res, connectService, state, config.relayBffCapability, oauthStateTtlMs, publicUrl);
        const challenge = createHash("sha256").update(codeVerifier).digest("base64url");
        const authorize = new URL(GOOGLE_AUTHORIZE_URL);
        authorize.searchParams.set("client_id", client.clientId);
        authorize.searchParams.set("redirect_uri", redirectUri.toString());
        authorize.searchParams.set("response_type", "code");
        authorize.searchParams.set("scope", googleRegistry[connectService].scopes.join(" "));
        authorize.searchParams.set("state", state);
        authorize.searchParams.set("code_challenge", challenge);
        authorize.searchParams.set("code_challenge_method", "S256");
        authorize.searchParams.set("access_type", "offline");
        authorize.searchParams.set("include_granted_scopes", "true");
        authorize.searchParams.set("prompt", "consent select_account");
        json(res, 200, { authorizationUrl: authorize.toString() });
        return;
      }

      if (disconnectService && disconnectMatch) {
        const accountId = disconnectMatch[2]!;
        const refreshToken = await googleStore.refreshTokenForAccount(session.subject, disconnectService, accountId);
        if (!refreshToken) {
          json(res, 404, { error: "Google connection not found" });
          return;
        }
        try {
          const revoked = await fetcher(GOOGLE_REVOKE_URL, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ token: refreshToken }),
            redirect: "error",
          });
          await revoked.arrayBuffer();
        } catch {
          // Local credentials are removed even when Google's revocation endpoint is unavailable.
        }
        const removal = await googleStore.deleteIfRefreshTokenMatches(
          session.subject,
          disconnectService,
          accountId,
          refreshToken,
        );
        if (removal === "not-found") {
          json(res, 404, { error: "Google connection not found" });
          return;
        }
        if (removal === "changed") {
          json(res, 409, { error: "Google connection changed during disconnect; retry disconnect" });
          return;
        }
        json(res, 200, { ok: true, disconnected: true });
        return;
      }
    }

    if (
      url.pathname === "/api/connectors" ||
      url.pathname === "/api/github/connection" ||
      url.pathname === "/api/github/connection/connect" ||
      url.pathname === "/api/github/callback" ||
      url.pathname === "/api/github/setup" ||
      url.pathname.startsWith("/api/github/connection/") ||
      url.pathname === "/api/notion/connection" ||
      url.pathname === "/api/notion/connection/connect" ||
      url.pathname === "/api/notion/callback" ||
      url.pathname.startsWith("/api/notion/connection/") ||
      url.pathname === "/api/slack/connection" ||
      url.pathname === "/api/slack/connection/connect" ||
      url.pathname === "/api/slack/callback" ||
      url.pathname.startsWith("/api/slack/connection/")
    ) {
      await handleConnectorRoutes(req, res, url, method);
      return;
    }

    if (url.pathname === "/.well-known/relay/environment" && method === "GET") {
      await proxyRequest({
        req,
        res,
        target: new URL(url.pathname + url.search, harnessBase),
        fetcher,
      });
      return;
    }

    if (isInternalGmailPath(url.pathname)) {
      await handleInternalGmail(req, res, url.pathname, {
        googleApi,
        listAccounts: (userId) => googleStore.list(userId),
        capability: config.relayBffCapability,
        actorSecret: config.relayToolActorSecret,
        mirrorCapability: config.relayMailMirrorCapability,
        mailboxAddress: config.relayMailboxAddress,
        mailboxUserId: config.relayMailboxUserId,
        now,
      });
      return;
    }

    if (isInternalCalendarPath(url.pathname)) {
      await handleInternalCalendar(req, res, url.pathname, {
        googleApi,
        listAccounts: (userId) => googleStore.list(userId),
        capability: config.relayBffCapability,
        actorSecret: config.relayToolActorSecret,
        now,
      });
      return;
    }

    // Manual Scribe join: the tool layer cannot reach the harness directly
    // (harness edge gate requires a loopback Host), so the BFF terminates
    // tool-facing auth here and proxies to the harness over loopback, where
    // the capability and actor are verified a second time.
    if (isInternalScribeJoinPath(url.pathname)) {
      await handleInternalScribeJoin(req, res, url.pathname, {
        capability: config.relayBffCapability,
        actorSecret: config.relayToolActorSecret,
        harnessBase,
        harnessCapability: config.relayBffCapability,
        fetcher,
        now,
      });
      return;
    }

    // Browser-takeover card creation: same dual auth and loopback proxy as
    // the Scribe join route; the harness persists the card and owns resume.
    if (isInternalBrowserTakeoverPath(url.pathname)) {
      await handleInternalBrowserTakeover(req, res, url.pathname, {
        capability: config.relayBffCapability,
        actorSecret: config.relayToolActorSecret,
        harnessBase,
        harnessCapability: config.relayBffCapability,
        fetcher,
        now,
      });
      return;
    }

    if (isInternalDrivePath(url.pathname)) {
      await handleInternalDrive(req, res, url.pathname, {
        googleApi,
        listAccounts: (userId) => googleStore.list(userId),
        capability: config.relayBffCapability,
        actorSecret: config.relayToolActorSecret,
        uploads: driveUploads,
        now,
        fetcher,
        ...(config.driveMaxFileBytes !== undefined ? { maxFileBytes: config.driveMaxFileBytes } : {}),
        ...(config.driveDocMaxChars !== undefined ? { docMaxChars: config.driveDocMaxChars } : {}),
        ...(config.driveUploadFolderId ? { defaultUploadFolderId: config.driveUploadFolderId } : {}),
        configured: googleServiceConfigured("google-drive", googleRegistry, config, publicUrl),
      });
      return;
    }

    if (url.pathname === "/api/internal/connectors/state") {
      const verified = await verifyInternalRequest(req, res, url.pathname, {
        capability: config.relayBffCapability,
        actorSecret: config.relayToolActorSecret,
        now,
      }, "/api/internal/connectors/state");
      if (!verified) return;
      const githubUser = await githubUsers.get(verified.actor.userId);
      const githubConnected = Boolean(githubUser) && githubUser?.reauthRequired !== true;
      const notionConnected = (await notionConnections.list(verified.actor.userId)).length > 0;
      const slackConnected = (await slackConnections.list(verified.actor.userId)).length > 0;
      // Gmail and Calendar are separate Google services in the same store, so
      // each connector reflects its own grant: reconnecting Calendar must not
      // advertise Gmail, and vice versa.
      const googleAccounts = await googleStore.list(verified.actor.userId);
      const gmailConnected = googleAccounts.some((account) => account.service === "gmail");
      const calendarConnected = googleAccounts.some((account) => account.service === "google-calendar");
      const driveConnected = googleAccounts.some((account) => account.service === "google-drive");
      jsonResponse(res, 200, {
        github: { connected: githubConnected, reauthorizationRequired: githubUser?.reauthRequired === true },
        notion: { connected: notionConnected },
        slack: { connected: slackConnected },
        gmail: { connected: gmailConnected },
        calendar: { connected: calendarConnected },
        drive: { connected: driveConnected },
      });
      return;
    }

    if (url.pathname === "/api/internal/github/user-token") {
      if (!config.githubTokenEncryptionKey) {
        jsonResponse(res, 503, { error: "GitHub is not configured" });
        return;
      }
      const verified = await verifyInternalRequest(req, res, url.pathname, {
        capability: config.relayBffCapability,
        actorSecret: config.relayToolActorSecret,
        now,
      }, "/api/internal/github/user-token");
      if (!verified) return;
      if (verified.actor.agent !== "scout") {
        jsonResponse(res, 403, { error: "repository access is available only to Scout" });
        return;
      }
      const token = await githubUserTokenFor(verified.actor.userId);
      if (!token) {
        jsonResponse(res, 409, { error: "GitHub is not connected for this user; reconnect GitHub in Apps" });
        return;
      }
      const connection = await githubUsers.get(verified.actor.userId);
      jsonResponse(res, 200, {
        accessToken: token,
        login: connection?.login,
        accessExpiresAt: connection?.accessExpiresAt,
      });
      return;
    }

    if (isInternalGitHubPath(url.pathname)) {
      if (!githubOAuthConfigured || !githubApp) {
        jsonResponse(res, 503, { error: "GitHub is not configured" });
        return;
      }
      await handleInternalGitHub(req, res, url.pathname, {
        capability: config.relayBffCapability,
        actorSecret: config.relayToolActorSecret,
        userToken: githubUserTokenFor,
        app: githubApp,
        now,
      });
      return;
    }

    if (isInternalNotionPath(url.pathname)) {
      if (!config.notionTokenEncryptionKey) {
        jsonResponse(res, 503, { error: "Notion is not configured" });
        return;
      }
      await handleInternalNotion(req, res, url.pathname, {
        capability: config.relayBffCapability,
        actorSecret: config.relayToolActorSecret,
        connections: notionConnections,
        allowedDatabaseIds: config.notionAllowedDatabaseIds ?? [],
        fetcher,
        now,
        // The BFF owns both gateways, so it pairs them here: the actor's
        // Gmail attachment bytes are fetched server-side and uploaded to
        // Notion, never travelling through the model.
        fetchAttachment: async (actor, input) => {
          const { attachment } = await fetchGmailAttachment({
            googleApi,
            listAccounts: (userId) => googleStore.list(userId),
            capability: config.relayBffCapability,
            actorSecret: config.relayToolActorSecret,
            mailboxAddress: config.relayMailboxAddress,
            mailboxUserId: config.relayMailboxUserId,
            now,
          }, actor, input);
          return { filename: attachment.filename, mimeType: attachment.mimeType, data: attachment.bytes.toString("base64") };
        },
      });
      return;
    }

    if (isInternalSlackPath(url.pathname)) {
      if (!slackConfigured) {
        jsonResponse(res, 503, { error: "Slack is not configured" });
        return;
      }
      await handleInternalSlack(req, res, url.pathname, {
        capability: config.relayBffCapability,
        actorSecret: config.relayToolActorSecret,
        connections: slackConnections,
        fetcher,
        now,
      });
      return;
    }

    if (url.pathname.startsWith("/api/")) {
      let decodedPath: string;
      try {
        decodedPath = decodeURIComponent(url.pathname);
      } catch {
        reject(req, res, 404, "not found");
        return;
      }
      if (/^\/api\/+internal(?:\/|$)/i.test(decodedPath)) {
        reject(req, res, 404, "not found");
        return;
      }

      const sessionId = cookieValue(req);
      const session = sessionId ? sessions.get(sessionId) : undefined;
      if (!session) {
        clearSessionCookie(res, publicUrl);
        reject(req, res, 401, "sign-in required");
        return;
      }

      const origin = req.headers.origin;
      if (origin !== undefined && (
        typeof origin !== "string" || !isAllowedUiOrigin(origin, publicUrl.origin, config.uiPort)
      )) {
        reject(req, res, 403, "forbidden");
        return;
      }

      if (url.pathname === "/api/auth/logout" && method === "POST") {
        req.resume();
        sessions.delete(sessionId!);
        clearSessionCookie(res, publicUrl);
        try {
          const response = await fetcher(new URL("/api/auth/logout", harnessBase), {
            method: "POST",
            headers: { authorization: `Bearer ${session.relayToken}`, "content-type": "application/json" },
            body: "{}",
            redirect: "manual",
          });
          await sendUpstreamResponse(req, res, response, harnessOrigin);
        } catch {
          if (!res.headersSent) json(res, 502, { error: "logout failed" });
        }
        return;
      }

      await proxyRequest({
        req,
        res,
        target: new URL(url.pathname + url.search, harnessBase),
        relayToken: session.relayToken,
        fetcher,
        origin: harnessOrigin,
      });
      return;
    }

    reject(req, res, 404, "not found");
  };

  const server = createServer((req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent) json(res, 500, { error: "request failed" });
      else if (!res.destroyed) res.destroy();
    });
  });
  return {
    server,
    googleApi,
    close: () => new Promise<void>((resolveClose, rejectClose) => {
      server.close((error) => error ? rejectClose(error) : resolveClose());
      server.closeAllConnections();
    }),
  };
}

export async function startRelayBff(env: NodeJS.ProcessEnv = process.env): Promise<RelayBffApplication> {
  const config = configFromEnvironment(env);
  const app = createRelayBff({ config });
  // Loopback by default. A compose deployment overrides this so the separate
  // Tool Layer container can reach the capability-gated /api/internal routes;
  // the port is never published, so only compose-network peers can dial it.
  const host = env.RELAY_BFF_HOST?.trim() || "127.0.0.1";
  await new Promise<void>((resolveListen, rejectListen) => {
    app.server.once("error", rejectListen);
    app.server.listen(config.bffPort, host, () => {
      app.server.off("error", rejectListen);
      resolveListen();
    });
  });
  return app;
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : undefined;
if (invokedPath === import.meta.url) {
  void startRelayBff().then((app) => {
    process.once("SIGINT", () => { void app.close().finally(() => { process.exitCode = 0; }); });
    process.once("SIGTERM", () => { void app.close().finally(() => { process.exitCode = 0; }); });
    console.log(`Relay BFF listening on http://${process.env.RELAY_BFF_HOST?.trim() || "127.0.0.1"}:${process.env.RELAY_BFF_PORT || DEFAULT_BFF_PORT}`);
  }).catch(() => {
    console.error("Relay BFF could not start; check required configuration and port availability.");
    process.exitCode = 1;
  });
}
