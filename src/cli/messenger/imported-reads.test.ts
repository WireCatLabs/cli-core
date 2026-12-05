import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { captureStreams } from "@wirecat/cli-base"
import type { CommandInfo } from "@wirecat/cli-base/commands"
import { memoryKeyring } from "@wirecat/cli-base/testing"
import { beforeAll, describe, expect, it } from "vitest"
import { ingestLinkedin } from "../../services/ingest.js"
import { openStore } from "../../store/store.js"
import { exportFolder } from "../../testing/export-fixtures.js"
import { commandsCommand } from "../commands-command.js"
import { run } from "../program.js"
import { settingsFor } from "../settings.js"
import { importedReadCommands } from "../shared-command-exports.js"
import { rememberAccount } from "./accounts.js"

const app = {
  command: "lnk",
  appName: "lnk-cli",
  envPrefix: "LNK",
  description: "A test",
  version: "1.0.0",
  messenger: false,
}
const account = { provider: "linkedin", account: "urn:li:person:owner" }
const NOT_CONNECTED = "has no live connection"

const root = mkdtempSync(join(tmpdir(), "imported-reads-"))
const env = {
  LNK_STATE_DIR: join(root, "state"),
  LNK_CONFIG_DIR: join(root, "config"),
  MESSAGING_STORE: join(root, "m.db"),
  NO_COLOR: "1",
}
const keyring = memoryKeyring()

let synced = true

const lnk = async (...argv: string[]) => {
  const streams = captureStreams()
  const code = await run(
    [synced ? "personal" : "fresh", ...argv],
    {
      app,
      commands: () => [
        commandsCommand(app),
        ...importedReadCommands({
          app,
          provider: "linkedin",
          configuration: settingsFor(app),
          accountOf: () => (synced ? account : undefined),
        }),
      ],
    },
    { streams, tty: false, env, keyring },
  )
  return { code, stdout: streams.stdout.join(""), stderr: streams.stderr.join("\n") }
}

const json = async (...argv: string[]) => {
  const { code, stdout, stderr } = await lnk(...argv, "--json")
  expect(stderr).not.toContain(NOT_CONNECTED)
  expect(stderr).not.toContain("serve")
  expect(code, stderr).toBe(0)
  return JSON.parse(stdout) as { items: Record<string, unknown>[]; item: Record<string, unknown> }
}

beforeAll(async () => {
  const store = await openStore({ path: env.MESSAGING_STORE })
  await ingestLinkedin(store, exportFolder("linkedin"), { ...account, batchId: "lnk-snapshot-1" })
  await store.close()
  rememberAccount(app, "personal", account.account, env)
  mkdirSync(env.LNK_CONFIG_DIR, { recursive: true })
  writeFileSync(join(env.LNK_CONFIG_DIR, "config.json"), JSON.stringify({ profiles: { personal: {}, fresh: {} } }))
})

describe("importedReadCommands", () => {
  it("**mounts the store reads and no write or live command**", async () => {
    const listed = await lnk("commands", "--json")
    const leaves = (JSON.parse(listed.stdout).commands as CommandInfo[])
      .flatMap(function walk(one): CommandInfo[] {
        return one.commands.length === 0 ? [one] : one.commands.flatMap(walk)
      })
      // `commands` is the test's own mount; `store` is the program's, in every CLI.
      .filter((one) => one.path[0] !== "commands" && one.path[0] !== "store")

    expect(leaves.map(({ path }) => path.join(" ")).sort()).toEqual([
      "chats list",
      "chats show",
      "messages context",
      "messages list",
      "messages show",
      "search messages",
    ])
    expect(
      leaves.filter(({ effects }) => effects?.remote !== "none").map(({ path }) => path.join(" ")),
      "search messages keeps wa's label; the next test proves it never connects",
    ).toEqual(["search messages"])
    const list = leaves.find(({ path }) => path.join(" ") === "messages list")
    expect(list?.options.map(({ flags }) => flags)).not.toContain("--transcribe")
    for (const unmounted of ["messages send", "messages edit", "messages delete", "chats mark-read", "search all"]) {
      const typed = await lnk(...unmounted.split(" "), "x")
      expect(typed.code, unmounted).toBe(2)
      expect(typed.stderr, unmounted).toMatch(/unknown command/)
    }
  })

  it("**reads the imported conversations and messages without connecting**", async () => {
    const chats = await json("chats", "list")
    expect(chats.items.map(({ title }) => title)).toContain("Quay design group")
    const quay = chats.items.find(({ title }) => title === "Quay design group")
    const chat = String(quay?.id)

    const members = (await json("chats", "show", chat)).item.members as { name: string }[]
    expect(members.map(({ name }) => name)).toEqual(["Oskar Lund", "Tomas Reyes"])
    const listed = await json("messages", "list", chat)
    expect(listed.items.map(({ text, sender_name }) => [sender_name, text])).toEqual([
      ["Oskar Lund", "The pontoon order ships Monday"],
    ])
    const id = String(listed.items[0]?.id)
    expect((await json("messages", "show", chat, id)).item.text).toBe("The pontoon order ships Monday")
    const context = await json("messages", "context", chat, id)
    expect(JSON.stringify(context)).toContain("The pontoon order ships Monday")
  })

  it("**searches the imported messages by words, sender and date**", async () => {
    const texts = async (...query: string[]) =>
      (await json("search", "messages", ...query)).items.map(({ excerpt }) => String(excerpt))
    const reply = "Friday works, I will bring the tide tables. And the old survey too."

    expect(await texts("tide")).toEqual([reply])
    expect(await texts("friday", "from:me")).toEqual([reply])
    expect(await texts("friday -from:me")).toEqual([
      "Breakwater survey Could we review the breakwater drawings on Friday?",
    ])
    expect(await texts("from:oskar")).toEqual(["The pontoon order ships Monday"])
    expect(await texts('chat:"Mira Kovac"', "friday")).toHaveLength(2)
    expect(await texts("pontoon", "date>=2026-11-21")).toEqual(["The pontoon order ships Monday"])
    expect(await texts("pontoon", "date<2026-11-21")).toEqual([])
  })

  it("**pages and shows neighbours from the store**", async () => {
    const chat = String((await json("chats", "list")).items.find(({ title }) => title === "Mira Kovac")?.id)
    const first = await lnk("messages", "list", chat, "--limit", "1", "--json")
    expect(first.code).toBe(0)
    const cursor = String(JSON.parse(first.stdout).page?.next_cursor)
    expect((await json("messages", "list", chat, "--limit", "1", "--cursor", cursor)).items).toHaveLength(1)
    expect((await json("search", "messages", "tide", "--context", "1")).items).toHaveLength(1)
  })

  it("**help names sync and only the mounted commands**", async () => {
    const paths = [["chats"], ["messages"], ["messages", "list"], ["search"], ["search", "messages"]]
    const help = (await Promise.all(paths.map(async (path) => (await lnk(...path, "--help")).stdout))).join("\n")
    expect(help).toContain("sync copied")
    for (const absent of [/\bserve\b/, /mark-read/, /search all/, /search notes/, /\bsend\b/])
      expect(help.split("\n").filter((line) => absent.test(line))).toEqual([])
    const transcribe = await lnk("messages", "list", "x", "--transcribe")
    expect(transcribe.code).toBe(2)
    expect(transcribe.stderr).toMatch(/unknown option/)
  })

  it("**names sync, never serve, before the first sync and for a chat it has not copied**", async () => {
    expect((await lnk("messages", "list", "2-unknown")).stderr).toMatch(/run `lnk personal sync`/)
    synced = false
    try {
      const fresh = await lnk("chats", "list")
      expect(fresh.stderr).toMatch(/run `lnk fresh sync` once/)
      expect(fresh.stderr).not.toContain("serve")
    } finally {
      synced = true
    }
  })

  it("**refuses a provider that a messenger syncs live**", () => {
    expect(() =>
      importedReadCommands({ app, provider: "telegram", configuration: settingsFor(app), accountOf: () => account }),
    ).toThrow("not an import-only provider")
  })
})
