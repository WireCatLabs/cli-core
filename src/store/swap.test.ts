import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { openCache, openFile } from "./open.js"
import { swapStore } from "./swap.js"

const holding = async (path: string, word: string) => {
  const database = await openCache(path)
  database.exec(`CREATE TABLE words (word TEXT); INSERT INTO words VALUES ('${word}')`)
  database.close()
  return path
}

const wordIn = async (path: string) => {
  statSync(path)
  const database = await openFile(path)
  try {
    return String(database.prepare("SELECT word FROM words").get()?.word)
  } finally {
    database.close()
  }
}

const fresh = async () => {
  const folder = mkdtempSync(join(tmpdir(), "swap-"))
  return {
    folder,
    path: await holding(join(folder, "m.db"), "old"),
    incoming: await holding(join(folder, "m.db.incoming"), "new"),
    kept: join(folder, "m.db.kept"),
  }
}

describe("putting one store in place of another", () => {
  it.each([
    ["kept", "old"],
    ["swapped", "new"],
  ])("**stopped once the store is %s, the path holds a whole store**", async (at, word) => {
    const { path, incoming, kept } = await fresh()

    expect(() =>
      swapStore(incoming, path, kept, (step) => {
        if (step === at) throw new Error("power cut")
      }),
    ).toThrow("power cut")

    expect(await wordIn(path)).toBe(word)
    expect(await wordIn(kept)).toBe("old")
  })

  it("keeps the old store, and leaves nothing of the new one beside it", async () => {
    const { folder, path, incoming, kept } = await fresh()

    swapStore(incoming, path, kept)

    expect(await wordIn(path)).toBe("new")
    expect(await wordIn(kept)).toBe("old")
    expect(readdirSync(folder).sort()).toEqual(["m.db", "m.db.kept"])
  })

  // The connections that leave frames in the log here keep it open, and Windows removes no open file.
  it.skipIf(process.platform === "win32")(
    "**a log with frames left beside a damaged store goes with it**, never into the new one",
    async () => {
      const { path, incoming, kept } = await fresh()
      const reader = await openCache(path)
      const writer = await openCache(path)
      reader.exec("BEGIN; SELECT * FROM words")
      writer.exec("UPDATE words SET word = 'only in the log'")
      expect(statSync(`${path}-wal`).size).toBeGreaterThan(0)

      swapStore(incoming, path, kept)

      expect(statSync(`${kept}-wal`).size).toBeGreaterThan(0)
      expect(await wordIn(path)).toBe("new")
      expect(await wordIn(kept)).toBe("only in the log")
      reader.close()
      writer.close()
    },
  )

  it("refuses a new store whose rows are still in its log", async () => {
    const { path, incoming, kept } = await fresh()
    const reader = await openCache(incoming)
    const writer = await openCache(incoming)
    reader.exec("BEGIN; SELECT * FROM words")
    writer.exec("UPDATE words SET word = 'only in the log'")

    expect(() => swapStore(incoming, path, kept)).toThrow("write-ahead log")
    expect(await wordIn(path)).toBe("old")
    reader.close()
    writer.close()
  })

  it("lets the old store go when it is not kept", async () => {
    const { folder, path, incoming } = await fresh()

    swapStore(incoming, path, null)

    expect(await wordIn(path)).toBe("new")
    expect(readdirSync(folder)).toEqual(["m.db"])
  })
})

it("**only `swapStore` puts a file at a store's path**", () => {
  const src = fileURLToPath(new URL("..", import.meta.url))
  const renaming = ["store", "cli/messenger"].flatMap((folder) =>
    readdirSync(join(src, folder))
      .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
      .filter((name) => /\brenameSync\(/.test(readFileSync(join(src, folder, name), "utf8")))
      .map((name) => `${folder}/${name}`),
  )
  // The shared config is its own file, and a restore with no store at the path has nothing to replace.
  expect(renaming.sort()).toEqual([
    "cli/messenger/store-maintenance-command.ts",
    "store/shared-config.ts",
    "store/swap.ts",
  ])
})
