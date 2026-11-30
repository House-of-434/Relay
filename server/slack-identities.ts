import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

import { writeFileAtomic } from "./atomic.ts";

export type SlackMemberLookup =
  | { kind: "member"; userId: string }
  | { kind: "not_member"; reason?: string }
  | { kind: "unavailable"; reason: string };

export interface SlackIdentity {
  teamId: string;
  userId: string;
  relayUserId: string;
  email: string;
  verifiedAt: number;
  lastAuthorizedAt: number;
  source: "lookup" | "dev-link";
}

export type SlackIdentityResolution =
  | { kind: "member"; identity: SlackIdentity }
  | { kind: "not_member"; reason: string }
  | { kind: "unavailable"; reason: string };

const FILE_VERSION = 1;

interface StoredIdentityFile {
  version: 1;
  identities: SlackIdentity[];
}

function identityKey(teamId: string, userId: string): string {
  return `${teamId}:${userId}`;
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 200);
}

export class SlackIdentityStore {
  readonly file: string;
  private readonly directory: string;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly identities = new Map<string, SlackIdentity>();
  private writeChain: Promise<void> = Promise.resolve();
  private loadError: string | undefined;

  constructor(options: { file: string; ttlMs: number; now?: () => number }) {
    this.file = options.file;
    this.directory = dirname(options.file);
    this.ttlMs = options.ttlMs;
    this.now = options.now ?? Date.now;
    this.load();
  }

  get loadFailure(): string | undefined {
    return this.loadError;
  }

  get(teamId: string, userId: string): SlackIdentity | undefined {
    return this.identities.get(identityKey(teamId, userId));
  }

  async link(input: {
    teamId: string;
    userId: string;
    relayUserId: string;
    email: string;
    source: SlackIdentity["source"];
  }): Promise<SlackIdentity> {
    const at = this.now();
    const identity: SlackIdentity = {
      teamId: input.teamId,
      userId: input.userId,
      relayUserId: input.relayUserId,
      email: input.email.trim().toLowerCase(),
      verifiedAt: at,
      lastAuthorizedAt: at,
      source: input.source,
    };
    this.identities.set(identityKey(identity.teamId, identity.userId), identity);
    await this.persist();
    return identity;
  }

  /** Resolve identity, then re-check current membership after the cache TTL.
   * A definitive not_member revokes the mapping. An unavailable lookup keeps
   * it and fails closed, so a transient outage cannot unlink a valid user. */
  async authorize(input: {
    teamId: string;
    userId: string;
    email: string | undefined;
    lookup: (email: string) => Promise<SlackMemberLookup>;
  }): Promise<SlackIdentityResolution> {
    const key = identityKey(input.teamId, input.userId);
    const current = this.identities.get(key);
    const now = this.now();

    if (current && now - current.lastAuthorizedAt < this.ttlMs) {
      return { kind: "member", identity: current };
    }

    const email = (input.email ?? current?.email)?.trim().toLowerCase();
    if (!email) return { kind: "not_member", reason: "Slack user has no usable email" };

    let lookup: SlackMemberLookup;
    try {
      lookup = await input.lookup(email);
    } catch (error) {
      return { kind: "unavailable", reason: errorText(error) };
    }

    if (lookup.kind === "unavailable") return lookup;
    if (lookup.kind === "not_member") {
      this.identities.delete(key);
      await this.persist();
      return { kind: "not_member", reason: lookup.reason ?? "not a Relay member" };
    }

    if (current && current.relayUserId !== lookup.userId) {
      this.identities.delete(key);
      await this.persist();
      return { kind: "not_member", reason: "this email now belongs to a different Relay user" };
    }

    const identity: SlackIdentity = current
      ? { ...current, email, lastAuthorizedAt: now }
      : {
          teamId: input.teamId,
          userId: input.userId,
          relayUserId: lookup.userId,
          email,
          verifiedAt: now,
          lastAuthorizedAt: now,
          source: "lookup",
        };
    this.identities.set(key, identity);
    await this.persist();
    return { kind: "member", identity };
  }

  /** Test/diagnostic seam: every mapping currently held. */
  entries(): SlackIdentity[] {
    return [...this.identities.values()];
  }

  private load(): void {
    try {
      mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      if (process.platform !== "win32") chmodSync(this.directory, 0o700);
    } catch (error) {
      this.loadError = `could not prepare ${this.directory}: ${errorText(error)}`;
      return;
    }
    if (!existsSync(this.file)) return;
    try {
      const stat = lstatSync(this.file);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        this.loadError = `${this.file} is not a regular file; ignoring it`;
        return;
      }
      if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) chmodSync(this.file, 0o600);
      const parsed = JSON.parse(readFileSync(this.file, "utf8")) as Partial<StoredIdentityFile> | null;
      if (!parsed || parsed.version !== FILE_VERSION || !Array.isArray(parsed.identities)) {
        this.loadError = `${this.file} has an unsupported shape; ignoring it`;
        return;
      }
      for (const identity of parsed.identities) {
        if (
          !identity ||
          typeof identity.teamId !== "string" ||
          typeof identity.userId !== "string" ||
          typeof identity.relayUserId !== "string" ||
          typeof identity.email !== "string" ||
          typeof identity.verifiedAt !== "number" ||
          typeof identity.lastAuthorizedAt !== "number" ||
          (identity.source !== "lookup" && identity.source !== "dev-link")
        ) continue;
        this.identities.set(identityKey(identity.teamId, identity.userId), identity);
      }
    } catch (error) {
      this.loadError = `${this.file} could not be read: ${errorText(error)}`;
    }
  }

  private persist(): Promise<void> {
    const data: StoredIdentityFile = {
      version: FILE_VERSION,
      identities: [...this.identities.values()],
    };
    const write = (): void => {
      mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      if (process.platform !== "win32") chmodSync(this.directory, 0o700);
      writeFileAtomic(this.file, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    };
    this.writeChain = this.writeChain.then(write, write);
    return this.writeChain;
  }
}
