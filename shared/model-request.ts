/**
 * Durable payload carried by a default-model confirmation card
 * (propose_model). Mirrors profile-request.ts: "before" is the exact
 * selection the user was shown, and a confirmation fails closed if the
 * target's default moved since — a per-field snapshot, not the team-setup
 * plan's whole-state revision hash.
 */
import type { ModelSelection } from "./wire.ts";

export type ModelRequestScope = "default" | "session";

export interface ModelRequestCardData {
  version: 1;
  requestId: string;
  /** The proposing conversation; authority is fixed here. */
  botId: string;
  threadId: string;
  /** "session" changes only this conversation's selection for the target bot;
   * "default" changes the bot's default for future sessions. */
  scope?: ModelRequestScope;
  /** Whose model changes: the proposer, or a section peer named by a Chief. */
  targetBotId: string;
  targetName: string;
  createdAt: number;
  reason: string;
  selection: ModelSelection;
  before: ModelSelection;
  appliedAt?: number;
  /** Whether the proposer has been woken once with the decision. */
  resumed?: boolean;
}
