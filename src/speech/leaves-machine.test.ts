import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { annotate, metaOf } from "@wirecat/cli-base/commands"
import { Command } from "commander"
import { describe, expect, it } from "vitest"
import { holdLock, lockPath } from "../background/lock.js"
import { RELAY_PROTOCOL } from "../background/relay.js"
import {
  changesSource,
  FETCH,
  fetchesOnly,
  fetchesOnlyAt,
  isOtherServiceCall,
  laneAt,
  processesElsewhereWhen,
  REMOTE_WRITE,
  readsOverMcp,
  staysLocalAt,
} from "../cli/effects.js"
import { relayTarget } from "../cli/relay-route.js"
import { speechLeavesMachine } from "./leaves-machine.js"
import { writeSharedSpeech } from "./shared-setting.js"

const app = { command: "ast", appName: "asterisk-cli", envPrefix: "AST", description: "a PBX", version: "1.0.0" }

const sandbox = (shared?: "local" | "openai") => {
  const root = mkdtempSync(join(tmpdir(), "leaves-machine-"))
  const env = { WIRECAT_CONFIG_DIR: join(root, "wirecat"), AST_STATE_DIR: join(root, "state") }
  if (shared) writeSharedSpeech(env, { engine: shared })
  return { root, env }
}

const program = (when = speechLeavesMachine()) => {
  const root = new Command("ast")
  const meetings = new Command("meetings")
  const transcribe = processesElsewhereWhen(annotate(new Command("transcribe"), { effects: FETCH }), when)
  meetings.addCommand(transcribe)
  root.addCommand(meetings)
  return { root, transcribe }
}

describe("speechLeavesMachine", () => {
  it("**follows the engine transcriptionEngine picks**: the profile's, else the shared setting, else local", () => {
    const leaves = speechLeavesMachine()
    expect(leaves({ env: sandbox().env, configured: {} })).toBe(false)
    expect(leaves({ env: sandbox("openai").env, configured: {} })).toBe(true)
    expect(leaves({ env: sandbox("openai").env, configured: { transcribe_engine: "local" } })).toBe(false)
    expect(leaves({ env: sandbox("local").env, configured: { transcribe_engine: "openai" } })).toBe(true)
  })

  it("**reads only the shared setting for a CLI without settings of its own**", () => {
    const leaves = speechLeavesMachine({ profileSettings: false })
    expect(leaves({ env: sandbox("openai").env, configured: { transcribe_engine: "local" } })).toBe(true)
    expect(leaves({ env: sandbox().env, configured: { transcribe_engine: "openai" } })).toBe(false)
  })

  it("**counts a setting it cannot read as leaving**: an unknown engine, a broken shared file", () => {
    const leaves = speechLeavesMachine()
    expect(leaves({ env: sandbox().env, configured: { transcribe_engine: "whisper" } })).toBe(true)
    const { env } = sandbox("local")
    writeFileSync(join(env.WIRECAT_CONFIG_DIR, "config.json"), JSON.stringify({ speech: { engine: "cloud" } }))
    expect(leaves({ env, configured: {} })).toBe(true)
  })
})

describe("processesElsewhereWhen", () => {
  it("**a local engine keeps the command a fetch**: fetch lane, fetchesOnly, relayable", () => {
    const { root, transcribe } = program()
    const { env } = sandbox()
    const context = { env, configured: {} }
    expect(laneAt(root, () => context)(["meetings", "transcribe"], {}, false)).toBe("fetch")
    expect(fetchesOnlyAt(root, () => context)(["meetings", "transcribe"])).toBe(true)
    expect(isOtherServiceCall(transcribe, context)).toBe(false)
    holdLock(lockPath(app, "office", env), {
      pid: process.pid,
      startedAt: new Date().toISOString(),
      relay: { path: join(env.AST_STATE_DIR, "relay.sock"), protocol: RELAY_PROTOCOL },
    })
    expect(relayTarget(app, transcribe, {}, () => ({ profile: "office", configured: {} }), env)?.profile).toBe("office")
  })

  it("**a cloud engine makes it processed elsewhere**: service lane, never relayed", () => {
    const { root, transcribe } = program()
    const { env } = sandbox("openai")
    const context = { env, configured: {} }
    expect(laneAt(root, () => context)(["meetings", "transcribe"], {}, false)).toBe("service")
    expect(fetchesOnlyAt(root, () => context)(["meetings", "transcribe"])).toBe(false)
    expect(isOtherServiceCall(transcribe, context)).toBe(true)
    holdLock(lockPath(app, "office", env), {
      pid: process.pid,
      startedAt: new Date().toISOString(),
      relay: { path: join(env.AST_STATE_DIR, "relay.sock"), protocol: RELAY_PROTOCOL },
    })
    expect(relayTarget(app, transcribe, {}, () => ({ profile: "office", configured: {} }), env)).toBeUndefined()
  })

  it("**is a read either way**, so readonly and the MCP read tool let it run; without settings it counts as leaving", () => {
    const { root, transcribe } = program()
    expect(changesSource(transcribe)).toBe(false)
    expect(staysLocalAt(root)(["meetings", "transcribe"])).toBe(true)
    expect(readsOverMcp(transcribe)).toBe(true)
    expect(laneAt(root)(["meetings", "transcribe"], {}, false)).toBe("service")
    expect(isOtherServiceCall(transcribe)).toBe(true)
    expect(fetchesOnly(transcribe)).toBe(false)
  })

  it("**leaves `reaches` out of the description and refuses a remote write**", () => {
    const { transcribe } = program()
    expect(metaOf(transcribe).reaches).toBeUndefined()
    expect(() =>
      processesElsewhereWhen(annotate(new Command("deliver"), { effects: REMOTE_WRITE }), () => true),
    ).toThrow(/only read its source/)
    expect(() => processesElsewhereWhen(new Command("unannotated"), () => true)).toThrow(/annotated first/)
  })
})
