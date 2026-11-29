import { Client } from "@modelcontextprotocol/client"
import { type CallToolResult, InMemoryTransport, McpServer } from "@modelcontextprotocol/server"
import * as v from "valibot"
import { describe, expect, it } from "vitest"
import { listOf } from "../cli/envelope.js"
import { AGENT_ANSWER_CHARS, type McpCommand, registerCommands, search, searchAnswer } from "./surface.js"
import { answered } from "./tool.js"

const command = (title: string, description: string, extra: Partial<McpCommand> = {}): McpCommand => ({
  title,
  description,
  writes: false,
  input: v.object({}),
  run: async () => ({ content: [] }),
  ...extra,
})

const catalogue: Record<string, McpCommand> = {
  me: command("who the bot is", "the bot's own account"),
  "messages list": command("list messages", "messages of one chat, newest first"),
  "relationships list": command("list relationships", "who works where and who reports to whom"),
  "relationships end": command("end a relationship", "mark a relationship as over; it stays in the history"),
  "groups add": command("add an account to a group", "memo <group> reads only the group's accounts", {
    keywords: ["memo", "groups", "add", "work", "telegram:300"],
  }),
  "people show": command("one person", "a person's identities", { aliases: ["contacts show"] }),
}

const names = (query: string) => search(catalogue, query).map(([name]) => name)

describe("tools search", () => {
  it("**ranks a task phrase by the words it matches**, not only when every word is there", () => {
    expect(names("say a relationship ended")[0]).toBe("relationships end")
    expect(names("put an account in a group")[0]).toBe("groups add")
    expect(names("who reports to whom")[0]).toBe("relationships list")
  })

  it("reads the words of the help's examples and the command's aliases", () => {
    expect(names("telegram")).toEqual(["groups add"])
    expect(names("contacts show")[0]).toBe("people show")
  })

  it("puts the command named exactly first, even when its name is part of others", () => {
    expect(names("me")[0]).toBe("me")
    expect(names("messages list")[0]).toBe("messages list")
  })

  it("finds nothing for words that carry no task, and lists everything for no words", () => {
    expect(names("of the to")).toEqual([])
    expect(names("zebra")).toEqual([])
    expect(names("")).toEqual(Object.keys(catalogue).sort())
  })
})

const argument = (description: string) =>
  v.pipe(v.string(), v.minLength(1), v.regex(/^(?!-$)/), v.description(description))

const many: Record<string, McpCommand> = {
  "messages send": command("send a message", "send a message", {
    writes: true,
    answers: "message_write",
    input: v.object({ chat: argument("a chat"), text: v.optional(argument("the message")) }),
  }),
  "messages scheduled send": command("send later", "send a message at a set time", { writes: true }),
  "messages forward": command("forward", "forward a message to another chat", { writes: true }),
  "messages send-album": command("send pictures", "send a message of pictures", { writes: true }),
  "messages send-poll": command("send a poll", "send a message with a poll", { writes: true }),
  "messages send-sticker": command("send a sticker", "send a message with a sticker", { writes: true }),
  "polls create": command("create a poll", "a poll other people answer with a message"),
  "files find": command("find files", "files by name", {
    input: v.object({
      pattern: v.optional(argument("a glob")),
      kind: v.optional(v.picklist(["file", "folder"]), "file"),
      tags: v.optional(v.pipe(v.array(v.string()), v.minLength(1))),
    }),
  }),
}

const answer = (catalogue: Record<string, McpCommand>, query = "", schema = false) =>
  searchAnswer(catalogue, "chat", { query, schema }) as unknown as {
    items: Record<string, unknown>[]
    page: { has_more: boolean }
  }

describe("a tools_search answer", () => {
  it("**gives the first 2 matches their arguments and the rest a line**, 5 at most", () => {
    const { items, page } = answer(many, "send a message")

    expect(items).toHaveLength(5)
    expect(page.has_more).toBe(true)
    expect(items.slice(0, 2).every((one) => "arguments" in one)).toBe(true)
    expect(items.slice(2).map(Object.keys)).toEqual(Array(3).fill(["command", "does", "writes"]))
    expect(items[0]).toEqual({
      command: "messages send",
      does: "send a message",
      writes: true,
      answers: "message_write",
      arguments: {
        type: "object",
        properties: {
          chat: { type: "string", description: "a chat" },
          text: { type: "string", description: "the message" },
        },
        required: ["chat"],
      },
    })
    expect(JSON.stringify(items)).not.toContain("output")
  })

  it("keeps the title only where it says more than the description", () => {
    expect(answer(many, "messages send").items[0]).not.toHaveProperty("title")
    expect(answer(many, "messages forward").items[0]).toMatchObject({ title: "forward" })
  })

  it("leaves out a match that scores far below the best one", () => {
    expect(search(many, "send message").map(([name]) => name)).toContain("polls create")
    expect(answer(many, "send message").items.map(({ command }) => command)).not.toContain("polls create")
  })

  it("**ranks the command named exactly first**, with its arguments, though others score higher", () => {
    const { items } = answer(many, "files find")

    expect(items[0]).toMatchObject({ command: "files find", arguments: { type: "object" } })
  })

  it("keeps an argument named like a check, its enum and its default, and drops the checks", () => {
    const args = answer(many, "files find").items[0]?.arguments as { properties: Record<string, unknown> }

    expect(args.properties).toEqual({
      pattern: { type: "string", description: "a glob" },
      kind: { type: "string", enum: ["file", "folder"], default: "file" },
      tags: { type: "array", items: { type: "string" } },
    })
    expect(args).toEqual({ type: "object", properties: expect.anything() })
  })

  it("**shows availability only when it changes what the agent does**: refused or asked first", () => {
    const at = (availability?: McpCommand["availability"]) =>
      answer({ "chats list": command("list chats", "chats", availability ? { availability } : {}) }, "chats list")
        .items[0]?.availability

    expect(at()).toBeUndefined()
    expect(at(() => ({ available: true }))).toBeUndefined()
    expect(at(() => ({ available: true, permission: "chats.list", level: "allow" }))).toBeUndefined()
    expect(at(() => ({ available: true, permission: "chats.list", level: "ask" }))).toMatchObject({ level: "ask" })
    expect(at(() => ({ available: false, reason: "read-only" }))).toMatchObject({ available: false })
  })

  it("gives the answer's schema of one command named exactly, and only of one", () => {
    const { items } = answer(many, "messages send", true)

    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ command: "messages send", output: { anyOf: expect.any(Array) } })
    expect(() => answer(many, "send", true)).toThrow(/exact name/)
    expect(answer(catalogue, "contacts show", true).items[0]).toMatchObject({ command: "people show" })
  })
})

describe("generated api commands", () => {
  const crm: Record<string, McpCommand> = {
    "people list": command("list people", "people and their contact details", { keywords: ["find", "contact"] }),
    "deals list": command("list deals", "deals"),
    "api contacts-create": command("create contact", "POST /contacts"),
    "api contacts-search": command("search contacts", "POST /contacts/search"),
    "api contacts-get": command("get contact", "GET /contacts/{id}"),
    "api line-items-list": command("list line items", "GET /line_items"),
  }
  const found = (query: string) => answer(crm, query).items.map(({ command }) => command)

  it("**rank below the hand-written commands** when one matches well", () => {
    expect(found("find contact")).toEqual(["people list"])
  })

  it("come in when the task names api, or when no hand-written command matches well", () => {
    expect(found("api contacts")[0]).toMatch(/^api contacts-/)
    expect(found("line items")).toEqual(["api line-items-list"])
    expect(found("api contacts-get")[0]).toBe("api contacts-get")
  })

  it("are one line of the listing, with how to find them", () => {
    const { items } = answer({
      ...crm,
      "store info": command("store", "the local store", { upkeep: true }),
      doctor: command("d", "check", { upkeep: true }),
      "commands list": command("the bot's menu", "the commands the bot shows its users"),
    })

    expect(items).toEqual([
      { command: "commands list", does: "the bot's menu" },
      { command: "deals list", does: "deals" },
      { command: "people list", does: "list people" },
      { group: "service", commands: ["doctor", "store info"] },
      {
        group: "api",
        count: 4,
        commands: ["api contacts-create", "api contacts-get", "api contacts-search", "api line-items-list"],
      },
    ])
  })

  it("**are all named for the bare word `api`**, past 5, and as many as fit with how to find the rest", () => {
    const wide = Object.fromEntries(
      Array.from({ length: 3000 }, (_, at) => [`api operation-${String(at).padStart(4, "0")}`, command("op", "op")]),
    )
    const named = (catalogue: Record<string, McpCommand>) =>
      answer(catalogue, "api").items[0] as Record<string, unknown>

    expect(named(crm)).toEqual({ group: "api", count: 4, commands: expect.arrayContaining(["api contacts-get"]) })
    const many = named(wide)
    expect((many.commands as string[]).length).toBeGreaterThan(5)
    expect((many.commands as string[]).length).toBeLessThan(3000)
    expect(many.find).toContain('"api"')
    expect(JSON.stringify(answer(wide, "api")).length).toBeLessThanOrEqual(AGENT_ANSWER_CHARS)
    expect(JSON.stringify(answer({ ...crm, ...wide }, "")).length).toBeLessThanOrEqual(AGENT_ANSWER_CHARS)
  })

  it("carry no page to read on: the tool takes none", () => {
    const { page, next } = answer(crm, "contacts") as { page: Record<string, unknown>; next?: unknown }

    expect(page).not.toHaveProperty("next_page")
    expect(next).toBeUndefined()
  })

  it("leave an upkeep command its own line when it is refused or asks first", () => {
    const asked = command("set", "change a setting", {
      writes: true,
      upkeep: true,
      availability: () => ({ available: true, permission: "config.set", level: "ask" }),
    })
    const { items } = answer({ "config set": asked, "config show": command("show", "settings", { upkeep: true }) })

    expect(items).toEqual([
      { command: "config set", does: "set", writes: true, availability: expect.anything() },
      { group: "service", commands: ["config show"] },
    ])
  })
})

describe("an answer too large for an agent", () => {
  const rows = Array.from({ length: 300 }, (_, id) => ({ id, text: "x".repeat(480) }))
  const last: { meta?: unknown } = {}
  const kept = (result: CallToolResult) => {
    last.meta = (result.structuredContent as { meta?: unknown }).meta
    return result
  }
  const paged = v.object({
    page: v.optional(v.number()),
    limit: v.optional(v.number()),
    all: v.optional(v.boolean()),
    cursor: v.optional(v.string()),
    filter: v.optional(v.unknown()),
  })
  const served = async () => {
    const server = new McpServer({ name: "chat", version: "0" })
    registerCommands(server, "chat", {
      "rows list": command("list rows", "rows by page", {
        input: paged,
        run: async ({ page, limit = 100, all }) => {
          if (all && page !== undefined) throw new Error("--all and --page ask for different things")
          if (all) return kept(answered(listOf("rows list", { items: rows, limit: rows.length, has_more: false })))
          const [at, size] = [Number(page ?? 1), Number(limit)]
          const items = rows.slice((at - 1) * size, at * size)
          const more = at * size < rows.length
          return kept(answered(listOf("rows list", { items, limit: size, page: at, has_more: more, args: {} })))
        },
      }),
      "rows import": command("import rows", "rows written", {
        input: paged,
        writes: true,
        run: async () => answered(listOf("rows import", { items: rows, limit: rows.length, has_more: false })),
      }),
      "feed list": command("list the feed", "rows by cursor", {
        input: paged,
        run: async () =>
          kept(answered(listOf("feed list", { items: rows.slice(0, 100), limit: 100, cursor: "c2", has_more: true }))),
      }),
    })
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair()
    await server.connect(serverSide)
    const client = new Client({ name: "fixture", version: "0" })
    await client.connect(clientSide)
    return async (command: string, args: Record<string, unknown>, tool = "chat_read") => {
      const result = await client.callTool({ name: tool, arguments: { command, arguments: args } })
      const text = (result.content as { text: string }[])[0]?.text ?? ""
      return { text, isError: result.isError, body: JSON.parse(text) }
    }
  }

  it.each([1, 2])(
    "**is cut to a page that fits, and page.next reads on with no row lost or repeated** from page %i",
    async (first) => {
      const read = await served()
      const seen: number[] = []
      let args: Record<string, unknown> = { page: first, limit: 100 }
      for (let calls = 0; calls < 50; calls++) {
        const { text, isError, body } = await read("rows list", args)
        expect(isError).toBeFalsy()
        expect(text.length).toBeLessThanOrEqual(AGENT_ANSWER_CHARS)
        expect(body.meta).toEqual(last.meta)
        if (calls === 0) expect(body.items.length).toBeLessThan(100)
        seen.push(...body.items.map(({ id }: { id: number }) => id))
        if (!body.page.has_more) break
        const step = body.next.find(({ step }: { step: string }) => step === "page.next")
        expect(step.args.page).toBe(body.page.next_page)
        args = step.args
      }

      expect(seen).toEqual(rows.slice((first - 1) * 100).map(({ id }) => id))
    },
  )

  it("**cuts a list read with `all`** to a page whose page.next reads on without `all`", async () => {
    const read = await served()
    const first = await read("rows list", { all: true })
    expect(first.isError).toBeFalsy()
    expect(first.body.items.length).toBeLessThan(rows.length)
    const seen: number[] = first.body.items.map(({ id }: { id: number }) => id)
    let step = first.body.next.find(({ step }: { step: string }) => step === "page.next")
    expect(step.args).not.toHaveProperty("all")
    while (step) {
      const { isError, body } = await read("rows list", step.args)
      expect(isError).toBeFalsy()
      seen.push(...body.items.map(({ id }: { id: number }) => id))
      step = body.page.has_more ? body.next.find(({ step }: { step: string }) => step === "page.next") : undefined
    }

    expect(seen).toEqual(rows.map(({ id }) => id))
  })

  it("**is not cut where a cursor ends the page**: whole, `meta` as it was, and a limit that fits", async () => {
    const read = await served()
    const { isError, body } = await read("feed list", { limit: 100 })

    expect(isError).toBeFalsy()
    expect(body.items).toHaveLength(100)
    expect(body.page).toMatchObject({ mode: "cursor", has_more: true, next_cursor: "c2" })
    expect(body.meta).toEqual(last.meta)
    expect(body.next.map(({ step }: { step: string }) => step)).toEqual(["page.next", "output.limit"])
    expect(body.next[0].args).toMatchObject({ cursor: "c2" })
    expect(body.next[1].args.limit).toBeLessThan(100)
    expect(body.next[1].why).toMatch(/characters.*limit \d+/)
  })

  it("**never cuts or steps a write's answer**: it says what was written", async () => {
    const read = await served()
    const { isError, body } = await read("rows import", {}, "chat_write")

    expect(isError).toBeFalsy()
    expect(body.items).toHaveLength(rows.length)
    expect(body.next).toBeUndefined()
  })

  it("goes out whole with a smaller limit when the step cannot carry the arguments", async () => {
    const read = await served()
    const { isError, body } = await read("rows list", { page: 3, limit: 100, filter: { text: "a\nb" } })

    expect(isError).toBeFalsy()
    expect(body.items).toHaveLength(100)
    expect(body.next.at(-1)).toMatchObject({ step: "output.limit" })
  })
})

describe("ranking a task against a catalogue", () => {
  const calendar: Record<string, McpCommand> = {
    "calendars busy": command("when people are taken", "when people are taken; the free stretches they share"),
    "schedule command": command("run a command on a timer", "run a command on a timer"),
    "schedule pause": command("pause a timer", "pause a timer"),
    "schedule resume": command("resume a timer", "resume a timer"),
    "schedule remove": command("remove a timer", "remove a timer"),
    "api calendar-freebusy-query": command("free/busy information", "free/busy information"),
    "notes add": command("write a note", "write a note of your own"),
    "tasks add": command("add a task from a message or note", "add a task from a message, note or document"),
    "documents create": command("create a page under another page", "create a page under another page"),
    "comments create": command("comment on a page", "start a discussion on a page"),
  }
  const found = (query: string) => answer(calendar, query).items.map(({ command }) => String(command))

  it("**counts a word that only starts another at half**: `time` is not `timer`", () => {
    expect(found("free time")[0]).toBe("calendars busy")
  })

  it("shows at most 2 of one group the task does not name, and all of one it names", () => {
    expect(found("free time").filter((one) => one.startsWith("schedule "))).toHaveLength(2)
    expect(found("schedule timer").filter((one) => one.startsWith("schedule "))).toHaveLength(4)
  })

  it("**keeps the best api command last** when no hand-written one matched every word", () => {
    expect(found("free time").at(-1)).toBe("api calendar-freebusy-query")
    expect(found("pause timer")).not.toContain("api calendar-freebusy-query")
  })

  it("**counts a phrase of the help** the task repeats: `reports to` is a relationship, not a doctor's report", () => {
    const crm: Record<string, McpCommand> = {
      "doctor reports create": command("the report file written", "write a problem report to a file"),
      "doctor reports show": command("what a report holds", "what a problem report holds; writes nothing"),
      "digest history": command("the last reports a digest delivered", "the last reports a digest delivered"),
      "vocabulary show": command("the project an alias names; ambiguity is reported", "ambiguity is reported"),
      context: command("notes about a person", "about a person: their reporting lines, deals and projects"),
      "records match": command("match a source's waiting people", "link every waiting person of a source"),
      "deals add": command("record a deal in a stage", "record a deal", { input: v.object({ person: v.string() }) }),
      "invoices add": command("record an invoice", "record an invoice", { input: v.object({ person: v.string() }) }),
      "relationships list": command("relationships with titles", "who works where, who reports to whom"),
      "relationships add": command(
        "state that a person belongs or relates to another",
        "state that a person belongs to, reports to, or relates to another",
      ),
      "events list": command("list stored events", "list stored events, earliest first"),
      "people list": command("everyone attending", "everyone attending this week's events", {
        keywords: ["people", "list", "event"],
      }),
    }
    const top = (query: string) => answer(crm, query).items.map(({ command }) => String(command))

    expect(top("who reports to whom")).toContain("relationships list")
    expect(top("record that a person reports to another")[0]).toBe("relationships add")
    expect(top("list events")[0]).toBe("events list")
  })

  it("takes `notes` for the task's `note`, and breaks a tie by the words found in more places", () => {
    expect(found("add a note")[0]).toBe("notes add")
    expect(found("create page")[0]).toBe("documents create")
  })
})
