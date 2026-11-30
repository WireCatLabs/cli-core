/**
 * A YAML front matter block at the very start of a file: `---`, its lines, then `---` or `...`. One with no closing
 * line is no front matter: a note may open with a rule.
 */
const FRONT_MATTER = /^﻿?---[ \t]*\r?\n(?:[^\n]*\n)*?(?:---|\.\.\.)[ \t]*(?=\r?\n|$)/

/**
 * The text a note or document says, for an excerpt or a preview: without its front matter, which is the file's
 * metadata (a date, an author) and was shown as `---`. Offsets into the stored body do not hold for what it returns.
 */
export const withoutFrontMatter = (text: string): string => text.replace(FRONT_MATTER, "").replace(/^\s*\n/u, "")
