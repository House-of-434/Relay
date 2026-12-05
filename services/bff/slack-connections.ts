import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

import { dataDirPath, readJsonFile, SerialQueue, writeJsonFileAtomic } from "./json-store.ts";

/** Per-user Slack OAuth connections.
 *
 * One Relay user is expected to connect one Slack workspace, but the store is
 * keyed by (userId, teamId) so a person who belongs to two workspaces can
 * connect both, each with its own token. Access tokens are AES-256-GCM
 * encrypted with AAD bound to the owning user, mirroring the Notion store.
 *
 * The BFF resolves the token from the verified actor identity on every
 * internal call. Tokens never cross into tool responses, logs, or config. */

export interface SlackConnection {
  /** Stable id derived from (userId, teamId); used by the UI/disconnect. */
  id: string;
  userId: string;
  teamId: string;
  teamName?: string;
  slackUserId?: string;
  /** Space-separated user scopes Slack granted at connect time. */
  scopes?: string;
  createdAt: string;
  updatedAt: string;
}

interface EncryptedAccessToken {
  keyVersion: 1;
  iv: string;
  authTag: string;
  ciphertext: string;
}

interface StoredSlackConnection extends SlackConnection {
  accessToken: EncryptedAccessToken;
}

interface StoreFile {
  version: 1;
  connections: StoredSlackConnection[];
}

const MAX_TOKEN_LENGTH = 16_384;
const MAX_NAME_LENGTH = 255;

export function slackConnectionId(userId: string, teamId: string): string {
  return createHash("sha256").update(`slack\0${userId}\0${teamId}`).digest("hex");
}

/** Accepts the 32-byte key as 64-char hex or base64 (same contract as the
 * Google and Notion token keys, so one operator key can serve every store). */
export function parseSlackTokenEncryptionKey(value: string | undefined): Buffer {
  if (typeof value !== "string" || !value.trim()) throw new Error("Slack token encryption key is unavailable");
  const trimmed = value.trim();
  let key: Buffer;
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    key = Buffer.from(trimmed, "hex");
  } else if (/^[A-Za-z0-9+/]{43}=?$/.test(trimmed)) {
    key = Buffer.from(trimmed, "base64");
    if (key.toString("base64").replace(/=+$/, "") !== trimmed.replace(/=+$/, "")) {
      throw new Error("Slack token encryption key is invalid");
    }
  } else {
    throw new Error("Slack token encryption key is invalid");
  }
  if (key.length !== 32) throw new Error("Slack token encryption key is invalid");
  return key;
}

function identityAad(connection: Pick<StoredSlackConnection, "userId" | "teamId" | "id">): Buffer {
  return Buffer.from(`${connection.userId}\0${connection.teamId}\0${connection.id}\0v1`);
}

function decodeBase64Url(value: string): Buffer {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error("Invalid encrypted token encoding");
  const decoded = Buffer.from(value, "base64url");
  if (decoded.toString("base64url") !== value) throw new Error("Invalid encrypted token encoding");
  return decoded;
}

function encryptAccessToken(
  accessToken: string,
  key: Buffer,
  connection: Pick<StoredSlackConnection, "userId" | "teamId" | "id">,
): EncryptedAccessToken {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(identityAad(connection));
  const ciphertext = Buffer.concat([cipher.update(accessToken, "utf8"), cipher.final()]);
  return {
    keyVersion: 1,
    iv: iv.toString("base64url"),
    authTag: cipher.getAuthTag().toString("base64url"),
    ciphertext: ciphertext.toString("base64url"),
  };
}

function decryptAccessToken(
  encrypted: EncryptedAccessToken,
  key: Buffer,
  connection: Pick<StoredSlackConnection, "userId" | "teamId" | "id">,
): string {
  try {
    if (encrypted.keyVersion !== 1) throw new Error("Unsupported key version");
    const iv = decodeBase64Url(encrypted.iv);
    const authTag = decodeBase64Url(encrypted.authTag);
    const ciphertext = decodeBase64Url(encrypted.ciphertext);
    if (iv.length !== 12 || authTag.length !== 16 || ciphertext.length > MAX_TOKEN_LENGTH) {
      throw new Error("Invalid encrypted token");
    }
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(identityAad(connection));
    decipher.setAuthTag(authTag);
    const cleartext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    if (!cleartext || cleartext.length > MAX_TOKEN_LENGTH) throw new Error("Invalid access token");
    return cleartext;
  } catch {
    throw new Error("Slack connection token authentication failed");
  }
}

function parseFile(raw: unknown): StoredSlackConnection[] {
  const file = raw as StoreFile | undefined;
  if (!file || !Array.isArray(file.connections)) return [];
  return file.connections.filter((entry): entry is StoredSlackConnection =>
    Boolean(entry) &&
    typeof entry.id === "string" &&
    typeof entry.userId === "string" &&
    typeof entry.teamId === "string" &&
    typeof entry.accessToken === "object" &&
    typeof entry.createdAt === "string");
}

export class SlackConnectionStore {
  private readonly filePath: string;
  private readonly encryptionKey: string | undefined;
  private readonly queue = new SerialQueue();

  constructor(options: { dataDir?: string; encryptionKey?: string } = {}) {
    this.filePath = dataDirPath(options.dataDir ?? ".", "slack-connections.json");
    this.encryptionKey = options.encryptionKey;
  }

  private async load(): Promise<StoredSlackConnection[]> {
    return parseFile(await readJsonFile<StoreFile>(this.filePath));
  }

  /** Public metadata for the UI: never includes tokens. */
  async list(userId: string): Promise<SlackConnection[]> {
    return this.queue.run(async () => (await this.load())
      .filter((connection) => connection.userId === userId)
      .map(({ accessToken: _ignored, ...rest }) => rest));
  }

  async get(userId: string, id: string): Promise<SlackConnection | undefined> {
    return (await this.list(userId)).find((connection) => connection.id === id);
  }

  /** The token the BFF uses for internal calls. Fails closed without a key. */
  async accessTokenFor(userId: string, id: string): Promise<string | undefined> {
    return this.queue.run(async () => {
      const key = parseSlackTokenEncryptionKey(this.encryptionKey);
      const connection = (await this.load()).find((entry) => entry.userId === userId && entry.id === id);
      return connection ? decryptAccessToken(connection.accessToken, key, connection) : undefined;
    });
  }

  /** Most recent connection: what the connector state check and the default
   * internal calls use. */
  async find(userId: string): Promise<SlackConnection | undefined> {
    const mine = await this.list(userId);
    return mine[mine.length - 1];
  }

  async accessTokenForDefault(userId: string): Promise<string | undefined> {
    const connection = await this.find(userId);
    return connection ? this.accessTokenFor(userId, connection.id) : undefined;
  }

  /** Record (or refresh) a workspace connection for a user. */
  async save(input: {
    userId: string;
    teamId: string;
    teamName?: string;
    slackUserId?: string;
    scopes?: string;
    accessToken: string;
    now?: number;
  }): Promise<SlackConnection> {
    return this.queue.run(async () => {
      const key = parseSlackTokenEncryptionKey(this.encryptionKey);
      if (!input.userId || !input.teamId || input.teamId.length > MAX_NAME_LENGTH) {
        throw new Error("Invalid Slack connection metadata");
      }
      if (!input.accessToken || Buffer.byteLength(input.accessToken, "utf8") > MAX_TOKEN_LENGTH) {
        throw new Error("Invalid Slack access token");
      }
      const teamName = input.teamName?.slice(0, MAX_NAME_LENGTH) || undefined;
      const slackUserId = input.slackUserId?.slice(0, MAX_NAME_LENGTH) || undefined;
      const scopes = input.scopes?.slice(0, MAX_NAME_LENGTH) || undefined;
      const id = slackConnectionId(input.userId, input.teamId);
      const connections = await this.load();
      const timestamp = new Date(input.now ?? Date.now()).toISOString();
      const existing = connections.find((entry) => entry.id === id);
      const base = {
        id,
        userId: input.userId,
        teamId: input.teamId,
        ...(teamName ? { teamName } : {}),
        ...(slackUserId ? { slackUserId } : {}),
        ...(scopes ? { scopes } : {}),
        createdAt: existing?.createdAt ?? timestamp,
        updatedAt: timestamp,
      };
      const stored: StoredSlackConnection = {
        ...base,
        accessToken: encryptAccessToken(input.accessToken, key, base),
      };
      const next = connections.filter((entry) => entry.id !== id);
      next.push(stored);
      await writeJsonFileAtomic(this.filePath, { version: 1, connections: next } satisfies StoreFile);
      return base;
    });
  }

  async delete(userId: string, id: string): Promise<"deleted" | "not-found"> {
    return this.queue.run(async () => {
      const connections = await this.load();
      const remaining = connections.filter((entry) => !(entry.userId === userId && entry.id === id));
      if (remaining.length === connections.length) return "not-found";
      await writeJsonFileAtomic(this.filePath, { version: 1, connections: remaining } satisfies StoreFile);
      return "deleted";
    });
  }
}
