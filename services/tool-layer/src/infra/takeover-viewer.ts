/** Viewer token: 128-bit random, short-lived, scoped to one session + user,
 * immediately revocable. Never included in model-visible tool output. Pure
 * and tested offline. */
import { randomBytes } from "node:crypto";

export interface ViewerToken {
  value: string;
  sessionId: string;
  userId: string;
  generation: number;
  expiresAt: number;
}

export class ViewerTokens {
  private readonly tokens = new Map<string, ViewerToken>();
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(options: { ttlMs?: number; now?: () => number } = {}) {
    this.ttlMs = options.ttlMs ?? 10 * 60_000;
    this.now = options.now ?? Date.now;
  }

  mint(sessionId: string, userId: string, generation = 1): ViewerToken {
    const token: ViewerToken = {
      value: randomBytes(16).toString("hex"),
      sessionId,
      userId,
      generation,
      expiresAt: this.now() + this.ttlMs,
    };
    this.tokens.set(token.value, token);
    return token;
  }

  find(value: string): ViewerToken | undefined {
    const token = this.tokens.get(value);
    if (!token) return undefined;
    if (this.now() > token.expiresAt) {
      this.tokens.delete(value);
      return undefined;
    }
    return token;
  }

  /** Extend a live token. Returns null when it is unknown or already
   * expired, so a lapsed viewer cannot be revived by a stale heartbeat. */
  renew(value: string): ViewerToken | null {
    const token = this.find(value);
    if (!token) return null;
    token.expiresAt = this.now() + this.ttlMs;
    return token;
  }

  revoke(value: string): void {
    this.tokens.delete(value);
  }

  revokeSession(sessionId: string): void {
    for (const [value, token] of this.tokens) {
      if (token.sessionId === sessionId) this.tokens.delete(value);
    }
  }
}
