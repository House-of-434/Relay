import type { Message } from "./store.ts";

/**
 * Which transcript messages a provider actually reads as conversation
 * context. Activity chips render in the UI but are deliberately absent —
 * the reason a confirmation written as a chip never reached the model.
 * Server facts that future turns must know (a confirmed research card, say)
 * are written as `kind: "text"`, which this admits.
 */
export function isContextMessage(m: Pick<Message, "kind" | "text" | "digest" | "compaction" | "roomRequest">): boolean {
  return Boolean(
    (m.kind === "text" && m.text) ||
    (m.kind === "digest" && m.digest) ||
    m.kind === "compaction" ||
    m.roomRequest?.phase === "result",
  );
}
