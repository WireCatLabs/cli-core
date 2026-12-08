import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { captureStreams } from "@wirecat/cli-base"
import { itemEnvelopeSchema, listEnvelopeSchema } from "@wirecat/cli-base/standards"
import * as v from "valibot"
import { describe, expect, it } from "vitest"
import { ENTITIES } from "../../entities/index.js"
import { withLocalTimes } from "../../entities/local-times.js"
import { savedSearch } from "../../entities/saved-search.js"
import { openStore } from "../../store/store.js"
import { seedSearchRecipes } from "../../testing/search-recipes.js"
import { run } from "../program.js"
import { settingsFor } from "../settings.js"
import { rememberAccount } from "./accounts.js"
import { storeCommand } from "./archive-commands.js"
import type { Messenger } from "./context.js"
import { messagesCommand } from "./messages-command.js"
import { searchCommand } from "./search-command.js"
import { searchesCommand } from "./searches-command.js"
import { statsCommand } from "./stats-command.js"

const app = { command: "chat", appName: "chat-cli", envPrefix: "CHAT", description: "", version: "1.0.0" }
const messenger: Messenger = {
  app,
  provider: "chat",
  resolveSettings: settingsFor(app).resolveSettings,
  connect: async () => {
    throw new Error("searches never connect")
  },
  chatArgument: "a chat",
}

/** The search recipes' synthetic fixture: invoice in 101, 102, 106 of chat 7. */
const setup = async (config?: object) => {
  const root = mkdtempSync(join(tmpdir(), "searches-cli-"))
  const env = {
    ...process.env,
    CHAT_PROFILE: "default",
    CHAT_STATE_DIR: join(root, "state"),
    CHAT_CONFIG_DIR: join(root, "config"),
    MESSAGING_STORE: join(root, "m.db"),
    NO_COLOR: "1",
  }
  if (config) {
    mkdirSync(env.CHAT_CONFIG_DIR, { recursive: true })
    writeFileSync(join(env.CHAT_CONFIG_DIR, "config.json"), JSON.stringify(config))
  }
  rememberAccount(app, "default", "500", env)
  const store = await openStore({ path: env.MESSAGING_STORE })
  await seedSearchRecipes(store, { provider: "chat", account: "500" })
  await store.close()
  const runs =
    (tty: boolean) =>
    async (...argv: string[]) => {
      const streams = captureStreams()
      const code = await run(
        argv,
        {
          app,
          commands: () => [
            statsCommand(messenger),
            searchesCommand(messenger),
            messagesCommand(messenger),
            searchCommand(messenger),
            storeCommand(messenger),
          ],
        },
        { streams, tty, env },
      )
      return { code, stdout: streams.stdout, stderr: streams.stderr.join("\n") }
    }
  return Object.assign(runs(false), { pretty: runs(true), root })
}

const json = (result: { stdout: string[] }) => JSON.parse(result.stdout[0] ?? "null")
const idOf = (item: { id?: string; ref?: string }) => item.id ?? item.ref?.split("/").at(-1)
const ids = (answer: { items: { id?: string; ref?: string }[] }) => answer.items.map(idOf).sort()

describe("searches", () => {
  it("**saves a search, runs it with --saved and more words, and keeps every run in the history**", async () => {
    const call = await setup()
    const saved = v.parse(
      itemEnvelopeSchema(withLocalTimes(savedSearch)),
      json(await call("searches", "create", "invoices", "invoice", "--limit", "2", "--newest", "--json")),
    ).item
    expect(saved).toMatchObject({ name: "invoices", command: "search", runs: 0, params: { text: "invoice", limit: 2 } })
    expect(json(await call("searches", "history", "--json")).items).toEqual([])

    const first = json(await call("search", "messages", "--saved", "invoices", "--json"))
    expect([first.items.map(idOf), first.page.limit, first.page.has_more]).toEqual([["106", "105"], 2, true])
    expect(
      ids(json(await call("search", "messages", "--saved", "invoices", "alpha", "--limit", "5", "--json"))),
    ).toEqual(["101", "106"])
    const stats = json(await call("stats", "messages", "show", "--saved", "invoices", "--by", "sender", "--json"))
    expect(v.parse(itemEnvelopeSchema(ENTITIES.message_counts), stats).item.total).toBe(4)

    const history = v.parse(
      listEnvelopeSchema(withLocalTimes(savedSearch)),
      json(await call("searches", "history", "--json")),
    )
    const runs = history.items.map(({ command, params }) => `${command} ${String(params.text)}`)
    expect(runs[0]).toBe("stats invoice")
    expect(runs.sort()).toEqual(["search (invoice) AND (alpha)", "search invoice", "search invoice", "stats invoice"])
    expect(history.items.find(({ name }) => name === "invoices")?.runs).toBe(3)
    expect(json(await call("searches", "history", "--limit", "1", "--page", "2", "--json")).page).toMatchObject({
      limit: 1,
      has_more: true,
    })
    expect(json(await call("searches", "list", "--json"))).toMatchObject({
      items: [{ name: "invoices", fields_version: expect.any(Number) }],
      page: { has_more: false },
    })
    expect(json(await call("searches", "show", "invoices", "--json")).item.runs).toBe(3)

    const refused = await call("searches", "clear", "--json=unknown_field")
    expect(refused.code).not.toBe(0)
    expect(JSON.parse(refused.stderr).error.reason).toBe("output.unknown-field")
    const cleared = json(await call("searches", "clear", "--json")).item
    expect(v.parse(ENTITIES.search_history_clear, cleared)).toEqual({ cleared: 3 })
    const projected = await call("searches", "clear", "--json=cleared")
    expect(projected.code, projected.stderr).toBe(0)
    expect(json(projected).item).toEqual({ cleared: 0 })
    expect(json(await call("searches", "delete", "invoices", "--json")).item.name).toBe("invoices")
    expect(json(await call("searches", "list", "--json")).items).toEqual([])
  })

  it("**a backup keeps the saved searches**", async () => {
    const call = await setup()
    await call("searches", "create", "invoices", "invoice", "--json")
    const file = join(call.root, "backup.db")
    expect((await call("store", "backup", file, "--json")).code).toBe(0)
    await call("searches", "delete", "invoices", "--json")
    expect((await call("store", "restore", file, "--json")).code).toBe(0)
    expect(ids(json(await call("search", "messages", "--saved", "invoices", "--json")))).toEqual([
      "101",
      "102",
      "105",
      "106",
    ])
  })

  it("keeps no history with --no-record, and none of a refused query", async () => {
    const call = await setup()
    expect((await call("search", "messages", "invoice", "--no-record", "--json")).code).toBe(0)
    expect((await call("search", "messages", "kind:person", "--json")).code).toBe(2)
    expect(json(await call("searches", "history", "--json")).items).toEqual([])
  })

  it("names the saved search when its stored query no longer parses, and refuses what cannot be saved", async () => {
    const call = await setup()
    expect((await call("search", "messages", "--json")).stderr).toContain("--saved <name>")
    expect((await call("search", "messages", "--saved", "nothing", "--json")).code).toBe(6)
    const typo = await call("searches", "create", "typo", "foo:bar", "--json")
    expect([typo.code, typo.stdout]).toEqual([2, []])
    expect((await call("searches", "create", "123", "invoice", "--json")).stderr).toContain(
      "cannot name a saved search",
    )
    await call("searches", "create", "pattern", "body:/.*inv.ice.*/", "--json")
    expect(ids(json(await call("search", "messages", "--saved", "pattern", "--json")))).toEqual(["101", "102", "106"])
    expect((await call("searches", "create", "pattern", "x", "--json")).stderr).toContain("--replace")
  })

  it("prints for a person", async () => {
    const call = (await setup()).pretty
    expect((await call("searches", "list")).stderr).toContain("no saved searches")
    expect((await call("searches", "history")).stderr).toContain("no searches ran yet")
    expect((await call("searches", "create", "invoices", "invoice")).stdout.join("")).toContain(
      'invoices  search  "invoice"',
    )
    await call("search", "messages", "--saved", "invoices")
    expect((await call("searches", "history", "--limit", "1")).stdout.join("")).toContain("1 runs")
    expect((await call("searches", "list")).stdout.join("")).toContain("invoices")
    expect((await call("searches", "clear")).stdout.join("")).toContain("1 runs cleared")
    expect((await call("searches", "delete", "invoices")).stdout.join("")).toContain("deleted invoices")
  })

  it("**saves searches where searches are read-only**, as they stay on this computer, and writes nothing where denied", async () => {
    const call = await setup({ profiles: { default: { permissions: { searches: "readonly" } } } })
    expect((await call("searches", "create", "invoices", "invoice", "--json")).code).toBe(0)
    expect((await call("searches", "list", "--json")).code).toBe(0)
    const denied = await setup({ profiles: { default: { permissions: { searches: "deny" } } } })
    const refused = await denied("searches", "create", "invoices", "invoice", "--json")
    expect([refused.code, refused.stdout]).toEqual([5, []])
    expect((await denied("searches", "clear", "--json")).code).toBe(5)
  })

  it("answers --chat with the chat: query that searches one chat, and that query runs", async () => {
    const call = await setup()
    for (const path of ["messages", "all"]) {
      const wrong = await call("search", path, "invoice", "--chat", "7", "--json")
      expect(wrong.code).not.toBe(0)
      expect(wrong.stderr).toContain(`search ${path} 'chat:<chat> words'`)
      const right = await call("search", path, "chat:7 invoice", "--json")
      expect([path, right.code, json(right).items.length > 0]).toEqual([path, 0, true])
    }
  })

  it("answers the date, --around and --only flags agents guess with the form that runs", async () => {
    const call = await setup()
    const message = async (...argv: string[]) => {
      const failed = await call(...argv, "--json")
      expect([argv.join(" "), failed.code]).toEqual([argv.join(" "), 2])
      return JSON.parse(failed.stderr).error.message as string
    }
    for (const path of ["messages", "all", "notes"]) {
      for (const flag of ["--since", "--after", "--until", "--before"])
        expect(await message("search", path, "invoice", flag, "2026-10-01")).toContain(
          `search ${path} 'words date>=2026-10-01 date<2026-10-20', or 'words date:7d'`,
        )
      expect((await call("search", path, "invoice date>=2000-01-01 date<2100-01-01", "--json")).code).toBe(0)
    }
    expect(await message("search", "conversations", "invoice", "--since", "7d")).toContain(
      "--since-time 7d, or --since-time 2026-10-01",
    )
    expect(await message("search", "conversations", "invoice", "--until", "2026-10-20")).toContain(
      "--filter 'date<2026-10-20'",
    )
    const conversations = ["search", "conversations", "invoice", "--since-time", "7d", "--filter", "date<2026-10-20"]
    expect((await call(...conversations, "--offline", "--json")).code).toBe(0)
    for (const path of ["messages", "notes", "conversations"])
      expect(await message("search", path, "invoice", "--only", "messages")).toContain(
        "search all 'words' --only messages",
      )

    for (const path of ["messages", "all"]) {
      expect(await message("search", path, "invoice", "--from", "me")).toContain(`search ${path} 'from:<sender> words'`)
      expect((await call("search", path, "from:me invoice", "--json")).code).toBe(0)
    }
    expect(await message("search", "conversations", "invoice", "--from", "me")).toContain("--filter 'from:<sender>'")
    expect((await call("search", "conversations", "invoice", "--filter", "from:me", "--offline", "--json")).code).toBe(
      0,
    )

    const hit = json(await call("search", "messages", "invoice", "--json")).items[0].ref as string
    for (const argv of [
      ["search", "messages", "invoice"],
      ["search", "all", "invoice"],
      ["messages", "list", "7"],
      ["messages", "show", hit],
    ])
      expect(await message(...argv, "--around", "101")).toContain("messages context <hit ref> --before-n 5 --after-n 5")
    expect(
      (await call("messages", "context", hit, "--before-n", "1", "--after-n", "1", "--offline", "--json")).code,
    ).toBe(0)
    expect(await message("messages", "context", hit, "--after", "3")).toContain("--after-n <n>")
    expect(await message("messages", "list", "--chat", "7")).toContain("messages list <chat>")
    expect(await message("messages", "list", "7", "--after", "2026-10-01")).toContain("date>=2026-10-01")
  })

  it("names the sibling that takes a flag, the query for --filter, and the query words left after --", async () => {
    const call = await setup()
    const message = async (...argv: string[]) => JSON.parse((await call(...argv, "--json")).stderr).error.message
    expect(await message("search", "messages", "invoice", "--like", "a reply")).toBe(
      "unknown option '--like' — --like is an option of search conversations",
    )
    for (const path of ["messages", "all"])
      expect(await message("search", path, "invoice", "--filter", "from:me")).toContain(
        `the query: search ${path} 'words from:me date:7d'`,
      )
    expect(await message("search", "messages", "invoice", "--limt", "3")).toBe(
      "unknown option '--limt' (Did you mean --limit?)",
    )
    const dashes = await message("messages", "list", "--", "7", "--around", "101", "--limit", "5")
    expect(dashes).toMatch(/^messages list: query\.invalid-syntax at position \d+ — /)
    expect(dashes).toContain('after --, every word is an argument, so "--around 101" was read as the query')
  })
})

it("tells in each search's help what transcript:, content: and filename: narrow to and which keys hold the answer", async () => {
  const help = async (...path: string[]) => {
    const streams = captureStreams()
    await run(
      ["search", ...path, "--help"],
      { app, commands: () => [searchCommand(messenger)] },
      { streams, tty: false },
    )
    return streams.stdout.join("")
  }
  const messages = await help("messages")
  expect(messages).toContain("A bare word looks in message text, voice transcripts, file names and file text")
  expect(messages).toContain("transcript:")
  expect(messages).toContain("chat search messages 'content:invoice'")
  expect(messages).toContain("each hit's reference is ref")
  const all = await help("all")
  expect(all).toContain("transcript: narrows a message search to voice transcripts")
  expect(all).toContain("each result's reference is ref")
  expect(await help("notes")).toContain("the list is items")
})
