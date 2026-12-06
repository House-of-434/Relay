import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { SlackMark } from "./ProviderIcons";

describe("Slack mark", () => {
  it("renders the official four-colour logo", () => {
    const markup = renderToStaticMarkup(createElement(SlackMark, { size: 22 }));
    for (const colour of ["#E01E5A", "#36C5F0", "#2EB67D", "#ECB22E"]) {
      expect(markup).toContain(colour);
    }
    // The old placeholder was four monochrome rectangles.
    expect(markup).not.toContain("<rect");
  });
});
