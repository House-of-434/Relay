/** Silent meeting-avatar reactions: one confirmed transcript segment -> one
 *  gesture, rate-limited so a long meeting does not turn into a twitch loop.
 *
 *  The avatar is cosmetic. Nothing here gates capture, ingest or naming, so
 *  every failure path is "no gesture", never an error.
 */

export const AVATAR_GESTURES = ["listen", "nod", "happy", "surprised", "thinking"] as const;
export type AvatarGesture = (typeof AVATAR_GESTURES)[number];

interface Rule {
  gesture: AvatarGesture;
  pattern: RegExp;
}

/** First match wins; order is the priority. Deliberately small: the MVP reacts
 *  to a handful of shapes, not to language understanding. */
const RULES: readonly Rule[] = [
  { gesture: "surprised", pattern: /\b(wow|whoa|amazing|unbelievable|no way|seriously|really)\b/i },
  { gesture: "happy", pattern: /\b(thanks?|thank you|great|awesome|nice|perfect|love it|welcome|good news|congrats?)\b/i },
  { gesture: "nod", pattern: /\b(yes|yeah|yep|right|correct|exactly|agreed?|makes sense|sounds good|okay|ok|got it|sure)\b/i },
  { gesture: "thinking", pattern: /\b(hmm+|maybe|not sure|wonder|why|how|what if|consider)\b/i },
  { gesture: "listen", pattern: /\b(hello|hi|hey|everyone|folks|team|can you hear|anyone there)\b/i },
];

/** A question that matched no keyword still reads as "thinking". */
const QUESTION = /\?\s*$/;

export function gestureForText(text: string): AvatarGesture | null {
  const t = text.trim();
  if (!t) return null;
  for (const rule of RULES) if (rule.pattern.test(t)) return rule.gesture;
  return QUESTION.test(t) ? "thinking" : null;
}

export interface AvatarReactorOptions {
  /** Minimum gap between two gestures. Default 4s. */
  cooldownMs?: number;
  now?: () => number;
}

export class AvatarReactor {
  private readonly cooldownMs: number;
  private readonly now: () => number;
  private lastAt = Number.NEGATIVE_INFINITY;

  constructor(options: AvatarReactorOptions = {}) {
    this.cooldownMs = options.cooldownMs ?? 4000;
    this.now = options.now ?? Date.now;
  }

  /** The gesture to play for this segment, or null when it is not a trigger
   *  or the cooldown is still running. */
  react(text: string): AvatarGesture | null {
    const gesture = gestureForText(text);
    if (!gesture) return null;
    const now = this.now();
    if (now - this.lastAt < this.cooldownMs) return null;
    this.lastAt = now;
    return gesture;
  }
}
