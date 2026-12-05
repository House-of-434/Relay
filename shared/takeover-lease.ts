/** The browser-handover lease.
 *
 * One inactivity window, renewed by an attached viewer (heartbeat or a
 * successful reconnection). Agent activity never renews it. The absolute
 * lifetime cap is separate and is never renewed by anything.
 *
 * The Tool Layer cannot import this file in production code: its tsconfig
 * pins `rootDir` to `services/tool-layer/src`. `takeover-session.ts` carries
 * a byte-equivalent parser. The environment variable is the single source of
 * truth for both services; keep the two parsers identical.
 */
export const DEFAULT_TAKEOVER_LEASE_MS = 10 * 60_000;

/** Absolute safety ceiling from session creation, never extended. */
export const TAKEOVER_MAX_LIFETIME_MS = 12 * 60 * 60_000;

/** Parse `RELAY_TAKEOVER_LEASE_MS` (milliseconds). A present but invalid
 * value is a configuration error, not something to silently paper over. */
export function takeoverLeaseMs(env: Record<string, string | undefined>): number {
  const raw = env.RELAY_TAKEOVER_LEASE_MS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_TAKEOVER_LEASE_MS;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(
      `RELAY_TAKEOVER_LEASE_MS must be a positive number of milliseconds, got "${raw}"`,
    );
  }
  return Math.floor(value);
}
