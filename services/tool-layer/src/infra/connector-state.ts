/** Per-actor connector state, resolved from the BFF.
 *
 * GitHub, Notion, Slack, Gmail and Calendar are behind per-user connections,
 * so their connected state can only be read server-side from a verified actor.
 * The Tool Layer asks the BFF once per MCP request and offers a connector's
 * tools only when it is connected; the BFF refuses the call again. If the BFF
 * cannot be reached, every connector is treated as not connected: fail closed.
 * arXiv and SEC are public built-ins with no per-user state, so they are
 * decided in-process and are unaffected by this call. */

export interface ConnectorState {
  github: { connected: boolean };
  notion: { connected: boolean };
  slack: { connected: boolean };
  gmail: { connected: boolean };
  calendar: { connected: boolean };
}

export const NO_CONNECTORS: ConnectorState = {
  github: { connected: false },
  notion: { connected: false },
  slack: { connected: false },
  gmail: { connected: false },
  calendar: { connected: false },
};

export interface ConnectorStateClientOptions {
  bffInternalUrl: string;
  capability: string | undefined;
  fetcher?: typeof fetch;
}

export class ConnectorStateClient {
  private readonly bffInternalUrl: string;
  private readonly capability: string | undefined;
  private readonly fetcher: typeof fetch;

  constructor(options: ConnectorStateClientOptions) {
    this.bffInternalUrl = options.bffInternalUrl.replace(/\/+$/, "");
    this.capability = options.capability;
    this.fetcher = options.fetcher ?? fetch;
  }

  /** Returns the actor's connection state, or NO_CONNECTORS when it cannot be
   * established. Never throws: a failure must not take down relay_read/write. */
  async state(actorAssertion: string): Promise<ConnectorState> {
    if (typeof this.capability !== "string" || Buffer.byteLength(this.capability) < 32) return NO_CONNECTORS;
    try {
      const response = await this.fetcher(new URL("/api/internal/connectors/state", this.bffInternalUrl), {
        method: "POST",
        redirect: "error",
        headers: {
          authorization: `Bearer ${this.capability}`,
          "x-relay-actor-user": actorAssertion,
          "content-type": "application/json",
        },
        body: "{}",
      });
      if (!response.ok) return NO_CONNECTORS;
      return parseConnectorState(await response.json());
    } catch {
      console.error("[relay-tools] connector state unavailable; offering no connection-gated tools this request");
      return NO_CONNECTORS;
    }
  }
}

function bool(value: unknown, key: string): boolean {
  return Boolean(value && typeof value === "object" && (value as Record<string, unknown>)[key] === true);
}

export function parseConnectorState(raw: unknown): ConnectorState {
  const value = (raw ?? {}) as Record<string, unknown>;
  return {
    github: { connected: bool(value.github, "connected") },
    notion: { connected: bool(value.notion, "connected") },
    slack: { connected: bool(value.slack, "connected") },
    gmail: { connected: bool(value.gmail, "connected") },
    calendar: { connected: bool(value.calendar, "connected") },
  };
}
