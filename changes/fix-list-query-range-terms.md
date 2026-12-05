### Fixed

- **A native list reads `f>=A f<B` as the range `f:[A TO B}`.** Two bounds of one field were refused with "only once
  here", though it is how people and agents write a range first. A field that comes twice in any other way is still
  refused, and the error now shows the range form, so a caller without network does not need the docs link.
