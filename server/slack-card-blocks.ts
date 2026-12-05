/**
 * Block Kit pieces shared by the interactive cards Relay authors: proposal
 * cards (research, routines, calendar invitations) and question cards.
 *
 * Every one of those is server-authored, so unlike a model-authored OpenUI
 * card they may carry buttons. The helpers here are deliberately small and
 * defensive: a settle takes whatever Slack put in the click payload, which
 * may be absent, truncated, or malformed.
 */
import { toSlackMarkdown } from "./slack-markdown.ts";

/** Marks the context block a settled card appends, so re-settling replaces
 * it instead of stacking a second outcome line. */
export const CARD_SETTLED_BLOCK_ID = "relay.card.settled";
/** Cards settled before the rename still carry this id. */
const LEGACY_SETTLED_BLOCK_ID = "relay.proposal.settled";

/** Slack's own section-text ceiling is 3,000 characters. */
export const CARD_TEXT_MAX = 2_900;

export function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function clipped(value: string, max: number): string {
  const text = value.trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

export function section(text: string): Record<string, unknown> {
  return { type: "section", text: { type: "mrkdwn", text } };
}

export function context(text: string): Record<string, unknown> {
  return { type: "context", block_id: CARD_SETTLED_BLOCK_ID, elements: [{ type: "mrkdwn", text }] };
}

/**
 * The clicked message with its buttons retired and an outcome line.
 *
 * Best effort by construction: the blocks come from Slack's own payload and
 * may be absent, truncated, or malformed. Anything that is not a usable block
 * is dropped; an unreadable card falls back to its text. Re-settling the same
 * card is idempotent — the previous outcome line is replaced, never stacked.
 */
export function settleCardBlocks(
  blocks: unknown,
  label: string,
  fallbackText?: string,
): Record<string, unknown>[] {
  const kept: Record<string, unknown>[] = [];
  if (Array.isArray(blocks)) {
    for (const entry of blocks) {
      const block = record(entry);
      if (!block || typeof block.type !== "string" || !block.type) continue;
      if (block.block_id === CARD_SETTLED_BLOCK_ID || block.block_id === LEGACY_SETTLED_BLOCK_ID) continue;
      if (block.type === "actions") continue;
      kept.push(block);
    }
  }
  if (kept.length === 0) {
    const text = (fallbackText ?? "").trim();
    kept.push(section(text ? clipped(toSlackMarkdown(text), CARD_TEXT_MAX) : "This request is settled."));
  }
  kept.push(context(label));
  return kept;
}
