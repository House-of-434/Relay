import { describe, expect, it } from "vitest";

import { extractOpenUIBlocks, renderSlackCard } from "./slack-openui.ts";

const PROGRAM = [
  "root = Root([header, section])",
  'header = Header("Issues")',
  'section = Section("You have *3* open issues.")',
].join("\n");

describe("Slack OpenUI", () => {
  it("splits prose from a fenced program", () => {
    const result = extractOpenUIBlocks(`Here you go.\n\n\`\`\`openui\n${PROGRAM}\n\`\`\``);
    expect(result.prose).toBe("Here you go.");
    expect(result.programs).toEqual([PROGRAM]);
  });

  it("recognizes openui-lang and dil fences", () => {
    expect(extractOpenUIBlocks(`a\n\`\`\`openui-lang\n${PROGRAM}\n\`\`\``).programs).toHaveLength(1);
    expect(extractOpenUIBlocks(`a\n\`\`\`dil\n${PROGRAM}\n\`\`\``).programs).toHaveLength(1);
  });

  it("treats a bare program as a program", () => {
    expect(extractOpenUIBlocks(PROGRAM)).toEqual({ prose: "", programs: [PROGRAM] });
  });

  it("leaves a text-only reply alone", () => {
    expect(extractOpenUIBlocks("Just an answer.")).toEqual({ prose: "Just an answer.", programs: [] });
  });

  it("renders a program to Block Kit", async () => {
    const card = await renderSlackCard(PROGRAM);
    expect(card?.blocks).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "header" }),
      expect.objectContaining({ type: "section" }),
    ]));
  });

  it("returns null for a program that does not parse", async () => {
    expect(await renderSlackCard("not a program")).toBeNull();
  });
});
