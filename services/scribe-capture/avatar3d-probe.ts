/** Scratch probe: rAF callback names + fpsStats from the 3D bundle. Delete after. */
import { chromium } from "playwright";

async function main(): Promise<void> {
  const browser = await chromium.launch({
    channel: "chrome",
    headless: true,
    args: ["--no-sandbox", "--autoplay-policy=no-user-gesture-required", "--enable-unsafe-swiftshader"],
  });
  const page = await browser.newPage();
  page.on("pageerror", (e) => console.log("[pageerror]", String(e).slice(0, 300)));
  // Record every rAF callback name BEFORE the bundle installs its wrapper.
  await page.addInitScript({
    content: `
      window.__rafNames = [];
      const orig = window.requestAnimationFrame.bind(window);
      window.requestAnimationFrame = (cb) => {
        window.__rafNames.push(cb.name || "(anon)");
        return orig(cb);
      };
    `,
  });
  await page.addInitScript({
    content: `window.__relayAvatar3dConfig = {"width":480,"height":270,"fps":24,"adaptive":false,"forceFail":false};`,
  });
  await page.addInitScript({ path: "dist/avatar3d.bundle.js" });
  await page.goto("https://example.com", { timeout: 20_000 });

  const out = await page.evaluate(async () => {
    const stream = await navigator.mediaDevices.getUserMedia({ video: true });
    const track = stream.getVideoTracks()[0];
    await new Promise((r) => setTimeout(r, 3000));
    const s1 = (window as any).__relayAvatar?.fpsStats?.();
    await new Promise((r) => setTimeout(r, 2000));
    const s2 = (window as any).__relayAvatar?.fpsStats?.();
    const counts: Record<string, number> = {};
    for (const n of (window as any).__rafNames) counts[n] = (counts[n] || 0) + 1;
    return {
      state: (window as any).__relayAvatar?.state?.(),
      track: track ? `${track.readyState} ${track.getSettings().width}x${track.getSettings().height}` : null,
      stats1: s1,
      stats2: s2,
      rafNamesTop: Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 8),
    };
  });
  console.log(JSON.stringify(out, null, 2));
  await browser.close();
  process.exit(0);
}

main().catch((e) => { console.error("probe failed", e); process.exit(1); });
