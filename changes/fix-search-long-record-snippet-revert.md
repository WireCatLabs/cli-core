### Fixed

- **A long note's or document's hit shows the passage meaning chose again, up to 320 characters.** 3.16.0 showed the
  line holding most of the asked words, with its neighbour lines, up to 480 characters. An agent benchmark run on
  that build scored lower, so the snippet is back to the 3.15 behaviour. The `also:` event line and `allHitItems`
  stay.
