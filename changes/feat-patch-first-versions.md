### Changed — may break callers

- **Releases now raise the patch for fixes and additions, and the minor for a break.** Before, every addition raised
  the minor and every break of the stable API the major, so cli-core went from 1.0.0 to 3.2.0 in four days. A major
  now ships only when the owner chooses one. A caller that takes cli-core through a range such as `^3.2.0` gets a
  minor that may break: pin an exact version, as every WireCat CLI does
  ([how often, and what may break](../docs/REFERENCE.md#how-often-and-what-may-break)).
