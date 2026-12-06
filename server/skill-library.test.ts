import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { parseSkillMd } from "../shared/skill-md.ts";
import { deleteUserSkill, loadBundledSkills, loadUserSkills, mergeSkills, parseSkillManifest, selectBundledSkills, skillInstructionsFor, writeUserSkill, type BundledSkill } from "./skill-library.ts";

const phone: BundledSkill = {
  directory: "/skills/phone-harness",
  instructions: "---\nname: phone-harness\ndescription: test\n---\nUse phone tools.",
  manifest: {
    id: "phone-harness",
    name: "Phone Harness",
    version: "0.1.0",
    description: "Control a phone",
    defaultEnabled: true,
    triggerTerms: ["android", "phone"],
    requiredCapabilities: ["phoneMcp"],
  },
};

describe("bundled skill library", () => {
  it("selects a skill only when both its trigger and capability are present", () => {
    const rendered = skillInstructionsFor("Open Uber on my Android", ["phoneMcp"], [phone]);
    expect(rendered).toContain("Use phone tools");
    expect(rendered).not.toContain('root="/skills/phone-harness"');
    expect(skillInstructionsFor("Open Uber on my Android", ["phoneMcp"], [phone], { includeRoot: true }))
      .toContain('root="/skills/phone-harness"');
    expect(skillInstructionsFor("Open Uber on my Android", [], [phone])).toBe("");
    expect(skillInstructionsFor("Write a poem", ["phoneMcp"], [phone])).toBe("");
  });

  it("ships the video skill and selects it from a video attachment tag", () => {
    const bundled = loadBundledSkills();
    const video = bundled.find((skill) => skill.manifest.id === "video");
    expect(video).toBeTruthy();
    expect(video?.manifest.requiredCapabilities).toEqual([]);
    const rendered = skillInstructionsFor(
      '<attached-file path="/data/.relay/attachments/abc.mp4" name="founder-demo.mp4" /> what did he say?',
      [],
      bundled,
      { includeRoot: true },
    );
    expect(rendered).toContain('id="video"');
    expect(rendered).toContain("scripts/video.sh");
    expect(skillInstructionsFor("write me a poem", [], bundled)).not.toContain('id="video"');
  });

  it("requires the manifest id to match its isolated folder", () => {
    expect(() => parseSkillManifest({
      ...phone.manifest,
      id: "other-skill",
    }, "/skills/phone-harness")).toThrow(/invalid id/);
  });

  it("loads a user skill without letting a broken sibling disable it", () => {
    const root = mkdtempSync(join(tmpdir(), "relay-skills-"));
    const valid = join(root, "file-expense");
    mkdirSync(valid);
    writeFileSync(join(valid, "manifest.json"), JSON.stringify({
      id: "file-expense", name: "File expense", version: "1.0.0", description: "File expenses",
      defaultEnabled: true, triggerTerms: ["expense"], requiredCapabilities: [],
    }));
    writeFileSync(join(valid, "SKILL.md"), "---\nname: file-expense\ndescription: File expenses\n---\nDo it safely.\n");
    const broken = join(root, "broken");
    mkdirSync(broken);
    writeFileSync(join(broken, "manifest.json"), "not json");
    writeFileSync(join(broken, "SKILL.md"), "broken");

    expect(loadUserSkills(root).map((skill) => skill.manifest.id)).toEqual(["file-expense"]);
  });

  it("does not let a user skill shadow a bundled skill id", () => {
    expect(mergeSkills([phone], [{ ...phone, instructions: "user replacement" }])).toEqual([phone]);
  });

  it("writes, reloads, and deletes a user-owned skill shared across bots", () => {
    const root = mkdtempSync(join(tmpdir(), "relay-user-skills-"));
    const written = writeUserSkill(root, {
      id: "deep-research", name: "Deep research", version: "1.0.0",
      description: "Cited research reports", defaultEnabled: true,
      triggerTerms: ["deep research"], requiredCapabilities: [],
    }, "---\nname: deep-research\ndescription: Cited research reports\n---\nCite every claim.");
    expect(written.manifest.id).toBe("deep-research");
    expect(loadUserSkills(root).map((s) => s.manifest.id)).toEqual(["deep-research"]);
    expect(skillInstructionsFor("do deep research", [], loadUserSkills(root))).toContain("Cite every claim");
    expect(deleteUserSkill(root, "deep-research")).toBe(true);
    expect(loadUserSkills(root)).toEqual([]);
    expect(deleteUserSkill(root, "deep-research")).toBe(false);
  });

  it("refuses a user skill whose manifest id does not match its folder", () => {
    const root = mkdtempSync(join(tmpdir(), "relay-user-skills-"));
    expect(() => writeUserSkill(root, {
      id: "other", name: "x", version: "1.0.0", description: "x",
      defaultEnabled: true, triggerTerms: ["x"], requiredCapabilities: [],
    }, "---\nx\n---\nbody")).not.toThrow();
    expect(deleteUserSkill(root, "../escape")).toBe(false);
  });

  it("treats a non-directory user skill root as empty", () => {
    const root = mkdtempSync(join(tmpdir(), "relay-skills-root-"));
    const file = join(root, "not-a-directory");
    writeFileSync(file, "nope");
    expect(loadUserSkills(file)).toEqual([]);
  });
});

describe("bundled verification skill", () => {
  // Build the reviewed authoring adapter inline in a tmp dir.
  const bundledRoot = mkdtempSync(join(tmpdir(), "relay-bundled-skills-"));
  const adapterDir = join(bundledRoot, "create-verification-skill");
  mkdirSync(adapterDir);
  writeFileSync(join(adapterDir, "manifest.json"), JSON.stringify({
    id: "create-verification-skill", name: "Create verification skill", version: "1.0.0",
    description: "Authors a verification skill on explicit request",
    defaultEnabled: true,
    triggerTerms: ["create-verification-skill", "make a verification skill"],
    requiredCapabilities: ["skillAuthoring"],
  }));
  writeFileSync(join(adapterDir, "SKILL.md"), [
    "---",
    "name: create-verification-skill",
    "description: Authors a verification skill on explicit request",
    "---",
    "When the person explicitly asks to create a verification skill,",
    "use the skill_manage tool to scaffold it. Never claim a skill exists",
    "until its files are written and its checks pass.",
    "",
  ].join("\n"));
  const skills = loadBundledSkills(bundledRoot);
  const instructions = skills.find((skill) => skill.manifest.id === "create-verification-skill")?.instructions ?? "";

  it("ships one reviewed authoring adapter", () => {
    const ids = skills.map((skill) => skill.manifest.id);
    expect(ids).toContain("create-verification-skill");
    expect(ids).not.toContain("maintain-verification-skill");
    expect(instructions).toContain("skill_manage");
    expect(instructions).not.toContain("~/.relay");
    expect(instructions).not.toContain("propose_routine");
  });

  it("requires skill authoring and an explicit creation request", () => {
    for (const text of [
      "/create-verification-skill for my notes app",
      "can you make a verification skill so you can prove changes work",
    ]) {
      expect(selectBundledSkills(text, [], skills)).toEqual([]);
      expect(selectBundledSkills(text, ["skillAuthoring"], skills).map((skill) => skill.manifest.id))
        .toEqual(["create-verification-skill"]);
    }
  });

  it("does not mount for generic verification or maintenance phrasing", () => {
    for (const text of [
      "please verify the numbers in this invoice",
      "maintain the verification skill for atlas",
      "the verification skill is stale",
      "make a control cli",
      "create a feature map for my app",
    ]) {
      expect(selectBundledSkills(text, ["skillAuthoring"], skills)).toEqual([]);
    }
  });
});

describe("repo changes seed", () => {
  const skills = loadBundledSkills(join(dirname(fileURLToPath(import.meta.url)), "..", "skills"));
  const markdown = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "skills", "repo-changes", "SKILL.md"), "utf8");

  it("is a per-bot seed, not a globally bundled skill", () => {
    expect(skills.map((candidate) => candidate.manifest.id)).not.toContain("repo-changes");
    expect(selectBundledSkills("Please update the website events page", [], skills).map((candidate) => candidate.manifest.id))
      .not.toContain("repo-changes");
  });

  it("describes the native Git and direct PR publish workflow", () => {
    const parsed = parseSkillMd(markdown.replace(/\r?\n/g, "\r\n"));
    if ("error" in parsed) throw new Error(parsed.error);
    expect(parsed.name).toBe("repo-changes");
    expect(markdown).toContain("github_clone");
    expect(markdown).toContain("github_open_pull_request");
    expect(markdown).not.toContain("relay_git");
  });
});
