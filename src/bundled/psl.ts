/// <reference path="../types/psl.d.ts" />
/**
 * psl, bundled into `dist/bundled/psl.js` by `scripts/bundle-libraries.ts`; import it from here. It stays beside
 * tldts because the two lists disagree on some hosts, and `siteOf` answers are stored.
 */
import type psl from "psl"

export type Parsed = { domain: string | null; listed: boolean } | { error: { code: string; message: string } }

let loaded: typeof psl | undefined
// psl builds its public suffix table as it loads (about 30 ms); esbuild runs a required module at its first call, so
// a start that never reads a site skips it.
const library = (): typeof psl => {
  loaded ??= (require("psl") as { default: typeof psl }).default
  return loaded
}

export const get = (domain: string): string | null => library().get(domain)

export const parse = (input: string): Parsed => library().parse(input)
