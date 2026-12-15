# Formats and output rules

- **Vertical 9:16** is the default: `output.width: 1080`, `output.height: 1920`, `fps: 30`, `crf: 17`, `preset: "medium"`.
- Square `1080×1080` (feed) and landscape `1920×1080` work with the same EDL; the renderer centre-crops or focus-crops every source to the chosen frame. Only change aspect when the person asked for it or named a platform that needs it.
- Keep captions and lower-thirds inside the safe area: the renderer places them above the bottom ~30% where platform UI sits, with a 6% side margin.
- Audio: clip sound stays at `volume: 1`; music (only if supplied) sits low (`musicVolume` 0.12–0.22) under speech. Final loudness is normalized to −14 LUFS with −1.5 dBTP ceiling.
- Delivery: H.264 High, yuv420p, AAC 48 kHz stereo, `+faststart` MP4. No 4K output.
- Do not upscale stills beyond what their resolution supports; a 4000 px photo is plenty for 1080×1920.
