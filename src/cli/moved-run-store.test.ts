import { existsSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { captureStreams } from "@wirecat/cli-base"
import { describe, expect, it } from "vitest"
import { fakeAdapter } from "../kit/fake.js"
import { contractSeed } from "../kit/seed.js"
import { movedRunStore, movedStoreState } from "../store/path.js"
import { messagesCommand } from "./messenger/messages-command.js"
import { run } from "./program.js"
import { settingsFor } from "./settings.js"

const app = { command: "chat", appName: "chat-cli", envPrefix: "CHAT", description: "synthetic", version: "1.0.0" }
const seed = contractSeed()

// The owner's home is a temp folder named as the account's: the real one is never the test's to write.
const folders = () => {
  const owner = mkdtempSync(join(tmpdir(), "moved-run-owner-"))
  const tool = mkdtempSync(join(tmpdir(), "moved-run-tool-"))
  return { owner, tool, ownersStore: join(owner, ".local", "share", "WireCat") }
}

const list = async (env: NodeJS.ProcessEnv, ownerHome: string) => {
  const streams = captureStreams()
  const code = await run(
    ["bench", "--json", "messages", "list", seed.chats[0]?.id as string, "--limit", "50"],
    {
      app,
      commands: () => [
        messagesCommand({
          app,
          provider: "telegram",
          resolveSettings: settingsFor(app).resolveSettings,
          chatArgument: "a chat",
          connect: async () => fakeAdapter(seed),
        }),
      ],
    },
    { streams, tty: false, env, ownerHome },
  )
  return { code, err: streams.stderr.join("") }
}

describe("a run with the tool's folders moved and the store not", () => {
  it("**keeps its own store in the moved state folder, never the owner's** (cli-testing brief-list.ts, 2026-12-11)", async () => {
    const { owner, tool, ownersStore } = folders()
    const env = { HOME: owner, CHAT_STATE_DIR: join(tool, "state"), CHAT_CONFIG_DIR: join(tool, "config") }

    const { code, err } = await list(env, owner)

    expect(code).toBe(0)
    expect(existsSync(ownersStore)).toBe(false)
    expect(existsSync(join(tool, "state", "wirecat-store", "wirecat.db"))).toBe(true)
    expect(err).toContain(join(tool, "state", "wirecat-store"))
    expect(err).toContain("WIRECAT_STATE_DIR")
  })

  it("keeps the store WIRECAT_STATE_DIR names, and says nothing", async () => {
    const { owner, tool, ownersStore } = folders()
    const chosen = join(tool, "chosen")
    const env = { HOME: owner, CHAT_STATE_DIR: join(tool, "state"), WIRECAT_STATE_DIR: chosen }

    const { code, err } = await list(env, owner)

    expect(code).toBe(0)
    expect(existsSync(join(chosen, "wirecat.db"))).toBe(true)
    expect(existsSync(join(tool, "state", "wirecat-store"))).toBe(false)
    expect(existsSync(ownersStore)).toBe(false)
    expect(err).not.toContain("WIRECAT_STATE_DIR")
  })

  it("leaves a run with no folder moved on the owner's store", async () => {
    const { owner } = folders()

    const { code, err } = await list({ HOME: owner }, owner)

    expect(code).toBe(0)
    expect(existsSync(join(owner, ".local", "share", "WireCat", "wirecat.db"))).toBe(true)
    expect(err).not.toContain("WIRECAT_STATE_DIR")
  })
})

describe("a run with the store moved to a temp folder and the tool's state not", () => {
  it("**keeps its run records beside the moved store, never in the owner's state** (2026-12-13)", async () => {
    const { owner, tool } = folders()
    const store = join(tool, "store")
    const env = { HOME: owner, WIRECAT_STATE_DIR: store }

    const { code, err } = await list(env, owner)

    expect(code).toBe(0)
    expect(existsSync(join(owner, ".local", "share", "chat-cli"))).toBe(false)
    expect(existsSync(join(store, "chat-state", "runs"))).toBe(true)
    expect(err).toContain(join(store, "chat-state"))
    expect(err).toContain("CHAT_STATE_DIR")
  })

  it("keeps the state CHAT_STATE_DIR names, and says nothing", async () => {
    const { owner, tool } = folders()
    const env = { HOME: owner, WIRECAT_STATE_DIR: join(tool, "store"), CHAT_STATE_DIR: join(tool, "state") }

    const { code, err } = await list(env, owner)

    expect(code).toBe(0)
    expect(existsSync(join(tool, "state", "runs"))).toBe(true)
    expect(existsSync(join(tool, "store", "chat-state"))).toBe(false)
    expect(err).not.toContain("CHAT_STATE_DIR")
  })
})

describe("movedStoreState", () => {
  it("moves nothing for a store kept outside a temp folder, an unmoved store, or a moved home", () => {
    const { owner, tool } = folders()

    expect(movedStoreState(app, { HOME: owner, WIRECAT_STATE_DIR: "/srv/wirecat" }, owner)).toBeUndefined()
    expect(movedStoreState(app, { HOME: owner }, owner)).toBeUndefined()
    expect(movedStoreState(app, { HOME: tool, WIRECAT_STATE_DIR: join(tool, "store") }, owner)).toBeUndefined()
    expect(movedStoreState(app, { HOME: owner, MESSAGING_STORE: join(tool, "m.db") }, owner)).toBe(
      join(tool, "chat-state"),
    )
  })
})

describe("movedRunStore", () => {
  it("takes the moved state folder first, else the cache or config one", () => {
    const { owner, tool } = folders()
    const home = { HOME: owner }

    expect(movedRunStore(app, { ...home, CHAT_CONFIG_DIR: join(tool, "c") }, owner)).toBe(
      join(tool, "c", "wirecat-store"),
    )
    expect(
      movedRunStore(app, { ...home, CHAT_CONFIG_DIR: join(tool, "c"), CHAT_STATE_DIR: join(tool, "s") }, owner),
    ).toBe(join(tool, "s", "wirecat-store"))
  })

  it("moves nothing for MESSAGING_STORE, for a store outside the owner's folder, or for wcat itself", () => {
    const { owner, tool } = folders()
    const moved = { HOME: owner, CHAT_STATE_DIR: tool }

    expect(movedRunStore(app, { ...moved, MESSAGING_STORE: join(tool, "m.db") }, owner)).toBeUndefined()
    expect(movedRunStore(app, { ...moved, HOME: tool }, owner)).toBeUndefined()
    expect(movedRunStore({ envPrefix: "WIRECAT" }, { HOME: owner, WIRECAT_CONFIG_DIR: tool }, owner)).toBeUndefined()
  })
})
