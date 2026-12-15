import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { loadBundledSkills, renderSkillInstructions, selectBundledSkills } from "./skill-library.ts";

const skills = loadBundledSkills(fileURLToPath(new URL("../skills", import.meta.url)));

describe("bundled social-reel skill", () => {
  it("ships with a valid manifest that requires the drive capability", () => {
    const skill = skills.find((entry) => entry.manifest.id === "social-reel");
    expect(skill).toBeDefined();
    expect(skill?.manifest.requiredCapabilities).toEqual(["drive"]);
    expect(skill?.manifest.defaultEnabled).toBe(true);
  });

  it("is selected only on a Drive-capable turn whose request matches a trigger", () => {
    const ids = (text: string, capabilities: string[]) =>
      selectBundledSkills(text, capabilities, skills).map((skill) => skill.manifest.id);
    expect(ids("Make an event reel from the Drive folder", ["drive"])).toContain("social-reel");
    expect(ids("Make an event reel from the Drive folder", [])).not.toContain("social-reel");
    expect(ids("What time is the meeting?", ["drive"])).not.toContain("social-reel");
  });

  it("exposes its skill root so the instructions can call the bundled scripts", () => {
    const skill = skills.find((entry) => entry.manifest.id === "social-reel")!;
    const text = renderSkillInstructions([skill], { includeRoot: true });
    expect(text).toContain(`root="${skill.directory}"`);
    expect(text).toContain("$REEL_SKILL/scripts/reel.mjs");
  });
});
