import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { EngineUpdateNotice } from "./EngineSetup";

const update = {
  title: "Update Codex for GPT-6 Astra",
  message: "This Codex version predates Astra support. Update it, then refresh models.",
  command: "codex update",
};


describe("EngineUpdateNotice", () => {
  it("keeps the terminal command visible and copyable without blocking the model list", () => {
    const markup = renderToStaticMarkup(createElement(EngineUpdateNotice, { update }));

    expect(markup).toContain("data-engine-update-notice");
    expect(markup).toContain("Update Codex for GPT-6 Astra");
    expect(markup).toContain("codex update");
    expect(markup).toContain('aria-label="Copy command"');
  });
});
