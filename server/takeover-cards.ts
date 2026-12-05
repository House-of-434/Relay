/** The sequential-ownership rule for browser handover cards.
 *
 * Kept pure so the ordering is pinned without booting the harness:
 * - the same browser session + generation is an idempotent retry (reuse);
 * - otherwise any pending handover in the conversation wins (conflict);
 * - only an empty conversation creates a new card.
 */
export type TakeoverCreateDecision = "reuse" | "conflict" | "create";

export function takeoverCreateDecision(
  sameSessionPending: boolean,
  pendingInThread: number,
): TakeoverCreateDecision {
  if (sameSessionPending) return "reuse";
  if (pendingInThread > 0) return "conflict";
  return "create";
}
