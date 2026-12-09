/**
 * Guest-join smoke with a scripted gesture cycle (local test rig, untracked).
 *
 *   pnpm exec tsx services/scribe-capture/avatar-join-smoke.ts
 *
 * Env:
 *   AVATAR_MEET  meeting URL (default: https://meet.google.com/vvt-fzhe-ipa)
 */
import { mkdirSync } from "node:fs";

import { chromium } from "playwright";

import { AVATAR_INIT_SCRIPT } from "./src/avatar-init.js";
import { getJoinBrowserArgs, joinMeeting, leaveGoogleMeet } from "../../third_party/vexa-capture/core/meetings/modules/join/src/index.js";

const MEETING = process.env.AVATAR_MEET || "https://meet.google.com/vvt-fzhe-ipa";
const GESTURES = ["nod", "surprised", "happy", "thinking", "listen"] as const;
const STEP_MS = 5000;
const OUT = "/private/var/folders/bb/_7c_tp6x5yz_39tq724bm5pc0000gn/T/opencode/avatar-smoke";

async function main(): Promise<void> {
  mkdirSync(OUT, { recursive: true });
  const args = getJoinBrowserArgs().filter((a) => a !== "--incognito");
  const context = await chromium.launch({
    channel: "chrome",
    headless: false,
    args: [...args, "--no-sandbox", "--autoplay-policy=no-user-gesture-required"],
  });
  const page = await context.newPage();
  // The vendored join writes checkpoints to the container path
  // /app/storage/screenshots; redirect them to the local scratch dir.
  const origShot = page.screenshot.bind(page);
  (page as any).screenshot = (opts: any = {}) =>
    origShot(typeof opts.path === "string" && opts.path.startsWith("/app/storage/screenshots")
      ? { ...opts, path: opts.path.replace("/app/storage/screenshots", OUT) }
      : opts);
  await page.addInitScript({ content: AVATAR_INIT_SCRIPT });
  await page.addInitScript({ content: `window.__scribeGmeetConfig = ${JSON.stringify({ selfName: "Relay Avatar", maxStreams: 12, debug: false })};` });
  console.log("navigating", MEETING);
  await page.goto(MEETING, { waitUntil: "domcontentloaded", timeout: 60_000 });

  const result = await joinMeeting(page, {
    meetingUrl: MEETING,
    platform: "google_meet",
    botName: "Relay Avatar",
    authenticated: false,
    uiInteractionMode: "synthetic",
    waitingRoomTimeoutMs: 5 * 60_000,
  });
  console.log("join result", JSON.stringify(result));
  if (!result.admitted) {
    await page.screenshot({ path: `${OUT}/not-admitted.png` }).catch(() => {});
    await context.close();
    return;
  }

  try {
    const cam = page.locator('button[aria-label*="Turn on camera"]').first();
    await cam.waitFor({ state: "visible", timeout: 10_000 });
    await cam.click({ timeout: 3000 });
    console.log("camera on");
  } catch (e) {
    console.log("camera toggle failed", String(e).slice(0, 200));
  }

  let i = 0;
  const playNext = () => {
    const g = GESTURES[i % GESTURES.length];
    i += 1;
    void page.evaluate((name) => (window as any).__relayAvatar?.play?.(name), g)
      .then(() => console.log(new Date().toISOString(), "avatar gesture ->", g))
      .catch(() => console.log("gesture evaluate failed (closing?)"));
  };
  playNext();
  const timer = setInterval(playNext, STEP_MS);
  const stop = () => {
    clearInterval(timer);
    void leaveGoogleMeet(page).finally(() => context.close());
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  // Keep the process alive until killed (test rig).
  await new Promise(() => {});
}

main().catch((e) => {
  console.error("smoke failed", e);
  process.exitCode = 1;
});
