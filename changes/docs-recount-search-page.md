### Fixed

- **3.21.4's numbers for the `search all` page of 20 hits are recounted.** The page scorer missed pages where every
  hit came from one chat ([cli-testing#556](https://github.com/WireCatLabs/cli-testing/pull/556)). On the owner's
  real-data set (65 questions) twenty lines in rank order show the answer on 55, not 53, against 50 with the cap
  (unchanged) and 52 with ten lines, not 46. The 20-hit page is still the best of the variants. No code changed.
