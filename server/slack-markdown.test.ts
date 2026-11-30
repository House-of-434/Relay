import { describe, expect, it } from "vitest";

import { chunkSlackText, toSlackMarkdown } from "./slack-markdown.ts";

describe("Slack markdown", () => {
  it("converts links, bold, headings, and strikethrough", () => {
    expect(toSlackMarkdown("**bold** and ~~gone~~\n\n# Title")).toBe("*bold* and ~gone~\n\n*Title*");
    expect(toSlackMarkdown("see [the deck](https://example.test/deck)")).toBe("see <https://example.test/deck|the deck>");
  });

  it("escapes user-controlled angle brackets", () => {
    expect(toSlackMarkdown("<@U123> hello")).toBe("&lt;@U123&gt; hello");
  });

  it("leaves code alone", () => {
    expect(toSlackMarkdown("`**not bold**` and **bold**")).toBe("`**not bold**` and *bold*");
    expect(toSlackMarkdown("```\n**not bold**\n```")).toBe("```\n**not bold**\n```");
  });

  it("chunks on line boundaries", () => {
    expect(chunkSlackText("a\nb\nc", 3)).toEqual(["a\nb", "c"]);
  });

  it("hard-splits a single line longer than the limit", () => {
    expect(chunkSlackText("abcdef", 3)).toEqual(["abc", "def"]);
  });
});
