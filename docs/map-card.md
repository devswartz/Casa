# The person card (Map tab)

Tap a person's pin or row and their card slides up. There is no "Following" bar.

- **Peek first**: name, place, how long ago, battery and speed. Drag the grabber
  up (or tap it) for the rest: today's summary, History, Find Miley.
- **Close it any way you like**: swipe down (far or fast), the **Close** button,
  a tap on the bare map, the same person again, or the phone's back gesture.
  A short pull from the full card only steps back to the peek.
- **Everyone else stays on the map.** The open person gets a bigger pin and a halo.
- **Tap someone else** and the card switches to them without closing.
- **The map goes back** to where it was before you opened the card, unless you
  moved the map yourself in between: then it stays where you put it.
- **Quiet follow**: while a card is open the map nudges to keep a moving person
  in view (above the card). Touching the map ends it. No label, no lock.

Code: rules and numbers in `web/assets/map-select.js` (tested by
`test/map-select.test.mjs`); camera and sheet in `map-view.js`
(`closeCard`, `followNudge`, `wireDrag`); look in `styles.css`.
Phone check with screenshots: `node tools/map-render/select.mjs <outdir>`
(WebKit, iPhone 14; needs `playwright` resolvable).
