import { spawn } from "node:child_process"
import { mkdtempSync, readdirSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { MIGRATIONS, migrate } from "../migrations.js"
import { openCache } from "../open.js"
import { generatedMigrations, MANIFEST } from "./manifest.js"
import { GENERATED } from "./migrations.generated.js"

const DRIZZLE = join(import.meta.dirname, "../../../drizzle")
const fresh = () => join(mkdtempSync(join(tmpdir(), "manifest-")), "messages.db")

/** What would break a build already installed: a rebuilt or renamed base table, a column it cannot fill. */
const rebuilds = (statement: string): boolean =>
  /\bDROP\s+TABLE\b/i.test(statement) ||
  /\bALTER\s+TABLE\b[^;]*\bRENAME\b/i.test(statement) ||
  /`__new_/.test(statement) ||
  (/\bADD\s+(COLUMN\s+)?\S+[^;]*\bNOT\s+NULL\b/i.test(statement) && !/\bDEFAULT\b/i.test(statement))

describe("the generated migrations", () => {
  it("**are bundled exactly as drizzle-kit wrote them** — run pnpm db:bundle when this fails", () => {
    const folders = readdirSync(DRIZZLE, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
    const onDisk = folders.map((name) => ({
      name,
      statements: readFileSync(join(DRIZZLE, name, "migration.sql"), "utf8")
        .split("--> statement-breakpoint")
        .map((statement) => statement.trim())
        .filter(Boolean),
    }))

    expect(GENERATED).toEqual(onDisk)
  })

  it("each have one manifest row, in order, numbered from 1 without a gap", () => {
    expect(MANIFEST.map(({ name }) => name)).toEqual(GENERATED.map(({ name }) => name))
    const versions = [...new Set(MANIFEST.map(({ version }) => version))]
    expect(versions).toEqual(versions.map((_, index) => 1 + index))
    for (const entry of MANIFEST) expect(entry.minCompatible).toBeLessThanOrEqual(entry.version)
    expect(MIGRATIONS.map(({ version }) => version)).toEqual(MIGRATIONS.map((_, index) => 1 + index))
  })

  it("are described by package.json's wirecat.store — edit it when this fails", () => {
    const { wirecat } = JSON.parse(readFileSync(join(import.meta.dirname, "../../../package.json"), "utf8"))
    expect(wirecat.store).toEqual({
      speaks: MIGRATIONS.at(-1)?.version,
      minCompatible: Math.max(...MIGRATIONS.map(({ minCompatible }) => minCompatible)),
    })
  })

  it("**never rebuild a base table** or add a column an older build cannot fill", () => {
    // A version that raises minCompatible to itself locks every older build out, so it may drop.
    for (const { version, minCompatible, statements } of generatedMigrations()) {
      if (minCompatible === version) continue
      for (const statement of statements) expect(rebuilds(statement), statement).toBe(false)
    }
  })

  it("would catch what drizzle-kit writes for a constraint change", () => {
    expect(rebuilds("CREATE TABLE `__new_chats` (`pk` integer PRIMARY KEY)")).toBe(true)
    expect(rebuilds("DROP TABLE `chats`;")).toBe(true)
    expect(rebuilds("ALTER TABLE `__new_chats` RENAME TO `chats`;")).toBe(true)
    expect(rebuilds("ALTER TABLE `chats` ADD `folder` text NOT NULL;")).toBe(true)
    expect(rebuilds("ALTER TABLE `chats` ADD `folder` text DEFAULT '' NOT NULL;")).toBe(false)
    expect(rebuilds("ALTER TABLE `chats` ADD `folder` text;")).toBe(false)
  })

  it("applies the folders of one version as one migration, and refuses them disagreeing", () => {
    const generated = [
      { name: "a", statements: ["SELECT 1"] },
      { name: "b", statements: ["SELECT 2"] },
    ]
    expect(
      generatedMigrations(
        [
          { name: "a", version: 6, minCompatible: 6 },
          { name: "b", version: 6, minCompatible: 6 },
        ],
        generated,
      ),
    ).toEqual([{ version: 6, minCompatible: 6, statements: ["SELECT 1", "SELECT 2"] }])
    expect(() =>
      generatedMigrations(
        [
          { name: "a", version: 6, minCompatible: 6 },
          { name: "b", version: 6, minCompatible: 1 },
        ],
        generated,
      ),
    ).toThrow(/disagree/)
  })

  it("lets a read-only open skip a version only when it creates or drops indexes", () => {
    const generated = [
      { name: "a", statements: ["CREATE INDEX `t_by_x` ON `t` (`x`);", "DROP INDEX IF EXISTS `t_by_y`;"] },
      { name: "b", statements: ["CREATE TABLE `u` (`id` integer);"] },
    ]
    const first = { name: "a", version: 2, minCompatible: 1, readsWithout: true as const }
    expect(generatedMigrations([first], generated)[0]?.readsWithout).toBe(true)
    expect(() =>
      generatedMigrations([first, { name: "b", version: 3, minCompatible: 1, readsWithout: true }], generated),
    ).toThrow(/only create or drop indexes/)
    expect(MIGRATIONS.filter(({ readsWithout }) => readsWithout).map(({ version }) => version)).toEqual([82])
  })

  it("never lowers or silently defaults an activated compatibility gate", () => {
    const generated = [
      { name: "a", statements: ["SELECT 1"] },
      { name: "b", statements: ["SELECT 2"] },
    ]
    const first = { name: "a", version: 25, minCompatible: 25 }
    for (const minCompatible of [undefined, 0, 1, 24, NaN, 27])
      expect(() =>
        generatedMigrations([first, { name: "b", version: 26, minCompatible } as (typeof MANIFEST)[number]], generated),
      ).toThrow(/minCompatible/)
    expect(
      generatedMigrations([first, { name: "b", version: 26, minCompatible: 25 }], generated).at(-1)?.minCompatible,
    ).toBe(25)
  })

  it("refuses a manifest row with no bundled migration, and numbers the rest", () => {
    const generated = [{ name: "b", statements: ["SELECT 1"] }]
    expect(generatedMigrations([{ name: "b", version: 6, minCompatible: 6 }], generated)).toEqual([
      { version: 6, minCompatible: 6, statements: ["SELECT 1"] },
    ])
    expect(() => generatedMigrations([{ name: "missing", version: 6, minCompatible: 1 }], generated)).toThrow(
      /pnpm db:bundle/,
    )
  })
})

const LAST_UNCHECKED_RAISE = 79
const DAY = 86_400_000
const CHANGELOG = readFileSync(join(import.meta.dirname, "../../../CHANGELOG.md"), "utf8")

/** The date of the oldest release whose changelog section names `store version <n>`. */
const shippedOn = (version: number, changelog: string): number | undefined => {
  const named = new RegExp(`store version ${version}\\b`)
  return changelog
    .split(/^(?=## )/m)
    .flatMap((section) => {
      const date = /^## \S+ — (\d{2})\.(\d{2})\.(\d{4})/.exec(section)
      return date && named.test(section) ? [Date.UTC(Number(date[3]), Number(date[2]) - 1, Number(date[1]))] : []
    })
    .reduce<number | undefined>((oldest, at) => (oldest === undefined || at < oldest ? at : oldest), undefined)
}

const folderDate = (name: string): number =>
  Date.UTC(Number(name.slice(0, 4)), Number(name.slice(4, 6)) - 1, Number(name.slice(6, 8)))

/**
 * A version after 79 that raises `minCompatible` contracts an expand version shipped 30 days before its own folder,
 * or names an emergency. What is wrong with each, and the emergencies to print.
 */
const twoStepCheck = (manifest: (typeof MANIFEST)[number][], changelog: string) => {
  const problems: string[] = []
  const emergencies: string[] = []
  let floor = 0
  for (const [index, entry] of manifest.entries()) {
    if (manifest[index - 1]?.version === entry.version) continue
    const rows = manifest.filter(({ version }) => version === entry.version)
    const raises = entry.minCompatible > floor
    floor = entry.minCompatible
    if (!raises || entry.version <= LAST_UNCHECKED_RAISE) continue
    const emergency = rows.find((row) => row.emergency)?.emergency
    const contracts = rows.find((row) => row.contracts !== undefined)?.contracts
    if (emergency) {
      emergencies.push(`version ${entry.version} raises minCompatible with no expand step: ${emergency}`)
      continue
    }
    if (contracts === undefined) {
      problems.push(`version ${entry.version} raises minCompatible, so it names the expand version it contracts`)
      continue
    }
    const expand = manifest.filter(({ version }) => version === contracts)
    const before = manifest.filter(({ version }) => version < contracts).at(-1)
    if (contracts >= entry.version || expand.length === 0) {
      problems.push(`version ${entry.version} contracts ${contracts}, which is not an earlier version`)
      continue
    }
    if (before && (expand[0]?.minCompatible ?? 0) > before.minCompatible) {
      problems.push(`version ${entry.version} contracts ${contracts}, which raised minCompatible itself`)
      continue
    }
    const shipped = shippedOn(contracts, changelog)
    if (shipped === undefined) {
      problems.push(`version ${entry.version} contracts ${contracts}, and no release in CHANGELOG.md names it`)
      continue
    }
    const days = Math.floor((folderDate(entry.name) - shipped) / DAY)
    if (days < 30)
      problems.push(`version ${entry.version} contracts ${contracts}, released ${days} days before it, not 30`)
  }
  return { problems, emergencies }
}

describe("a migration that raises minCompatible", () => {
  it("**contracts an expand version released 30 days before it**, or prints its emergency", () => {
    const { problems, emergencies } = twoStepCheck(MANIFEST, CHANGELOG)
    for (const line of emergencies) process.stderr.write(`${line}\n`)
    expect(problems).toEqual([])
  })

  const changelog = `## 2.0.0 — 03.12.2026

- **Old ids go (store version 82, \`minCompatible\` 82).**

## 1.0.0 — 01.11.2026

- **New ids beside the old ones (store version 80).**
`
  const base = { version: 79, minCompatible: 79 }
  const at = (date: string, version: number, minCompatible: number, more = {}) => ({
    name: `${date}000000_version-${version}`,
    version,
    minCompatible,
    ...more,
  })
  const check = (...entries: (typeof MANIFEST)[number][]) =>
    twoStepCheck([{ name: "20261128000000_version-79", ...base }, ...entries], changelog)

  it("passes a contract of a version released 30 days before it, and leaves old raises alone", () => {
    expect(check(at("20261101", 80, 79), at("20261201", 81, 81, { contracts: 80 }))).toEqual({
      problems: [],
      emergencies: [],
    })
    expect(twoStepCheck([{ name: "20261128000000_version-79", ...base }], "").problems).toEqual([])
  })

  it("refuses a raise that names no expand version, one released too late and one never released", () => {
    expect(check(at("20261101", 80, 80)).problems).toEqual([
      "version 80 raises minCompatible, so it names the expand version it contracts",
    ])
    expect(check(at("20261101", 80, 79), at("20261130", 81, 81, { contracts: 80 })).problems).toEqual([
      "version 81 contracts 80, released 29 days before it, not 30",
    ])
    expect(
      check(at("20261101", 80, 79), at("20261101", 81, 79), at("20261215", 82, 82, { contracts: 81 })).problems,
    ).toEqual(["version 82 contracts 81, and no release in CHANGELOG.md names it"])
  })

  it("refuses a contract of a version that is later or raised minCompatible itself", () => {
    expect(check(at("20261101", 80, 79), at("20261201", 81, 81, { contracts: 81 })).problems).toEqual([
      "version 81 contracts 81, which is not an earlier version",
    ])
    expect(
      check(at("20261101", 80, 80, { emergency: "x" }), at("20261215", 81, 81, { contracts: 80 })).problems,
    ).toEqual(["version 81 contracts 80, which raised minCompatible itself"])
  })

  it("lets an emergency through and gives its reason", () => {
    expect(check(at("20261101", 80, 80, { emergency: "a store that corrupts mail" }))).toEqual({
      problems: [],
      emergencies: ["version 80 raises minCompatible with no expand step: a store that corrupts mail"],
    })
  })
})

const OPENER = `
import { registerHooks } from "node:module"
registerHooks({
  resolve(specifier, context, next) {
    try { return next(specifier, context) } catch (error) {
      if (specifier.startsWith(".") && specifier.endsWith(".js")) return next(specifier.slice(0, -3) + ".ts", context)
      throw error
    }
  },
})
const [path, migrations] = process.argv.slice(1)
const { openCache } = await import(${JSON.stringify(join(import.meta.dirname, "../open.ts"))})
const { MIGRATIONS, migrate } = await import(${JSON.stringify(join(import.meta.dirname, "../migrations.ts"))})
const database = await openCache(path)
migrate(database, { migrations: [...MIGRATIONS, ...JSON.parse(migrations)] })
database.close()
`

const opener = (path: string, migrations: unknown) =>
  new Promise<number | null>((resolve) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", OPENER, path, JSON.stringify(migrations)], {
      stdio: ["ignore", "ignore", "inherit"],
    })
    child.on("exit", resolve)
  })

describe("two processes opening one file", () => {
  it("**apply a migration once**: the second waits for the first, then finds it done", async () => {
    const path = fresh()
    const database = await openCache(path)
    migrate(database)
    database.close()
    const next = {
      version: (MIGRATIONS.at(-1)?.version ?? 0) + 1,
      minCompatible: 1,
      statements: [
        "CREATE TABLE applied (n INTEGER)",
        // Long enough that the two openers overlap: the second must wait on the first's write lock.
        "INSERT INTO applied (n) WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c LIMIT 300000) SELECT n FROM c",
      ],
    }

    expect(await Promise.all([opener(path, [next]), opener(path, [next])])).toEqual([0, 0])

    const after = await openCache(path)
    expect(after.prepare("SELECT count(*) AS n FROM schema_migrations WHERE version = ?").get(next.version)).toEqual({
      n: 1,
    })
    expect(after.prepare("SELECT count(*) AS n FROM applied").get()).toEqual({ n: 300000 })
    after.close()
  }, 20_000)
})
