# Sample media for the reviewer demo

Everything in this directory was made for casa and is served only by the
reviewer demo (`CASA_MEDIA_DEMO=1` in fixture mode; see `src/media-demo.ts`).
No third-party recording, footage, artwork or text is included. Titles,
authors, cast and plots are invented (`src/media-demo-catalog.ts`).

| Files | How they were made | Licence |
|---|---|---|
| `audio/*.mp3`, `audio/guide.m4b` | `tools/demo-media/make-audio.sh`: texts in `tools/demo-media/text/` written for casa, spoken by the eSpeak NG speech synthesizer, encoded by ffmpeg | Ours. eSpeak NG is GPL-3.0; the GPL covers the program, not the audio it produces. |
| `video/sample.mp4` | `tools/demo-media/make-video.sh`: ffmpeg's built-in `testsrc2` and `sine` generators, caption in DejaVu Sans | Ours. Generated signal, no source footage. |
| `img/*.jpg` | `tools/demo-media/make-images.mjs`: SVG shapes drawn in code, DejaVu fonts, rasterised by sharp | Ours. DejaVu fonts are under the Bitstream Vera / free licence, which permits embedding them in images. |

Regenerate: `npm run build`, then the three scripts above (need `ffmpeg` and
`espeak-ng`). Keep this directory small: it ships in the image.
