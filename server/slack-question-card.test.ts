import { describe, expect, it } from "vitest";

import {
  QUESTION_ACTION_PREFIX,
  parseQuestionAction,
  questionActionValue,
  renderQuestionCard,
} from "./slack-question-card.ts";

const QUESTION = "Send this draft as it is?";
const CHOICES = ["Send as is", "Change something"];

describe("question action values", () => {
  it("round-trips every choice", () => {
    for (const index of [0, 1]) {
      expect(parseQuestionAction(`${QUESTION_ACTION_PREFIX}.${index}`, questionActionValue("req-1", index)))
        .toEqual({ requestId: "req-1", index });
    }
  });

  it("rejects an action id and value that disagree", () => {
    expect(parseQuestionAction(`${QUESTION_ACTION_PREFIX}.1`, questionActionValue("req-1", 0))).toBeUndefined();
    expect(parseQuestionAction("relay.proposal.confirm", questionActionValue("req-1", 0))).toBeUndefined();
    expect(parseQuestionAction(`${QUESTION_ACTION_PREFIX}.x`, questionActionValue("req-1", 0))).toBeUndefined();
    expect(parseQuestionAction(`${QUESTION_ACTION_PREFIX}.0`, "v2|question|req-1|0")).toBeUndefined();
    expect(parseQuestionAction(`${QUESTION_ACTION_PREFIX}.0`, "v1|proposal|req-1|0")).toBeUndefined();
    expect(parseQuestionAction(`${QUESTION_ACTION_PREFIX}.0`, "v1|question||0")).toBeUndefined();
  });
});

describe("renderQuestionCard", () => {
  it("renders one button per choice, with unique action ids", () => {
    const card = renderQuestionCard({ requestId: "req-1", question: QUESTION, choices: CHOICES });
    expect(card.blocks[0]).toMatchObject({ type: "section", text: { text: QUESTION } });
    const actions = card.blocks[1] as { elements: Array<Record<string, unknown>> };
    expect(actions.elements.map((element) => element.action_id)).toEqual([
      `${QUESTION_ACTION_PREFIX}.0`,
      `${QUESTION_ACTION_PREFIX}.1`,
    ]);
    expect(actions.elements.map((element) => (element.text as { text: string }).text)).toEqual(CHOICES);
    // Typing is still an answer; say so where the buttons render.
    expect(card.blocks.at(-1)).toMatchObject({
      type: "context",
      elements: [{ type: "mrkdwn", text: "Choose one, or reply in your own words." }],
    });
  });

  it("drops the bullet option lines a flattened question may carry", () => {
    const card = renderQuestionCard({
      requestId: "req-1",
      question: `${QUESTION}\n- Send as is\n- Change something`,
      choices: CHOICES,
    });
    expect(card.blocks[0]).toMatchObject({ type: "section", text: { text: QUESTION } });
  });

  it("renders settled without buttons", () => {
    const card = renderQuestionCard({ requestId: "req-1", question: QUESTION, choices: CHOICES }, "Answered: Send as is");
    expect(card.blocks.some((block) => block.type === "actions")).toBe(false);
    expect(card.blocks.at(-1)).toMatchObject({ type: "context", elements: [{ text: "Answered: Send as is" }] });
  });
});
