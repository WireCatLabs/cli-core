// The version bin/release publishes: the one in package.json when npm has not taken it and it is
// above npm's latest, else the next free patch.
// With the repository's root, the version is then raised to the level its changelog section needs, the changes/
// fragments included (cli-base's levelledVersion): a break makes it a minor, and only the owner picks a major (WC-REL-7).
// --minor (bin/release --minor) makes it at least the next minor above npm's latest.
//
//   node scripts/next-version.mjs <package.json version> <npm latest> <npm versions --json> [<root>] [--minor]
//
// npm's answers are arguments, not calls, so CI and a shell test can hand it any registry state.
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const parse = (version) => /^(\d+)\.(\d+)\.(\d+)$/.exec(version)?.slice(1).map(Number)
const compare = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
const step = ([major, minor, patch]) => [major, minor, patch + 1]

const freeVersion = (wanted, latest, taken) => {
  const want = parse(wanted)
  const top = parse(latest)
  if (!top) {
    if (taken.has(wanted))
      throw new Error(`${wanted} is on npm, and npm's latest "${latest}" is not a plain x.y.z version`)
    return wanted
  }
  if (!taken.has(wanted) && compare(want, top) > 0) return wanted
  let next = step(top)
  while (taken.has(next.join("."))) next = step(next)
  return next.join(".")
}

// The section the release will publish: the fragments collected into the version's own unpublished section, or into a
// new one above the last release.
const wouldBe = (changelog, wanted, version, taken, fragments, collectFragments) => {
  const own = !taken.has(wanted) && changelog.includes(`\n## ${wanted} — `) ? wanted : undefined
  const target = own ?? version
  const text = own ? changelog : changelog.replace(/\n## /, `\n## ${version} — 01.01.1970\n\n## `)
  return fragments.length > 0 ? collectFragments(text, target, fragments) : text
}

// The level rules come from the installed cli-base. A worktree whose node_modules predates the pin used cli-base
// 1.0.0, where "Added" was a minor, and published cli-core 3.7.0 and 3.8.0 with only additions and fixes.
export const staleCliBase = (repo) => {
  const read = (file) => JSON.parse(readFileSync(join(repo, file), "utf8"))
  const pinned = read("package.json").devDependencies?.["@wirecat/cli-base"]
  let installed
  try {
    installed = read("node_modules/@wirecat/cli-base/package.json").version
  } catch {
    return "@wirecat/cli-base is not installed: run pnpm install first"
  }
  if (!pinned || installed === pinned) return undefined
  return `node_modules has @wirecat/cli-base ${installed}, package.json pins ${pinned}: run pnpm install first`
}

const later = (a, b) => (compare(a, b) >= 0 ? a : b)

export const nextVersion = async (wanted, latest, versionsJson, root, { minor = false } = {}) => {
  // A pre-release is picked by hand; bin/release still refuses it if npm has it.
  if (!parse(wanted)) return wanted
  let published = []
  try {
    published = [JSON.parse(versionsJson || "[]")].flat()
  } catch {}
  const taken = new Set(published)
  const version = freeVersion(wanted, latest, taken)
  if (!root) return version
  const stale = staleCliBase(join(dirname(fileURLToPath(import.meta.url)), ".."))
  if (stale) throw new Error(stale)
  const { levelledVersion } = await import("@wirecat/cli-base/release")
  const { collectFragments, readFragments } = await import("./changelog-fragments.ts")
  const changelog = readFileSync(join(root, "CHANGELOG.md"), "utf8")
  const text = wouldBe(changelog, wanted, version, taken, readFragments(root), collectFragments)
  let levelled = parse(levelledVersion(text, version))
  const base = parse(latest) ?? parse(version)
  if (minor) levelled = later(levelled, [base[0], base[1] + 1, 0])
  while (taken.has(levelled.join("."))) levelled = step(levelled)
  return levelled.join(".")
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const [wanted = "", latest = "", versionsJson = "", root] = args.filter((arg) => arg !== "--minor")
  try {
    console.log(await nextVersion(wanted, latest, versionsJson, root, { minor: args.includes("--minor") }))
  } catch (error) {
    console.error(error.message)
    process.exit(1)
  }
}
