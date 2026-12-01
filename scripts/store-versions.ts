/**
 * A pull request's new store migrations take versions above every version of the `main` it lands on. Two branches
 * that both took the next free version would otherwise merge as one version, and a store that ran the first one's
 * release would skip the second one's statements for ever. The merge queue runs it against the `main` it lands on.
 *
 *   node scripts/store-versions.ts [base, default HEAD^1]
 */
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"

export type ManifestRow = { name: string; version: number }

const MANIFEST = "src/store/sqlite/manifest.ts"

export const manifestRows = (source: string): ManifestRow[] =>
  [...source.matchAll(/name: "(\d{14}_[^"]+)",\s*version: (\d+)/g)].map((match) => ({
    name: match[1] as string,
    version: Number(match[2]),
  }))

export const versionProblems = (base: readonly ManifestRow[], head: readonly ManifestRow[]): string[] => {
  const speaks = Math.max(0, ...base.map(({ version }) => version))
  const known = new Set(base.map(({ name }) => name))
  return head
    .filter(({ name, version }) => !known.has(name) && version <= speaks)
    .map(
      ({ name, version }) =>
        `${name}: version ${version} is taken, main already speaks ${speaks}. Renumber this pull request's ` +
        `migration to ${speaks + 1}: its drizzle/ folder name, its MANIFEST row, package.json's wirecat.store, ` +
        "then pnpm db:bundle (docs/dev/COORDINATION.md#store-migrations)",
    )
}

if (import.meta.main) {
  const [base = "HEAD^1"] = process.argv.slice(2)
  const before = manifestRows(execFileSync("git", ["show", `${base}:${MANIFEST}`], { encoding: "utf8" }))
  const problems = versionProblems(before, manifestRows(readFileSync(MANIFEST, "utf8")))
  for (const problem of problems) console.error(`::error file=${MANIFEST}::${problem}`)
  if (problems.length > 0) process.exit(1)
}
