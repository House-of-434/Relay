/**
 * Question cards on the Slack surface.
 *
 * A question is model-authored (it comes from the provider's ask-user tool),
 * but Relay is the one posting it and the answer is text, not authorization.
 * When the ask has a single question with concrete choices, Slack gets one
 * button per choice. The answer is delivered as exactly the chosen label, the
 * same text a typed reply would carry, so the provider sees no difference.
 *
 * A multi-question ask keeps the typed-reply form: one click cannot answer
 * several questions without losing which answer belongs to which.
 */
import { CARD_TEXT_MAX, clipped, context, section } from "./slack-card-blocks.ts";
import { toSlackMarkdown } from "./slack-markdown.ts";

/** Every question button shares this prefix and appends its choice index, so
 * the ids stay unique within one actions block (Slack requires that). */
export const QUESTION_ACTION_PREFIX = "relay.question";

const ACTION_VERSION = "v1";
const KIND = "question";
const BUTTON_MAX = 75;
/** A question card shows one row of buttons; far more than an ask produces. */
const CHOICE_MAX = 8;

export interface QuestionTarget {
  requestId: string;
  index: number;
}

export interface SlackQuestionCard {
  blocks: Record<string, unknown>[];
  fallbackText: string;
}

export function questionActionValue(requestId: string, index: number): string {
  return [ACTION_VERSION, KIND, requestId, String(index)].join("|");
}

/** Decode a clicked choice. The action id names the index and the value must
 * repeat it; anything else is ignored rather than guessed at. */
export function parseQuestionAction(actionId: unknown, value: unknown): QuestionTarget | undefined {
  if (typeof actionId !== "string" || !actionId.startsWith(`${QUESTION_ACTION_PREFIX}.`)) return undefined;
  const actionIndex = Number(actionId.slice(QUESTION_ACTION_PREFIX.length + 1));
  if (!Number.isInteger(actionIndex) || actionIndex < 0) return undefined;
  if (typeof value !== "string") return undefined;
  const parts = value.split("|");
  if (parts.length !== 4) return undefined;
  const [version, kind, requestId, rawIndex] = parts as [string, string, string, string];
  if (version !== ACTION_VERSION || kind !== KIND) return undefined;
  if (!requestId || requestId.length > 128 || requestId.includes("|")) return undefined;
  if (String(actionIndex) !== rawIndex) return undefined;
  return { requestId, index: actionIndex };
}

/** The question without the bullet option lines Relay's flattened copy adds,
 * so the buttons are the only place the choices appear. */
function questionBody(question: string): string {
  return question
    .split("\n")
    .filter((line) => !line.trim().startsWith("- "))
    .join("\n")
    .trim();
}

export function renderQuestionCard(
  input: { requestId: string; question: string; choices: string[] },
  settled?: string,
): SlackQuestionCard {
  const body = toSlackMarkdown(questionBody(input.question)).trim();
  const blocks: Record<string, unknown>[] = [
    section(clipped(body, CARD_TEXT_MAX) || "Relay has a question for you."),
  ];
  if (settled === undefined) {
    blocks.push({
      type: "actions",
      block_id: "relay.question.actions",
      elements: input.choices.slice(0, CHOICE_MAX).map((choice, index) => ({
        type: "button",
        action_id: `${QUESTION_ACTION_PREFIX}.${index}`,
        text: { type: "plain_text", text: clipped(choice, BUTTON_MAX), emoji: false },
        value: questionActionValue(input.requestId, index),
      })),
    });
    // The fallback text carries this too, but Slack hides text when blocks
    // render — the person must still learn that typing is an answer.
    blocks.push(context("Choose one, or reply in your own words."));
  } else {
    blocks.push(context(settled));
  }
  return {
    blocks,
    fallbackText: `${input.question}\n\n${input.choices.map((choice) => `- ${choice}`).join("\n")}`.trim(),
  };
}
