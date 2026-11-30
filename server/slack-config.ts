export interface SlackCredentials {
  botToken?: string;
  appToken?: string;
}

export interface SlackConfig {
  enabled: boolean;
  teamId?: string;
  /** Empty means deny every channel. DMs are always allowed for a mapped user. */
  channelIds: ReadonlySet<string>;
  identityCacheTtlMs: number;
  warnings: string[];
}

const CHANNEL_ID = /^[CG][A-Z0-9]+$/;
const TEAM_ID = /^T[A-Z0-9]+$/;
const DEFAULT_IDENTITY_CACHE_SECONDS = 300;
const MIN_IDENTITY_CACHE_SECONDS = 30;
const MAX_IDENTITY_CACHE_SECONDS = 86_400;

function text(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function slackChannelIds(raw: string | undefined): { ids: Set<string>; invalid: string[] } {
  const ids = new Set<string>();
  const invalid: string[] = [];
  for (const part of (raw ?? "").split(",")) {
    const id = part.trim();
    if (!id) continue;
    if (CHANNEL_ID.test(id)) ids.add(id);
    else invalid.push(id);
  }
  return { ids, invalid };
}

/** Exact Slack channel IDs, trimmed and deduped. Invalid entries are ignored;
 * an unset or empty value authorizes no channels. */
export function parseSlackChannelIds(raw: string | undefined): Set<string> {
  return slackChannelIds(raw).ids;
}

function identityCacheTtlMs(raw: string | undefined, warnings: string[]): number {
  const value = text(raw);
  if (value === undefined) return DEFAULT_IDENTITY_CACHE_SECONDS * 1_000;
  const seconds = Number(value);
  if (!Number.isInteger(seconds)) {
    warnings.push(`RELAY_SLACK_IDENTITY_CACHE_SECONDS="${value.slice(0, 40)}" is not an integer; using ${DEFAULT_IDENTITY_CACHE_SECONDS}.`);
    return DEFAULT_IDENTITY_CACHE_SECONDS * 1_000;
  }
  const bounded = Math.min(MAX_IDENTITY_CACHE_SECONDS, Math.max(MIN_IDENTITY_CACHE_SECONDS, seconds));
  if (bounded !== seconds) {
    warnings.push(`RELAY_SLACK_IDENTITY_CACHE_SECONDS=${seconds} is outside ${MIN_IDENTITY_CACHE_SECONDS}-${MAX_IDENTITY_CACHE_SECONDS}; using ${bounded}.`);
  }
  return bounded * 1_000;
}

export function readSlackConfig(env: NodeJS.ProcessEnv, credentials: SlackCredentials): SlackConfig {
  const warnings: string[] = [];
  const botToken = text(credentials.botToken);
  const appToken = text(credentials.appToken);
  const enabled = Boolean(botToken && appToken);
  if (!botToken && !appToken) {
    // Dark by default: unset is not a misconfiguration.
  } else if (!botToken) {
    warnings.push("RELAY_SLACK_APP_TOKEN is set but RELAY_SLACK_BOT_TOKEN is missing; Slack is disabled.");
  } else if (!appToken) {
    warnings.push("RELAY_SLACK_BOT_TOKEN is set but RELAY_SLACK_APP_TOKEN is missing; Slack is disabled.");
  }

  if (text(env.RELAY_SLACK_SINGLE_USER_ID) || text(env.RELAY_SLACK_OWNER_USER_ID)) {
    warnings.push("RELAY_SLACK_SINGLE_USER_ID and RELAY_SLACK_OWNER_USER_ID are ignored; use a verified Relay membership.");
  }

  const rawTeamId = text(env.RELAY_SLACK_TEAM_ID);
  let teamId: string | undefined;
  if (rawTeamId) {
    if (TEAM_ID.test(rawTeamId)) teamId = rawTeamId;
    else warnings.push(`RELAY_SLACK_TEAM_ID="${rawTeamId.slice(0, 40)}" is not a Slack team id; ignoring it.`);
  }

  const parsedChannels = slackChannelIds(env.RELAY_SLACK_CHANNEL_IDS);
  for (const id of parsedChannels.invalid) {
    warnings.push(`RELAY_SLACK_CHANNEL_IDS entry "${id.slice(0, 40)}" is not a Slack channel id; ignoring it.`);
  }
  if (enabled && parsedChannels.ids.size === 0) {
    warnings.push("RELAY_SLACK_CHANNEL_IDS authorizes no channels; channel events will be ignored (DMs remain available for linked users).");
  }

  return {
    enabled,
    ...(teamId ? { teamId } : {}),
    channelIds: parsedChannels.ids,
    identityCacheTtlMs: identityCacheTtlMs(env.RELAY_SLACK_IDENTITY_CACHE_SECONDS, warnings),
    warnings,
  };
}
