# Planning and review route

Use this when the person asks to **sample folders, review the archive, build a shot list, or write a script for review** — not to render a final video yet.

## 1. Inventory the events

- If an event tracker / spreadsheet exists (Drive file or in the prompt), read it with `drive_read_document` when supported; otherwise `drive_download` it and read it from the thread folder.
- List the event rows and their Drive media folders. Note rows without a folder, duplicate rows, and Drive folders not in the tracker.
- Record the inventory in `reel/research/events.json` (or a short markdown table in your notes): event name, date, city, Drive folder id/link, source, status.
- Open every folder the person named or the tracker links to with `drive_list_folder`. Check what is actually there (videos vs photos, file count, sizes) before promising anything.

## 2. Sample with the probe, never a custom frame script

- Download representative files into `reel/work/src/` with `drive_download`: one or two clips or stills per event that show something distinctive (venue, stage, crowd, a hero moment). Prefer files that fit comfortably under the deployment's 4 GB per-file cap; skip multi-gigabyte raw camera files and note them instead of downloading them. Keep total downloads modest — only a few GB at a time — and delete files you have finished reviewing.
- Write `reel/work/assets.json` and run:

```bash
node "$REEL_SKILL/scripts/reel.mjs" probe --work reel/work
```

- Look at the resulting overview sheets and clip strips with your image tool. Use `index.json` for ids, durations and sheet positions. Do not hand-roll ffmpeg contact-sheet scripts, `sleep` polling loops, or background jobs — the probe is synchronous and fast because long clips skip scene detection.
- For many events, sample in batches (one `assets.json` batch per set of events, a `--work` directory per batch if you want to keep each event's index/sheets, for example `--work reel/research/<event-slug>`). Keep notes mapping the asset ids to events.

## 3. Write the review script, not the video

When the person asked for a plan/script to review, deliver a markdown document (for example `reel/plan.md`, or whatever they asked for) with:

1. **Sources** — tracker facts, event rows, Drive folders used, folders missing access, files skipped or unreadable.
2. **Data issues** — duplicates, missing dates/links, events outside the tracker window.
3. **What the samples show** — concrete moments observed per event with asset id and timecode.
4. **Script / storyboard** — beats in order with intended length, platform/aspect (e.g. vertical reel vs X/Twitter landscape), on-screen text, caption copy, and which asset/window fills each beat.
5. **Music and credits** — only tracks the person supplied or that can be sourced with a clear license; list attribution.
6. **Open decisions** — only the choices that actually block the edit (scope, missing access, faces/consent, etc.).

Do not render final MP4s until the person approves the script, unless they explicitly asked for a draft cut too. When they do approve, write one `edl.json` per cut and use the normal `render` → `verify` → `attach_file` steps from `SKILL.md`.
