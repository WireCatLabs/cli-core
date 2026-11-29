import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { FetchLike } from "@wirecat/cli-base/http"

export const MEMO_MESSAGE = "memo is now wcat: pnpm add -g @wirecat/wirecat @wirecat/files-cli"

const CORE = "@wirecat/cli-core"

const writePackage = (dir: string, name: string, version: string) => {
  mkdirSync(join(dir, "dist"), { recursive: true })
  const dependencies = name === CORE ? {} : { [CORE]: "3.2.0" }
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version, bin: { x: "dist/x.js" }, dependencies }))
  writeFileSync(join(dir, "dist", "x.js"), "")
}

/**
 * A pnpm global install as measured on 2026-11-29: `<global>/node_modules/@wirecat/<cli>` links into
 * `<global>/.pnpm/<x>/node_modules/@wirecat/<cli>`. Answers the running CLI's script.
 */
export const pnpmGlobal = (own: string, others: Record<string, string>): string => {
  const global = join(mkdtempSync(join(tmpdir(), "core-deprecation-")), "global", "5")
  const real = join(global, ".pnpm", "x", "node_modules", own)
  writePackage(real, own, "1.0.0")
  mkdirSync(dirname(join(global, "node_modules", own)), { recursive: true })
  symlinkSync(real, join(global, "node_modules", own))
  for (const [name, version] of Object.entries(others)) writePackage(join(global, "node_modules", name), name, version)
  return join(real, "dist", "x.js")
}

/** npm's flat `<prefix>/lib/node_modules/@wirecat/<cli>`, with the CLIs' library hoisted beside them, `bin` and all. */
export const npmGlobal = (own: string, others: Record<string, string>): string => {
  const modules = join(mkdtempSync(join(tmpdir(), "core-deprecation-")), "lib", "node_modules")
  writePackage(join(modules, own), own, "1.0.0")
  for (const [name, version] of Object.entries(others)) writePackage(join(modules, name), name, version)
  writePackage(join(modules, CORE), CORE, "3.2.0")
  return join(modules, own, "dist", "x.js")
}

/** npm's `/<package>/latest` with `deprecated` set for the packages named; every request is kept. */
export const fakeRegistry = (deprecated: Record<string, string>, { down = false } = {}) => {
  const asked: string[] = []
  const fetch: FetchLike = async (url) => {
    const name = decodeURIComponent(new URL(String(url)).pathname.slice(1).replace(/\/latest$/, ""))
    asked.push(name)
    if (down) throw new Error("getaddrinfo ENOTFOUND registry.npmjs.org")
    const message = deprecated[name]
    return new Response(JSON.stringify({ name, version: "2.0.0", ...(message ? { deprecated: message } : {}) }))
  }
  return { fetch, asked }
}
