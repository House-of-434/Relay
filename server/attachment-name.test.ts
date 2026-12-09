import { describe, expect, it } from "vitest";

import { safeAttachmentName } from "./attachment-name.ts";

describe("safeAttachmentName", () => {
  it("keeps an ordinary name", () => {
    expect(safeAttachmentName("Q3 report.pdf", "attachment")).toBe("Q3 report.pdf");
  });

  it("drops directory parts instead of trusting them", () => {
    expect(safeAttachmentName("../../evil/notes.txt", "attachment")).toBe("notes.txt");
    expect(safeAttachmentName("C:\\Users\\me\\deck.pdf", "attachment")).toBe("deck.pdf");
  });

  it("replaces reserved and control characters", () => {
    expect(safeAttachmentName('a:b?c*d"e|f<g>h.pptx', "attachment")).toBe("a_b_c_d_e_f_g_h.pptx");
    expect(safeAttachmentName("tab\there\u0007.txt", "attachment")).toBe("tab_here_.txt");
  });

  it("removes leading dots and collapses whitespace", () => {
    expect(safeAttachmentName("...hidden   name.txt", "attachment")).toBe("hidden name.txt");
  });

  it("falls back when nothing usable is left", () => {
    expect(safeAttachmentName(undefined, "attachment")).toBe("attachment");
    expect(safeAttachmentName("   ", "attachment")).toBe("attachment");
    expect(safeAttachmentName("...", "attachment")).toBe("attachment");
    expect(safeAttachmentName("../", "attachment")).toBe("attachment");
  });

  it("bounds the length without splitting a character", () => {
    const long = "é".repeat(400);
    expect(Array.from(safeAttachmentName(long, "attachment")).length).toBe(180);
  });
});
