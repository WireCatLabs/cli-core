import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { build } from "esbuild"
import { expect, it } from "vitest"

const ROUNDS = 150

/** Counts, before each write of its own section, the times another's write had put an older one back. */
const CHILD = `
import { existsSync } from "node:fs"
import { readSharedSection, writeSharedSection } from "./shared-config.ts"
const [path, section, go] = process.argv.slice(2)
console.log("ready")
while (!existsSync(go));
let lost = 0
for (let round = 1; round <= ${ROUNDS}; round++) {
  if (round > 1 && readSharedSection(path, section) !== round - 1) lost++
  writeSharedSection(path, section, round)
}
console.log("lost " + lost)
`

it("**two processes writing different sections lose neither's change**", async () => {
  const folder = mkdtempSync(join(tmpdir(), "shared-config-"))
  const program = join(mkdtempSync(join(tmpdir(), "shared-config-child-")), "child.mjs")
  await build({
    stdin: { contents: CHILD, resolveDir: fileURLToPath(new URL(".", import.meta.url)), loader: "ts" },
    outfile: program,
    bundle: true,
    platform: "node",
    format: "esm",
    banner: {
      js: 'import { createRequire as requireFrom } from "node:module"; const require = requireFrom(import.meta.url)',
    },
  })
  const path = join(folder, "config.json")
  const go = join(folder, "go")
  const writers = ["a", "b"].map((section) => {
    const child = spawn(process.execPath, [program, path, section, go], { stdio: ["ignore", "pipe", "inherit"] })
    const lines: string[] = []
    child.stdout.on("data", (data) => lines.push(...String(data).trim().split("\n")))
    return { lines, exit: once(child, "exit") }
  })
  await expect.poll(() => writers.every(({ lines }) => lines.includes("ready")), { timeout: 30_000 }).toBe(true)
  writeFileSync(go, "")
  await Promise.all(writers.map(({ exit }) => exit))

  expect(writers.map(({ lines }) => lines.at(-1))).toEqual(["lost 0", "lost 0"])
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ a: ROUNDS, b: ROUNDS })
  expect(readdirSync(folder).sort()).toEqual(["config.json", "go"])
}, 60_000)
