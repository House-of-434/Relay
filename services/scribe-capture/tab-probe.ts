/** Scratch: two-page background-tab FPS probe. Delete after. */
import { chromium } from "playwright";

async function main(): Promise<void> {
  const browser = await chromium.launch({
    channel: "chrome",
    headless: true,
    args: [
      "--no-sandbox", "--autoplay-policy=no-user-gesture-required",
      "--disable-background-timer-throttling", "--disable-renderer-backgrounding",
      "--disable-backgrounding-occluded-windows",
    ],
  });
  const ctx = await browser.newContext();
  const mk = async () => {
    const p = await ctx.newPage();
    await p.addInitScript({ content: `window.__relayAvatar3dConfig={"width":320,"height":180,"fps":24,"adaptive":true,"forceFail":false};` });
    await p.addInitScript({ path: "dist/avatar3d.bundle.js" });
    await p.goto("https://example.com", { timeout: 20_000 });
    await p.evaluate(async () => { await navigator.mediaDevices.getUserMedia({ video: true }); });
    return p;
  };
  const a = await mk();
  const b = await mk();
  // b is the background tab now.
  await new Promise((r) => setTimeout(r, 9000));
  const read = async (p: any) => p.evaluate(() => (window as any).__relayAvatar?.fpsStats?.());
  const sa1 = await read(a);
  const sb1 = await read(b);
  await new Promise((r) => setTimeout(r, 6000));
  const sa2 = await read(a);
  const sb2 = await read(b);
  // Swap focus.
  await b.bringToFront();
  await new Promise((r) => setTimeout(r, 9000));
  const sa3 = await read(a);
  const sb3 = await read(b);
  const fps = (s: any) => (s && s.avgIntervalMs > 0 ? Math.round((1000 / s.avgIntervalMs) * 10) / 10 : 0);
  console.log(JSON.stringify({
    foregroundA: [fps(sa1), fps(sa2)], backgroundB: [fps(sb1), fps(sb2)],
    afterSwap_backgroundA: fps(sa3), afterSwap_foregroundB: fps(sb3),
    raw: { sa1, sb1, sa2, sb2, sa3, sb3 },
  }, null, 2));
  await browser.close();
  process.exit(0);
}
main().catch((e) => { console.error("probe failed", e); process.exit(1); });
