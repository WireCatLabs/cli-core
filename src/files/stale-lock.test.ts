import { type ChildProcess, fork } from "node:child_process"
import { existsSync, mkdtempSync, readdirSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { buildSync } from "esbuild"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

const PROCESSES = 6
const ROUNDS = 60
const GONE = 2 ** 22 + 12345

/** Real processes, let loose at one moment: only they can meet between two steps of a takeover. */
const CONTENDER = `
import { closeSync, openSync, rmSync } from "node:fs"
import { takeLock } from "./src/background/lock.ts"
import { withFileLock } from "./src/sends/file-lock.ts"

const helpers = {
  takeLock: (path) => takeLock(path, { pid: process.pid, startedAt: "2026-12-23T10:00:00.000Z" }) === undefined,
  withFileLock: (path) =>
    withFileLock(path, "the test lock", () => {
      try {
        closeSync(openSync(path + ".inside", "wx"))
      } catch {
        return "two at once"
      }
      const until = Date.now() + 2
      while (Date.now() < until);
      rmSync(path + ".inside")
      return true
    }),
}
process.on("message", ({ helper, path, at }) => {
  while (Date.now() < at);
  let answer
  try {
    answer = helpers[helper](path)
  } catch (error) {
    answer = String(error)
  }
  process.send(answer)
})
process.send("ready")
`

describe("several processes at one stale lock", () => {
  const folder = mkdtempSync(join(tmpdir(), "stale-lock-"))
  let contenders: ChildProcess[] = []
  const said = (child: ChildProcess) => new Promise<unknown>((resolve) => child.once("message", resolve))

  beforeAll(async () => {
    const script = join(folder, "contender.mjs")
    buildSync({
      stdin: { contents: CONTENDER, resolveDir: join(import.meta.dirname, "..", ".."), loader: "ts" },
      bundle: true,
      platform: "node",
      format: "esm",
      banner: {
        js: 'import { createRequire as requireFrom } from "node:module"; const require = requireFrom(import.meta.url)',
      },
      outfile: script,
      logLevel: "silent",
    })
    contenders = Array.from({ length: PROCESSES }, () => fork(script, [], { execArgv: [] }))
    await Promise.all(contenders.map(said))
  })
  afterAll(() => {
    for (const child of contenders) child.kill()
  })

  const race = async (helper: string, path: string) => {
    const at = Date.now() + 8
    return Promise.all(
      contenders.map((child) => {
        const answer = said(child)
        child.send({ helper, path, at })
        return answer
      }),
    )
  }

  it("**one takes a dead serve's lock**, and the others are told who holds it", async () => {
    const wins: number[] = []
    const odd = new Set<unknown>()
    for (let round = 0; round < ROUNDS; round++) {
      const path = join(folder, `${round}.lock`)
      writeFileSync(path, JSON.stringify({ pid: GONE, startedAt: "2026-12-22T10:00:00.000Z" }))
      const answers = await race("takeLock", path)
      wins.push(answers.filter((answer) => answer === true).length)
      for (const answer of answers) if (typeof answer !== "boolean") odd.add(answer)
    }
    expect([...odd]).toEqual([])
    expect(wins).toEqual(Array(ROUNDS).fill(1))
  })

  it("**one at a time enters after a crash left the file lock**, and nothing of it stays", async () => {
    const answers: unknown[] = []
    for (let round = 0; round < ROUNDS; round++) {
      const path = join(folder, `journal-${round}`)
      writeFileSync(`${path}.lock`, "")
      const old = new Date(Date.now() - 60_000)
      utimesSync(`${path}.lock`, old, old)
      answers.push(...(await race("withFileLock", path)))
      expect(existsSync(`${path}.lock`)).toBe(false)
    }
    expect(answers.filter((answer) => answer !== true)).toEqual([])
    expect(readdirSync(folder).filter((name) => name.endsWith(".takeover"))).toEqual([])
  })
})
