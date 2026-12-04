import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { CliError } from "@wirecat/cli-base"
import { describe, expect, it } from "vitest"
import { runProgram, stableNodeLink, stablePackagePath, stablePaths, stableSearchPath, thisMachine } from "./system.js"

describe("runProgram", () => {
  it("answers the exit code and both streams", async () => {
    const ran = await runProgram(
      [process.execPath, "-e", "process.stdout.write('out'); process.stderr.write('err'); process.exit(3)"],
      process.env,
    )
    expect(ran).toEqual({ code: 3, stdout: "out", stderr: "err" })
  })

  it("refuses a program this machine does not have", async () => {
    await expect(runProgram(["no-such-program-here"], process.env)).rejects.toBeInstanceOf(CliError)
  })
})

/** A home with `~/.local/share/wirecat/node` linked to `target`, as cli-private's stable-node.mjs leaves it. */
const homeLinkedTo = (target: string) => {
  const home = mkdtempSync(join(tmpdir(), "home-"))
  mkdirSync(join(home, ".local", "share", "wirecat"), { recursive: true })
  symlinkSync(target, stableNodeLink(home))
  return home
}

/** `<root>/v<n>/bin/node`, the shape of a folder nvm installs. */
const nodeFolder = (root: string, version: string) => {
  mkdirSync(join(root, version, "bin"), { recursive: true })
  writeFileSync(join(root, version, "bin", "node"), "")
  return join(root, version)
}

describe("stablePaths", () => {
  it("moves the running Node's folder to the stable link, and leaves every other path", () => {
    const root = mkdtempSync(join(tmpdir(), "nvm-"))
    const node = nodeFolder(root, "v24.19.0")
    const home = homeLinkedTo(node)
    const stable = stablePaths(home, join(node, "bin", "node"))

    expect(stable(join(node, "bin", "node"))).toBe(join(stableNodeLink(home), "bin", "node"))
    expect(stable(join(node, "lib", "node_modules", "@wirecat", "wirecat", "dist", "bin", "wcat.js"))).toBe(
      join(stableNodeLink(home), "lib", "node_modules", "@wirecat", "wirecat", "dist", "bin", "wcat.js"),
    )
    expect(stable(`${node}-other/bin/node`)).toBe(`${node}-other/bin/node`)
    expect(stable("/usr/bin")).toBe("/usr/bin")
    expect(
      stableSearchPath(
        [join(node, "bin"), "/usr/bin", join(stableNodeLink(home), "bin")].join(":"),
        home,
        join(node, "bin", "node"),
      ),
    ).toBe([join(stableNodeLink(home), "bin"), "/usr/bin"].join(":"))
  })

  it("keeps the versioned path when the link leads to another Node, whose ABI a native module was not built for", () => {
    const root = mkdtempSync(join(tmpdir(), "nvm-"))
    const running = nodeFolder(root, "v22.0.0")
    const home = homeLinkedTo(nodeFolder(root, "v24.19.0"))

    expect(stablePaths(home, join(running, "bin", "node"))(join(running, "bin", "node"))).toBe(
      join(running, "bin", "node"),
    )
  })

  it("keeps the versioned path with no link, or a link to nothing", () => {
    const root = mkdtempSync(join(tmpdir(), "nvm-"))
    const node = nodeFolder(root, "v24.19.0")
    const execPath = join(node, "bin", "node")

    expect(stablePaths(mkdtempSync(join(tmpdir(), "home-")), execPath)(execPath)).toBe(execPath)
    expect(stablePaths(homeLinkedTo(join(root, "removed")), execPath)(execPath)).toBe(execPath)
    expect(stablePaths(undefined, execPath)(execPath)).toBe(execPath)
  })
})

describe("thisMachine", () => {
  it("names this node and this process's user", async () => {
    const system = thisMachine(mkdtempSync(join(tmpdir(), "home-")))
    expect(system.platform).toBe(process.platform)
    expect(system.entry[0]).toBe(process.execPath)
    expect(system.uid).toBe(process.getuid?.() ?? 0)
    await expect(system.pause()).resolves.toBeUndefined()
  })

  it("keeps the script's linked path, which a package manager's upgrade repoints, not the versioned folder", () => {
    const root = mkdtempSync(join(tmpdir(), "entry-"))
    mkdirSync(join(root, "pkg-1.0.0"))
    writeFileSync(join(root, "pkg-1.0.0", "cli.js"), "")
    symlinkSync(join(root, "pkg-1.0.0"), join(root, "current"))
    const before = process.argv[1]
    process.argv[1] = join(root, "current", "cli.js")
    try {
      expect(thisMachine(mkdtempSync(join(tmpdir(), "home-"))).entry[1]).toBe(join(root, "current", "cli.js"))
    } finally {
      process.argv[1] = before as string
    }
  })

  it("names pnpm's package link, not the versioned store folder pnpm 11's shim runs", () => {
    const global = mkdtempSync(join(tmpdir(), "pnpm-global-"))
    const stored = join(global, ".pnpm", "@wirecat+tg-cli@0.144.4_abc", "node_modules", "@wirecat", "tg-cli")
    mkdirSync(join(stored, "dist", "bin"), { recursive: true })
    writeFileSync(join(stored, "dist", "bin", "tg.js"), "")
    mkdirSync(join(global, "node_modules", "@wirecat"), { recursive: true })
    symlinkSync(stored, join(global, "node_modules", "@wirecat", "tg-cli"))
    const before = process.argv[1]
    process.argv[1] = join(stored, "dist", "bin", "tg.js")
    try {
      expect(thisMachine(mkdtempSync(join(tmpdir(), "home-"))).entry[1]).toBe(
        join(global, "node_modules", "@wirecat", "tg-cli", "dist", "bin", "tg.js"),
      )
    } finally {
      process.argv[1] = before as string
    }
  })

  it("moves a store path to the package link only when the link leads to the same file", () => {
    const store = mkdtempSync(join(tmpdir(), "pnpm-store-"))
    const linked = join(store, "node_modules", "@wirecat", "tg-cli", "dist", "bin", "tg.js")
    const stored = join(store, "node_modules", ".pnpm", "@wirecat+tg-cli@2.0.0", "node_modules", "@wirecat", "tg-cli")
    const old = join(store, "node_modules", ".pnpm", "@wirecat+tg-cli@1.0.0", "node_modules", "@wirecat", "tg-cli")
    for (const folder of [stored, old]) {
      mkdirSync(join(folder, "dist", "bin"), { recursive: true })
      writeFileSync(join(folder, "dist", "bin", "tg.js"), "")
    }
    mkdirSync(join(store, "node_modules", "@wirecat"), { recursive: true })
    symlinkSync(stored, join(store, "node_modules", "@wirecat", "tg-cli"))

    expect(stablePackagePath(join(stored, "dist", "bin", "tg.js"))).toBe(linked)
    expect(stablePackagePath(join(old, "dist", "bin", "tg.js"))).toBe(join(old, "dist", "bin", "tg.js"))
    expect(stablePackagePath(join(store, "lib", ".pnpm", "x", "tg.js"))).toBe(join(store, "lib", ".pnpm", "x", "tg.js"))
    expect(stablePackagePath("/usr/lib/node_modules/@wirecat/tg-cli/dist/bin/tg.js")).toBe(
      "/usr/lib/node_modules/@wirecat/tg-cli/dist/bin/tg.js",
    )
  })

  it("starts this node through the stable link when the owner keeps one to it", () => {
    const home = homeLinkedTo(dirname(dirname(realpathSync(process.execPath))))

    expect(thisMachine(home).entry[0]).toBe(join(stableNodeLink(home), "bin", "node"))
  })
})
