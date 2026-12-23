import { mkdtempSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { holderRuns, holdLock, type Lock, readLock, releaseLock, takeLock } from "./lock.js"

const lockIn = () => join(mkdtempSync(join(tmpdir(), "serve-lock-")), "serve", "default.lock")
const by = (pid: number) => ({ pid, startedAt: "2026-10-04T20:00:00.000Z" })
const GONE = 2 ** 22 + 12345

describe("takeLock", () => {
  it("takes a free lock, owner-only, and leaves no draft behind", () => {
    const path = lockIn()

    expect(takeLock(path, by(process.pid))).toBeUndefined()

    expect(readLock(path)).toMatchObject({ pid: process.pid })
    expect(readdirSync(join(path, ".."))).toEqual(["default.lock"])
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600)
  })

  it("answers the live holder and leaves its lock as it was", () => {
    const path = lockIn()
    takeLock(path, by(process.ppid))

    expect(takeLock(path, by(process.pid))).toMatchObject({ pid: process.ppid })
    expect(readLock(path)).toMatchObject({ pid: process.ppid })
  })

  it("lets only the first of two serves taking over a dead holder's lock win", () => {
    const path = lockIn()
    takeLock(path, by(GONE))

    expect(takeLock(path, by(process.pid))).toBeUndefined()
    expect(takeLock(path, by(process.ppid))).toMatchObject({ pid: process.pid })
  })

  it("takes over a lock nobody can read", () => {
    const path = lockIn()
    takeLock(path, by(GONE))
    writeFileSync(path, "not json")

    expect(takeLock(path, by(process.pid))).toBeUndefined()
    expect(readLock(path)).toMatchObject({ pid: process.pid })
  })

  it("waits while another process clears the dead holder's lock, and takes over after a guard a crash left", () => {
    const path = lockIn()
    takeLock(path, by(GONE))
    writeFileSync(`${path}.takeover`, "")
    const old = new Date(Date.now() - 4_800)
    utimesSync(`${path}.takeover`, old, old)

    expect(takeLock(path, by(process.pid))).toBeUndefined()
    expect(readdirSync(join(path, ".."))).toEqual(["default.lock"])
  })
})

describe.runIf(process.platform === "linux")("a lock whose PID went to another process", () => {
  /** What a crash and a reboot leave: the number is alive again, as somebody else. */
  const reused = (path: string) => {
    takeLock(path, by(process.pid))
    const { process: own } = readLock(path) ?? {}
    writeFileSync(path, JSON.stringify({ ...by(process.ppid), process: own }))
  }

  it("**is not held**, so the next serve takes it", () => {
    const path = lockIn()
    reused(path)

    expect(holderRuns(readLock(path) as Lock)).toBe(false)
    expect(takeLock(path, by(process.pid))).toBeUndefined()
  })

  it("carries who wrote it through each rewrite, and one from an older version is judged by its PID", () => {
    const path = lockIn()
    takeLock(path, by(process.pid))
    const { process: own } = readLock(path) ?? {}
    expect(own).toMatch(/^[0-9a-f-]{36}:\d+$/)
    holdLock(path, { ...by(process.pid), listeningAt: "2026-10-04T20:00:01.000Z" })
    expect(readLock(path)).toMatchObject({ process: own, listeningAt: "2026-10-04T20:00:01.000Z" })
    expect(holderRuns(readLock(path) as Lock)).toBe(true)
    releaseLock(path)

    expect(holderRuns(by(process.ppid))).toBe(true)
  })
})

it("**nothing asks `alive` of a lock's PID**: `holderRuns` also knows a number handed out again", () => {
  const src = join(import.meta.dirname, "..")
  const asks = readdirSync(src, { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
    .flatMap((name) =>
      [...readFileSync(join(src, name), "utf8").matchAll(/(?<!\.)\balive\((\w*[lL]ock|held|before)\.pid\)/g)].map(
        ([call]) => `${name}: ${call}`,
      ),
    )
  expect([...new Set(asks)]).toEqual(["background/lock.ts: alive(lock.pid)"])
})
