---
name: social-reel
description: Find photos and videos in Google Drive, look at them, and cut a finished vertical social video with ffmpeg.
---

# Social reel

Turn event photos and clips in Google Drive into a finished social video — or, when the person asks to review, sample or plan first, a reviewable script and shot list — in the thread, without installing anything. The renderer is already installed in this deployment; all working files live under `reel/` in the conversation folder.

If the request is research/planning (sample event folders, recap/wrap-video script for review, shot list, content plan), read `references/planning.md` and follow that route before rendering anything.

The skill block that delivered these instructions carries a `root` attribute with this skill's absolute path. Use it as `$REEL_SKILL` below (`node "$REEL_SKILL/scripts/reel.mjs" ...`).

Never run `npm`, `npx`, `pnpm`, `pip`, `git clone`, or install packages. If `ffmpeg` or `node` is missing, say so and stop.

## 1. Preflight and intake

- Confirm the Drive tools (`drive_list_drives`, `drive_search`, `drive_list_folder`, `drive_download`) are available. If they are not, say Google Drive is not connected for this chat and stop.
- Check `ffmpeg -version` once.
- Decide from the request: platform/aspect (default 1080×1920 vertical, 30 fps), target length (default 20–35 s), and whether the person named a folder, a reference, or a brand.
- Ask only when the folder is ambiguous or the request contradicts itself. Otherwise choose sensible defaults and proceed.

## 2. Find the footage

1. Use `drive_list_drives` / `drive_search` to locate the event or brand folder. If several folders match, show names and links and ask which one.
2. Use `drive_list_folder` (`mimeType` filters or the listing) to inventory photos (`image/*`) and videos (`video/*`). Work from names, sizes and modified times first; do not download the whole folder.
3. Choose a varied set for the story: wide shots, people, details (food, signage, merch), reactions, and one hero moment. Start with at most 10–12 assets unless the person asks for more.
4. Download each chosen file with `drive_download`. Move the returned local file into `reel/work/src/` (create it with shell `mkdir -p reel/work/src`; use `mv`; if a name collides add a short suffix). Keep the `fileId`, original name, and new path.
5. Write `reel/work/assets.json`:

```json
{
  "assets": [
    { "fileId": "1AbC...", "name": "fx30_5989.MP4", "path": "reel/work/src/fx30_5989.MP4" },
    { "fileId": "1XyZ...", "name": "IMG_1042.JPG", "path": "reel/work/src/IMG_1042.JPG" }
  ]
}
```

If `drive_download` refuses a file as oversized, skip it and say which file and why; never try to download around the limit. This deployment allows files up to 4 GB: HD and 4K clips of several hundred MB are normal and expected — do not apply a blanket ~300 MB cutoff. Choose clips for editorial value, keep the total downloaded for one pass to a few GB, and delete rejected downloads promptly.

## 3. Look at the media

Run:

```bash
node "$REEL_SKILL/scripts/reel.mjs" probe --work reel/work
```

It writes `reel/work/index.json` and `reel/work/sheets/overview-*.jpg` (one labelled frame per asset) plus `reel/work/sheets/clip-<id>.jpg` (a strip per video) and `reel/work/sheets/full-<id>.jpg` for photos.

- **Open the overview sheets with your image/file-reading tool first.** Each tile is labelled with the asset id and a timestamp (`A03 00:12.4`); `index.json` maps ids to paths, durations, shots and times. If `index.json` says `"labels": "none"`, use the tile position and the sheet order from `index.json`.
- Look at the strips of the video clips you shortlisted; use `full-<id>.jpg` or the original photo when you need a closer look.
- Files with an `error` (for example an unreadable HEIC) cannot be used; mention them if they mattered to the person.
- Do not guess what is in a shot from its filename alone. Pick shots from what you actually see: who is in frame, what they are doing, where the action is.

## 4. Decide the look

Read `$REEL_SKILL/references/look-dev.md` and `$REEL_SKILL/references/formats.md`, then write down the palette, type, logo/watermark and pacing you derived from the person's brand info (or, when there is none, a restrained default). Put brand tokens directly in the EDL (`brand`).

## 5. Write the EDL

Write `reel/work/edl.json`. Every path is relative to the conversation folder (where you run the commands). Example:

```json
{
  "version": 1,
  "output": { "width": 1080, "height": 1920, "fps": 30, "crf": 17, "preset": "medium" },
  "brand": {
    "primaryColor": "#111111",
    "accentColor": "#FF5A1F",
    "textColor": "#FFFFFF",
    "logo": "reel/brand/logo.png",
    "font": "reel/brand/font.ttf",
    "watermark": { "position": "bottom-right", "width": 140, "opacity": 0.9, "margin": 48 }
  },
  "audio": { "music": "reel/brand/music.m4a", "musicVolume": 0.18, "loudnessTarget": -14 },
  "scenes": [
    { "kind": "card", "style": "hook", "text": "Physical AI, in one room", "kicker": "House of 434", "duration": 2.0 },
    { "kind": "clip", "src": "reel/work/src/fx30_5964.MP4", "in": 3.2, "out": 5.0, "focus": { "x": 0.5, "y": 0.45 },
      "overlay": { "text": "Founders and funders", "style": "lower-third", "from": 0.2, "to": 1.7 } },
    { "kind": "photo", "src": "reel/work/src/IMG_1042.JPG", "duration": 2.2, "focus": { "x": 0.5, "y": 0.4 }, "zoom": { "from": 1.0, "to": 1.06 } },
    { "kind": "card", "style": "end", "text": "See you at the next one", "duration": 2.0 }
  ]
}
```

Rules that the renderer enforces:

- `output`: `width`/`height` even (default 1080×1920), `fps` 30, `crf` 16–18, `preset` `medium`.
- `scenes` play in order. Kinds:
  - `clip`: `src`, `in`, `out` seconds inside the probed duration (minimum 0.2 s), optional `focus` `{x, y}` 0–1 (which point of the source stays in frame; 0.5 is center), optional `volume` 0–3, optional `overlay`.
  - `photo`: `src`, `duration` seconds (default 2.5), optional `focus`, optional `zoom {from,to}` between 1 and 1.6 (equal values mean still; gentle 1→1.06 reads well), optional `overlay`.
  - `card`: `style` `hook` | `end` | `title` | `text`, `text`, optional `kicker`, `duration`, optional `background`/`textColor` hex colours.
  - `overlay` on a clip or photo: `text`, `style` `lower-third` | `title`, `from`/`to` seconds within that scene. Keep text short (3–8 words); the renderer wraps it.
- `brand`: any of `primaryColor`, `accentColor`, `textColor` (`#RRGGBB`), `font` (`.ttf`), `logo` (`.png` with transparency), `watermark` (`position` `bottom-right` | `bottom-left` | `top-right` | `top-left`, `width`, `opacity`, `margin`; `enabled: false` to hide). A logo without a `watermark` block becomes a bottom-right watermark at 140 px.
- `audio`: optional `music` path (use only music the person supplied or that is in the Drive folder / workspace; never invent a track), `musicVolume`, `loudnessTarget` (default −14 LUFS). Clip audio is kept unless `volume` is 0.

Editorial defaults (adapt to what the person asked):

- 20–35 s total, hook card 1.5–2.5 s → 3–6 shots of 1.5–4 s → end card ~2 s.
- Match the person's reference pacing if one was given; otherwise keep cuts on natural motion/action and avoid cutting mid-gesture.
- Choose `in`/`out` from the probe shots and strip frames so the subject is clear and the action lands. Avoid ceiling/floor/gear-only shots.
- Choose `focus` so the main subject stays inside the vertical frame.
- Use at most one lower-third or title per couple of scenes, not on every shot.

## 6. Render

```bash
node "$REEL_SKILL/scripts/reel.mjs" render --edl reel/work/edl.json --out reel/out/<slug>.mp4
```

One ffmpeg pass encodes the whole video (H.264 High, yuv420p, AAC 48 kHz stereo, faststart). If render fails, read the error; fix the EDL or paths and retry once. If it fails again, report the exact error instead of improvising another renderer.

## 7. Verify

```bash
node "$REEL_SKILL/scripts/reel.mjs" verify --edl reel/work/edl.json --out reel/out/<slug>.mp4
```

It prints PASS/FAIL lines and JSON, and exits non-zero on failure. Checks: video/audio streams, resolution and frame rate, pixel format, duration vs the EDL, audio covering video, faststart, no unexpected black or frozen spans, loudness −14 ± 2 LUFS and true peak. If something fails, fix the EDL and re-render; report the pass result, not just the file.

Look at the result too: extract a frame or two from the output if something looks uncertain (`ffmpeg -ss <t> -i reel/out/<slug>.mp4 -frames:v 1 reel/work/check.jpg`) and open it with your image tool before delivery.

## 8. Deliver and clean up

- Attach the MP4 with `attach_file` (`path: "reel/out/<slug>.mp4"`). Refer to it by filename; do not paste local paths in chat.
- Tell the person what was used (folder, assets, length, any skipped files or failures).
- After a successful render and verify, delete downloaded sources and thumbnails to keep the workspace small: `rm -rf reel/work/src reel/work/sheets`. Keep `reel/work/edl.json`, `reel/work/assets.json`, `reel/work/index.json` and `reel/out/` so a follow-up re-cut (for example "shorter" or "swap the hook") can reuse them; if sources are gone, download only the clips you need again.
- Upload to Drive only when the person explicitly asks, using `drive_upload` with the finished MP4 and the folder they name. Never upload automatically.
