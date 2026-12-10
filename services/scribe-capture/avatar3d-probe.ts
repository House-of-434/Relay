/** Scratch: probe tile video state + canvas pixels in an admitted page. Delete after. */
import { chromium } from "playwright";

async function main(): Promise<void> {
  const browser = await chromium.launch({
    channel: "chrome",
    headless: true,
    args: ["--no-sandbox", "--autoplay-policy=no-user-gesture-required", "--enable-unsafe-swiftshader"],
  });
  const page = await browser.newPage();
  page.on("pageerror", (e) => console.log("[pageerror]", String(e).slice(0, 200)));
  await page.addInitScript({
    content: `window.__relayAvatar3dConfig = {"width":480,"height":270,"fps":24,"adaptive":true,"forceFail":false};`,
  });
  await page.addInitScript({ path: "dist/avatar3d.bundle.js" });
  await page.goto("https://example.com", { timeout: 20_000 });

  const out = await page.evaluate(async () => {
    const stream = await navigator.mediaDevices.getUserMedia({ video: true });
    const track = stream.getVideoTracks()[0]!;
    await new Promise((r) => setTimeout(r, 2500));

    // Canvas pixel probe via the track: draw current frame through a video sink.
    const probe = await (async () => {
      try {
        const c = document.createElement("canvas");
        c.width = track.getSettings().width ?? 480;
        c.height = track.getSettings().height ?? 270;
        const ctx = c.getContext("2d", { willReadFrequently: true })!;
        (window as any).__relayAvatar.play("happy");
        await new Promise((r) => setTimeout(r, 1200));
        const src = (window as any).__relayAvatar._canvas ?? document.querySelectorAll("canvas")[document.querySelectorAll("canvas").length - 1];
        ctx.drawImage(src, 0, 0, c.width, c.height);
        const d = ctx.getImageData(0, 0, c.width, c.height).data;
        let sum = 0, n = 0, nonWhite = 0, nonBlack = 0;
        for (let i = 0; i < d.length; i += 400) { sum += d[i] + d[i+1] + d[i+2]; n++; if (d[i] < 250 || d[i+1] < 250) nonWhite++; if (d[i] > 5 || d[i+1] > 5) nonBlack++; }
        return { avg: Math.round(sum / Math.max(1, n)), nonWhitePct: Math.round((nonWhite / Math.max(1, n)) * 100), nonBlackPct: Math.round((nonBlack / Math.max(1, n)) * 100) };
      } catch (e) {
        return { error: String(e).slice(0, 120) };
      }
    })();

    const stats = (window as any).__relayAvatar?.fpsStats?.();
    return { trackState: track.readyState, settings: track.getSettings(), probe, stats, state: (window as any).__relayAvatar?.state?.() };
  });
  console.log(JSON.stringify(out, null, 2));
  await browser.close();
  process.exit(0);
}

main().catch((e) => { console.error("probe failed", e); process.exit(1); });
