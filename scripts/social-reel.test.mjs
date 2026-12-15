import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import { coverGeometry, normalizeEdl, totalDuration, wrapText } from "../skills/social-reel/scripts/lib/edl.mjs";
import { buildRenderPlan } from "../skills/social-reel/scripts/lib/filtergraph.mjs";
import { chooseStripTimes, heroTime, parseSceneCuts, shotsFromCuts } from "../skills/social-reel/scripts/lib/probe.mjs";
import { isFaststart, parseBlackIntervals, parseFreezeIntervals, parseLoudness } from "../skills/social-reel/scripts/lib/verify.mjs";

const REEL = fileURLToPath(new URL("../skills/social-reel/scripts/reel.mjs", import.meta.url));
const temporary = [];
const tempDir = (prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temporary.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of temporary) rmSync(dir, { recursive: true, force: true });
});

const hasFfmpeg = spawnSync("ffmpeg", ["-version"], { encoding: "utf8" }).status === 0;

describe("EDL and geometry", () => {
  it("fills defaults and computes scene durations", () => {
    const edl = normalizeEdl({
      version: 1,
      scenes: [
        { kind: "clip", src: "a.mp4", in: 1, out: 1.6 },
        { kind: "photo", src: "b.jpg" },
        { kind: "card", style: "hook", text: "Hello", duration: 2 },
      ],
    });
    expect(edl.output).toEqual({ width: 1080, height: 1920, fps: 30, crf: 17, preset: "medium" });
    expect(edl.scenes[0]).toMatchObject({ duration: 0.6, focus: { x: 0.5, y: 0.5 }, volume: 1, overlay: null });
    expect(edl.scenes[1]).toMatchObject({ duration: 2.5, zoom: { from: 1, to: 1.05 } });
    expect(totalDuration(edl)).toBeCloseTo(5.1, 5);
  });

  it("rejects invalid scenes with clear messages", () => {
    expect(() => normalizeEdl({ version: 1, scenes: [] })).toThrow(/non-empty/);
    expect(() => normalizeEdl({ version: 1, scenes: [{ kind: "clip", src: "a.mp4", in: 2, out: 1 }] })).toThrow(/out - in/);
    expect(() => normalizeEdl({
      version: 1,
      scenes: [{ kind: "clip", src: "a.mp4", in: 0, out: 1, overlay: { text: "x", from: 0.5, to: 2 } }],
    })).toThrow(/overlay/);
    expect(() => normalizeEdl({ version: 1, output: { width: 1081 }, scenes: [{ kind: "card", text: "x" }] })).toThrow(/even/);
    expect(() => normalizeEdl({ version: 1, scenes: [{ kind: "photo", src: "b.jpg", zoom: { from: 1, to: 2 } }] })).toThrow(/zoom/);
  });

  it("cover-fits a landscape source around the chosen focus point", () => {
    const center = coverGeometry(3840, 2160, 1080, 1920, { x: 0.5, y: 0.5 });
    expect(center.scaleH).toBeGreaterThanOrEqual(1920);
    expect(center.scaleW).toBeGreaterThanOrEqual(1080);
    expect(center.x).toBeGreaterThan(0);
    const left = coverGeometry(3840, 2160, 1080, 1920, { x: 0, y: 0.5 });
    const right = coverGeometry(3840, 2160, 1080, 1920, { x: 1, y: 0.5 });
    expect(left.x).toBe(0);
    expect(right.x).toBe(right.scaleW - 1080);
    expect(right.x).toBeGreaterThan(center.x);
    expect(coverGeometry(1080, 1920, 1080, 1920).scaleW).toBe(1080);
  });

  it("wraps text by words and keeps explicit lines", () => {
    expect(wrapText("one two three four", 9)).toEqual(["one two", "three", "four"]);
    expect(wrapText("top\nbottom", 20)).toEqual(["top", "bottom"]);
  });
});

describe("filtergraph planning", () => {
  it("plans one ffmpeg pass with staged text and no absolute paths in the filtergraph", () => {
    const edl = normalizeEdl({
      version: 1,
      brand: { font: "reel/font.ttf", logo: "reel/logo.png", accentColor: "#FF5A1F", primaryColor: "#111111", textColor: "#FFFFFF" },
      audio: { music: "reel/music.m4a" },
      scenes: [
        { kind: "clip", src: "reel/a.mp4", in: 1, out: 2.5, focus: { x: 0.4, y: 0.5 }, overlay: { text: "Founders and funders", style: "lower-third", from: 0.2, to: 1.2 } },
        { kind: "photo", src: "reel/b.jpg", duration: 2, focus: { x: 0.5, y: 0.4 }, zoom: { from: 1, to: 1.1 } },
        { kind: "card", style: "hook", text: "Physical AI, in one room", kicker: "House of 434", duration: 2 },
      ],
    });
    edl.brand.fontAbs = "/abs/font.ttf";
    edl.brand.logoAbs = "/abs/logo.png";
    edl.audio.musicAbs = "/abs/music.m4a";
    edl.scenes = edl.scenes.map((scene) => (scene.kind === "card" ? scene : { ...scene, absSrc: `/abs/${scene.src}` }));
    const media = new Map([
      ["/abs/reel/a.mp4", { kind: "video", width: 3840, height: 2160, duration: 10, fps: 30, hasAudio: true }],
      ["/abs/reel/b.jpg", { kind: "image", width: 4000, height: 3000, duration: 0, fps: 0, hasAudio: false }],
    ]);
    const plan = buildRenderPlan(edl, media);
    expect(plan.needsFont).toBe(true);
    expect(plan.needsLogo).toBe(true);
    expect(plan.duration).toBeCloseTo(5.5, 5);
    expect(plan.filterComplex).toContain("concat=n=3:v=1:a=1");
    expect(plan.filterComplex).toContain("drawtext=");
    expect(plan.filterComplex).toContain("zoompan=");
    expect(plan.filterComplex).toContain("loudnorm=I=-14");
    expect(plan.filterComplex).not.toContain("/abs/");
    expect(plan.textFiles.length).toBeGreaterThanOrEqual(3);
    expect(plan.outputArgs).toEqual(expect.arrayContaining(["libx264", "+faststart", "[aout]"]));
    expect(plan.inputArgs).toEqual(expect.arrayContaining(["-i", "/abs/reel/b.jpg", "-i", "/abs/music.m4a", "-i", "logo.png"]));
  });
});

describe("probe and verify helpers", () => {
  it("turns scene-detector output into shots and strip times", () => {
    const cuts = parseSceneCuts("frame:1 pts:10 pts_time:0.5\nframe:2 pts:20 pts_time:0.9\nframe:3 pts:30 pts_time:4.0\n", 10);
    expect(cuts).toEqual([0.5, 4]);
    const shots = shotsFromCuts(cuts, 10);
    expect(shots).toEqual([{ start: 0, end: 0.5 }, { start: 0.5, end: 4 }, { start: 4, end: 10 }]);
    expect(heroTime(shots)).toBe(7);
    expect(chooseStripTimes(10, shots)).toEqual([0.3, 2.3, 7]);
    expect(chooseStripTimes(1, [{ start: 0, end: 1 }]).length).toBe(3);
  });

  it("parses detector logs", () => {
    expect(parseBlackIntervals("black_start:0.5 black_end:1.2 black_duration:0.7")).toEqual([{ start: 0.5, end: 1.2 }]);
    expect(parseFreezeIntervals("freeze_start: 1.0\nfreeze_end: 2.5\nfreeze_start: 4.0", 10)).toEqual([{ start: 1, end: 2.5 }, { start: 4, end: 10 }]);
    expect(parseLoudness("  Integrated loudness:\n    I: -14.2 LUFS\n  True peak:\n    Peak: -1.4 dBFS")).toEqual({ integrated: -14.2, truePeak: -1.4 });
  });
});

describe.skipIf(!hasFfmpeg)("render pipeline with ffmpeg", () => {
  it("probes, renders and verifies a recap from generated fixtures", () => {
    const dir = tempDir("reel-pipeline-");
    mkdirSync(join(dir, "reel/work/src"), { recursive: true });
    const ok = (args) => {
      const result = spawnSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...args], { encoding: "utf8" });
      if (result.status !== 0) throw new Error(result.stderr);
    };
    ok([
      "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30:duration=2.5",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=2.5",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest",
      join(dir, "reel/work/src/clip-a.mp4"),
    ]);
    ok([
      "-f", "lavfi", "-i", "testsrc2=size=360x640:rate=30:duration=1.5",
      "-f", "lavfi", "-i", "sine=frequency=330:duration=1.5",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest",
      join(dir, "reel/work/src/clip-b.mp4"),
    ]);
    ok(["-f", "lavfi", "-i", "color=c=0x3366CC:s=1200x800", "-frames:v", "1", join(dir, "reel/work/src/photo.jpg")]);

    writeFileSync(join(dir, "reel/work/assets.json"), JSON.stringify({
      assets: [
        { fileId: "a", name: "clip-a.mp4", path: "reel/work/src/clip-a.mp4" },
        { fileId: "b", name: "clip-b.mp4", path: "reel/work/src/clip-b.mp4" },
        { fileId: "p", name: "photo.jpg", path: "reel/work/src/photo.jpg" },
      ],
    }));

    const cli = (...args) => spawnSync(process.execPath, [REEL, ...args], { cwd: dir, encoding: "utf8" });
    const probe = cli("probe", "--work", "reel/work");
    expect(probe.status, probe.stderr).toBe(0);
    const index = JSON.parse(readFileSync(join(dir, "reel/work/index.json"), "utf8"));
    expect(index.assets.map((asset) => asset.kind)).toEqual(["video", "video", "image"]);
    expect(index.assets.every((asset) => !asset.error)).toBe(true);
    expect(index.sheets.length).toBeGreaterThanOrEqual(3);
    for (const asset of index.assets) expect(existsSync(join(dir, asset.overview.sheet))).toBe(true);
    for (const sheet of index.sheets) expect(existsSync(join(dir, sheet))).toBe(true);

    writeFileSync(join(dir, "reel/work/edl.json"), JSON.stringify({
      version: 1,
      output: { width: 540, height: 960, fps: 30, crf: 20, preset: "veryfast" },
      scenes: [
        { kind: "clip", src: "reel/work/src/clip-a.mp4", in: 0, out: 1.4, focus: { x: 0.5, y: 0.4 } },
        { kind: "photo", src: "reel/work/src/photo.jpg", duration: 1.0, zoom: { from: 1, to: 1.08 } },
        { kind: "clip", src: "reel/work/src/clip-b.mp4", in: 0.2, out: 1.0 },
      ],
    }));

    const render = cli("render", "--edl", "reel/work/edl.json", "--out", "reel/out/test.mp4");
    expect(render.status, render.stderr).toBe(0);
    expect(JSON.parse(render.stdout).scenes).toBe(3);
    expect(isFaststart(join(dir, "reel/out/test.mp4"))).toBe(true);

    const verify = cli("verify", "--edl", "reel/work/edl.json", "--out", "reel/out/test.mp4");
    expect(verify.status, verify.stdout + verify.stderr).toBe(0);
    expect(verify.stdout).toContain('"ok": true');

    writeFileSync(join(dir, "reel/work/wrong.json"), JSON.stringify({
      version: 1,
      output: { width: 1080, height: 1920, fps: 30 },
      scenes: [{ kind: "clip", src: "reel/work/src/clip-a.mp4", in: 0, out: 1.4 }],
    }));
    const wrong = cli("verify", "--edl", "reel/work/wrong.json", "--out", "reel/out/test.mp4");
    expect(wrong.status).toBe(1);
    expect(wrong.stdout).toContain("FAIL  resolution");
  });

  it("renders a logo watermark and a music bed in the same pass", () => {
    const dir = tempDir("reel-brand-");
    mkdirSync(join(dir, "reel/work/src"), { recursive: true });
    mkdirSync(join(dir, "reel/brand"), { recursive: true });
    const ok = (args) => {
      const result = spawnSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...args], { encoding: "utf8" });
      if (result.status !== 0) throw new Error(result.stderr);
    };
    ok([
      "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30:duration=1.5",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=1.5",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest",
      join(dir, "reel/work/src/a.mp4"),
    ]);
    ok(["-f", "lavfi", "-i", "color=c=0x3366CC:s=1200x800", "-frames:v", "1", join(dir, "reel/work/src/photo.jpg")]);
    ok(["-f", "lavfi", "-i", "color=c=red@0.8:s=160x60,format=rgba", "-frames:v", "1", join(dir, "reel/brand/logo.png")]);
    ok(["-f", "lavfi", "-i", "sine=frequency=660:duration=1", "-c:a", "aac", join(dir, "reel/brand/music.m4a")]);
    writeFileSync(join(dir, "reel/work/edl.json"), JSON.stringify({
      version: 1,
      output: { width: 540, height: 960, fps: 30, crf: 20, preset: "veryfast" },
      brand: { logo: "reel/brand/logo.png", watermark: { position: "top-left", width: 120, opacity: 0.8, margin: 24 } },
      audio: { music: "reel/brand/music.m4a", musicVolume: 0.3 },
      scenes: [
        { kind: "clip", src: "reel/work/src/a.mp4", in: 0, out: 1.5 },
        { kind: "photo", src: "reel/work/src/photo.jpg", duration: 1 },
      ],
    }));
    const cli = (...args) => spawnSync(process.execPath, [REEL, ...args], { cwd: dir, encoding: "utf8" });
    const render = cli("render", "--edl", "reel/work/edl.json", "--out", "reel/out/brand.mp4");
    expect(render.status, render.stderr).toBe(0);
    const verify = cli("verify", "--edl", "reel/work/edl.json", "--out", "reel/out/brand.mp4");
    expect(verify.status, verify.stdout + verify.stderr).toBe(0);
    expect(verify.stdout).toContain('"ok": true');
  });

  const filterList = spawnSync("ffmpeg", ["-hide_banner", "-filters"], { encoding: "utf8" }).stdout ?? "";
  it.skipIf(!filterList.includes(" drawtext "))("renders cards and lower-third overlays when drawtext is available", () => {
    const dir = tempDir("reel-text-");
    mkdirSync(join(dir, "reel/work/src"), { recursive: true });
    const result = spawnSync("ffmpeg", [
      "-y", "-hide_banner", "-loglevel", "error",
      "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30:duration=1.5",
      "-c:v", "libx264", "-pix_fmt", "yuv420p",
      join(dir, "reel/work/src/a.mp4"),
    ], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    writeFileSync(join(dir, "reel/work/edl.json"), JSON.stringify({
      version: 1,
      output: { width: 540, height: 960, fps: 30, crf: 20, preset: "veryfast" },
      scenes: [
        { kind: "card", style: "hook", text: "Physical AI, in one room", kicker: "House of 434", duration: 1 },
        { kind: "clip", src: "reel/work/src/a.mp4", in: 0, out: 1, overlay: { text: "Founders and funders", style: "lower-third", from: 0.1, to: 0.9 } },
        { kind: "card", style: "end", text: "See you at the next one", duration: 1 },
      ],
    }));
    const cli = (...args) => spawnSync(process.execPath, [REEL, ...args], { cwd: dir, encoding: "utf8" });
    const render = cli("render", "--edl", "reel/work/edl.json", "--out", "reel/out/text.mp4");
    expect(render.status, render.stderr).toBe(0);
    const verify = cli("verify", "--edl", "reel/work/edl.json", "--out", "reel/out/text.mp4");
    expect(verify.status, verify.stdout + verify.stderr).toBe(0);
  });
});
