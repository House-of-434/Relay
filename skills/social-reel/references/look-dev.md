# Look-dev

Every video gets its own design from what the person gave us. There are no baked-in style presets. Decide the look before writing the EDL and put the tokens in `brand`.

## Where the look comes from

1. **Brand assets in the material** — a brand folder in Drive, files the person attached, or assets already in this workspace. Look for a logo (`logo.png`, SVG exported to PNG), a font (`.ttf`/`.otf`; only use fonts the person supplied), and a colour guide. Copy them into `reel/brand/` (for example `reel/brand/logo.png`, `reel/brand/font.ttf`) and point the EDL at those paths. Do not copy fonts or logos from random websites.
2. **A reference video or file the person named** — probe it first (it appears in the same probe sheets if you add it to `assets.json`). Match its aspect, cut rhythm and energy; pick colours from what is already on brand, not by copying a creator's watermark, logo or face.
3. **Brand site or prompt information** — if the request names a brand or site and the browser/fetch tools are available, read the site to confirm the palette and tone. Only download assets the person is entitled to use. If no browser is available, use what is in the prompt text.
4. **Nothing at all** — use the restrained defaults: dark primary `#111111`, one accent colour sampled from the footage or event signage, white text, system sans font. Say briefly that you used defaults because no brand kit was given.

## Checks before choosing colours

- Text must stay readable: dark text on light/photo panels, white text on dark, and captions get the built-in dark box. Do not put light text directly on a bright sky.
- One accent colour per video is enough; it appears on the hook card background and the lower-third bar.
- Logo watermark: bottom-right at ~140 px wide (or the corner that keeps clear of faces and captions), opacity 0.85–0.95. Hide it (`watermark.enabled: false`) if the person asked for no watermark or the footage already carries one.
- Captions/lower-thirds: short, sentence case or uppercase kicker, never over a face.

## Output of this step

You do not need a separate file. Put the chosen tokens in `edl.json` under `brand`, and note in your final message where the look came from.
