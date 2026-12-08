import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import type { ServerSystem } from "../background/system.js"
import { send } from "./destinations.js"

const systemFor = (seen: NodeJS.ProcessEnv[]): ServerSystem => ({
  platform: "linux",
  entry: [],
  uid: 1000,
  spawn: () => 0,
  pause: async () => {},
  run: async (_argv, env) => {
    seen.push(env)
    return { code: 0, stdout: JSON.stringify({ item: { id: "ref-1" } }), stderr: "" }
  },
})

describe("send", () => {
  it.each([
    ["notion", "WCNOTION"],
    ["attio", "WCATTIO"],
    ["hubspot", "WCHUBSPOT"],
    ["b24", "B24"],
  ])("**runs %s without its own %s_PROFILE**, so the profile in the command wins", async (tool, prefix) => {
    const bin = mkdtempSync(join(tmpdir(), "destinations-"))
    writeFileSync(join(bin, tool), "")
    const seen: NodeJS.ProcessEnv[] = []
    const env = { PATH: bin, [`${prefix}_PROFILE`]: "other", OTHER_PROFILE: "kept" }
    const write =
      tool === "notion"
        ? {
            what: "note",
            text: "x",
            to: "notion" as const,
            profile: "work",
            place: ["--parent", "p"] as ["--parent", string],
            title: "t",
          }
        : {
            what: "comment",
            text: "x",
            to: "crm" as const,
            tool,
            profile: "work",
            kind: "comment" as const,
            subject: "deal:1",
          }

    expect(await send(systemFor(seen), env, write)).toEqual({ status: "done", ref: "ref-1" })
    expect(seen).toEqual([{ PATH: bin, OTHER_PROFILE: "kept" }])
  })
})
