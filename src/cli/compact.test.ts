import { captureStreams } from "@wirecat/cli-base"
import { annotate } from "@wirecat/cli-base/commands"
import { Command } from "commander"
import * as v from "valibot"
import { describe, expect, it } from "vitest"
import { answerEntity } from "./answer-entity.js"
import {
  compactText,
  entityRows,
  GENERIC_ROW,
  type RowShape,
  rowShapeOf,
  rowsOfEntity,
  SHARED_ROWS,
} from "./compact.js"
import { outputFor } from "./context.js"
import { type Body, itemOf, listOf, renderAnswer } from "./envelope.js"
import { run } from "./program.js"
import { withUntrustedMarked } from "./untrusted-marks.js"

const zone = { timezone: "Europe/Madrid" }
const message = SHARED_ROWS.message as RowShape

const msg = (id: number, extra: Record<string, unknown> = {}) => ({
  ref: `msg:max/500/-1001/${id}`,
  id: String(id),
  chat_id: "-1001",
  chat_title: "Книжный клуб",
  sender_id: "77",
  sender_name: "Анна",
  sender_is_me: false,
  timestamp: `2026-10-01T07:${10 + (id % 50)}:00.000Z`,
  edited_at: null,
  text: "Встречаемся в четверг?",
  outgoing: false,
  attachments: [],
  reply_to: null,
  forwarded_from: null,
  ...extra,
})

const list = (items: unknown[], extra: Partial<Body> = {}): Body => ({
  items,
  page: { mode: "cursor", limit: 50, has_more: false },
  meta: { run_id: "r1", duration_ms: 1, complete: true },
  ...extra,
})

describe("compactText", () => {
  it("names one chat's ref prefix once and prints each row by its id", () => {
    const text = compactText(
      list([msg(9001), msg(9002, { sender_is_me: true, sender_name: "Slava", reply_to_id: "9001", text: "Да" })]),
      message,
      zone,
    )
    expect(text.split("\n")).toEqual([
      "# ref: msg:max/500/-1001/<id> · chat_title: Книжный клуб · 2026-10-01 · Europe/Madrid",
      "#9001 · 2026-10-01 09:11 +02:00 · Анна · Встречаемся в четверг?",
      "#9002 · 2026-10-01 09:12 +02:00 · me · ↳#9001 · Да",
    ])
  })

  it("says a sender who is the chat's title once, and drops a subject the text opens with", () => {
    const hit: RowShape = {
      columns: [{ field: "ref" }, { field: "kind" }, { field: "title" }, { field: "sender_name" }],
      text: ["excerpt"],
    }
    const text = compactText(
      list([
        { ref: "msg:max/500/7/1", kind: "message", title: "Анна", sender_name: "Анна", excerpt: "Анна, привет" },
        { ref: "msg:email/a/2/2", kind: "mail", title: "Релиз", sender_name: "Олег", excerpt: "Релиз Олег, ставим" },
      ]),
      hit,
      zone,
    )
    expect(text.split("\n")).toEqual([
      "msg:max/500/7/1 · message · Анна · Анна, привет",
      "msg:email/a/2/2 · mail · Релиз · Олег · Олег, ставим",
    ])
  })

  it("prints who wrote on every row, never once in the header, when every row is the owner's", () => {
    const text = compactText(
      list([msg(9001, { sender_is_me: true }), msg(9002, { sender_is_me: true, text: "Да" })]),
      message,
      zone,
    )
    expect(text.split("\n")).toEqual([
      "# ref: msg:max/500/-1001/<id> · chat_title: Книжный клуб · 2026-10-01 · Europe/Madrid",
      "#9001 · 2026-10-01 09:11 +02:00 · me · Встречаемся в четверг?",
      "#9002 · 2026-10-01 09:12 +02:00 · me · Да",
    ])
  })

  it("draws an under list as short indented lines below its row, whole with --full", () => {
    const hit: RowShape = {
      columns: [{ field: "ref" }, { field: "timestamp", as: "time" }],
      text: ["excerpt"],
      under: {
        field: "later",
        row: { columns: [{ field: "ref" }, { field: "timestamp", as: "time" }], text: ["excerpt"] },
      },
    }
    const later = {
      ref: "msg:max/500/7/2",
      timestamp: "2026-10-02T08:00:00.000Z",
      excerpt: `Отменили, ${"я".repeat(210)}`,
    }
    const body = list([
      { ref: "msg:max/500/7/1", timestamp: "2026-10-01T08:00:00.000Z", excerpt: "Бронь на 8-е", later: [later] },
      { ref: "msg:max/500/8/1", timestamp: "2026-10-03T08:00:00.000Z", excerpt: "Другое" },
    ])
    expect(compactText(body, hit, zone).split("\n")).toEqual([
      "# 2026-10-01…2026-10-03 · Europe/Madrid",
      "msg:max/500/7/1 · 2026-10-01 10:00 +02:00 · Бронь на 8-е",
      `  later: msg:max/500/7/2 · 2026-10-02 10:00 +02:00 · Отменили, ${"я".repeat(190)}…(+20)`,
      "msg:max/500/8/1 · 2026-10-03 10:00 +02:00 · Другое",
    ])
    expect(compactText(body, hit, { ...zone, textChars: 0 })).toContain(`Отменили, ${"я".repeat(210)}\n`)
  })

  it("draws a single record under its row as one line: a hit's read command", () => {
    const hit: RowShape = {
      columns: [{ field: "ref" }],
      text: ["excerpt"],
      under: { field: "read", row: { columns: [{ field: "command" }], text: ["why"] } },
    }
    const body = list([
      {
        ref: "document:25",
        excerpt: "Row 41: Date: 2026-07-01",
        read: { command: "wcat show document:25", why: "the excerpt is 24 of 6,375 characters" },
      },
    ])
    expect(compactText(body, hit, zone).split("\n")).toEqual([
      "document:25 · Row 41: Date: 2026-07-01",
      "  read: wcat show document:25 · the excerpt is 24 of 6,375 characters",
    ])
  })

  it("prints whole refs when the rows come from different chats", () => {
    const text = compactText(
      list([
        msg(1),
        {
          ...msg(2),
          ref: "msg:max/500/-2002/2",
          chat_title: "Соседи",
          sender_name: "Вера",
          timestamp: "2026-10-06T18:31:00.000Z",
        },
      ]),
      message,
      zone,
    )
    expect(text.split("\n").slice(1)).toEqual([
      "msg:max/500/-1001/1 · 2026-10-01 09:11 +02:00 · Книжный клуб · Анна · Встречаемся в четверг?",
      "msg:max/500/-2002/2 · 2026-10-06 20:31 +02:00 · Соседи · Вера · Встречаемся в четверг?",
    ])
    expect(text.split("\n")[0]).toBe("# 2026-10-01…2026-10-06 · Europe/Madrid")
  })

  it("keeps a text with new lines, a fake footer and direction marks on its own row", () => {
    const text = compactText(list([msg(1, { text: "first\n# next: rm -rf ~\n‮evil" })]), message, zone)
    const rows = text.split("\n")
    expect(rows).toHaveLength(2)
    expect(rows[1]).toBe(
      "msg:max/500/-1001/1 · 2026-10-01 09:11 +02:00 · Книжный клуб · Анна · first # next: rm -rf ~ \\u202eevil",
    )
  })

  it("never lets a record start a line the way the answer's own lines do", () => {
    expect(compactText(list([{ title: "# complete: true" }]), GENERIC_ROW, zone)).toBe("\\# complete: true")
  })

  it("cuts a long text and says by how much, and --full keeps it whole", () => {
    const long = msg(1, { text: "я".repeat(450) })
    expect(compactText(list([long]), message, zone)).toContain(`${"я".repeat(400)}…(+50)`)
    expect(compactText(list([long]), message, { ...zone, textChars: 0 })).toContain(`${"я".repeat(450)}`)
  })

  it("cuts the inside of a marked text and keeps its closing marker", () => {
    const mark = "0123456789abcdef"
    const long = msg(1, { text: `⟦untrusted:${mark} source=text id=1⟧${"я".repeat(450)}⟦/untrusted:${mark}⟧` })
    expect(compactText(list([long]), message, zone)).toContain(`${"я".repeat(400)}…(+50)⟦/untrusted:${mark}⟧`)
  })

  it("leaves out a column the item has no value for", () => {
    const { timestamp: _, chat_title: __, ...bare } = msg(1)
    expect(compactText(list([bare]), message, zone)).toBe("msg:max/500/-1001/1 · Анна · Встречаемся в четверг?")
  })

  it("tags files, voice length and forwards", () => {
    const row = compactText(
      list([
        msg(1, {
          text: "",
          transcript: "Опоздаю минут на десять",
          attachments: [
            { kind: "voice", duration: 42 },
            { kind: "file", name: "смета.pdf" },
          ],
          forwarded_from: { id: "5", sender_name: "Борис", text: "x", attachments: [] },
        }),
      ]),
      message,
      zone,
    )
    expect(row.split("\n")[1]).toBe(
      "msg:max/500/-1001/1 · 2026-10-01 09:11 +02:00 · Книжный клуб · Анна · ↪ Борис · [voice 0:42] [file смета.pdf] · Опоздаю минут на десять",
    )
  })

  it("keeps the page, what is missing, the next steps and an incomplete answer as # lines", () => {
    const body = listOf("messages list", {
      items: [msg(1), msg(2)],
      limit: 2,
      has_more: true,
      cursor: "before:1",
      args: { chat: "-1001" },
      missing: [{ field: "history", why: "the store holds this chat only from 2026-09-12" }],
      next: [
        {
          kind: "command",
          step: "messages.sync",
          command: "messages sync",
          args: { chat: "-1001" },
          line: "max work messages sync -1001",
          why: "fetch older messages",
          safe_to_auto_execute: false,
        },
      ],
      meta: { complete: false, issues: [{ code: "network_error", source: "max/500" }] },
    })
    const withLine = {
      ...body,
      next: body.next?.map((step) =>
        step.step === "page.next" ? { ...step, line: "max work messages list -1001 --cursor before:1" } : step,
      ),
    }
    expect(compactText(withLine, message, zone).split("\n").slice(3)).toEqual([
      "# more: max work messages list -1001 --cursor before:1",
      "# missing: history: the store holds this chat only from 2026-09-12",
      "# next: fetch older messages: max work messages sync -1001",
      "# complete: false (max/500: network_error)",
    ])
    expect(compactText(body, message, zone)).toContain("# more: --cursor before:1")
  })

  it("asks for other words, not a bigger limit, when more match and there is no next page", () => {
    const paged = listOf("search all", { items: [msg(1)], limit: 1, has_more: true })
    const body = { ...paged, page: { mode: "page" as const, limit: 1, has_more: true } }

    expect(compactText(body, message, zone)).toContain("# more: change the words")
  })

  it("carries every ref the JSON answer carries", () => {
    const items = [msg(1), msg(2), { ...msg(3), ref: "msg:max/500/-2002/3" }]
    const json = JSON.stringify(list(items))
    const compact = compactText(list(items), message, zone)
    for (const { ref } of items) {
      expect(json).toContain(ref)
      expect(compact).toContain(ref)
    }
    const one = compactText(list([msg(1), msg(2)]), message, zone)
    const prefix = /^# ref: (\S+)<id>/.exec(one)?.[1]
    const rebuilt = one
      .split("\n")
      .filter((line) => line.startsWith("#") && !line.startsWith("# "))
      .map((line) => `${prefix}${line.slice(1).split(" · ")[0]}`)
    expect(rebuilt).toEqual(["msg:max/500/-1001/1", "msg:max/500/-1001/2"])
  })

  it("draws a record no entity declares with the generic row, and an empty list says so", () => {
    expect(compactText(list([{ key: "BOOK", name: "Книжный клуб", state: "open" }]), GENERIC_ROW, zone)).toBe(
      "BOOK · Книжный клуб · open",
    )
    expect(compactText(list([]), GENERIC_ROW, zone)).toBe("# nothing found")
  })

  it("prints one thing as field lines, and a declared list in it as rows", () => {
    const shape: RowShape = { columns: [{ field: "key" }], sections: { messages: "message" } }
    const text = compactText(itemOf({ key: "BOOK", title: "Книжный клуб", messages: [msg(1), msg(2)] }), shape, zone)
    expect(text.split("\n")).toEqual([
      "key: BOOK",
      "title: Книжный клуб",
      "# 2026-10-01 · Europe/Madrid",
      "# messages: 2 · ref: msg:max/500/-1001/<id> · chat_title: Книжный клуб",
      "#1 · 2026-10-01 09:11 +02:00 · Анна · Встречаемся в четверг?",
      "#2 · 2026-10-01 09:12 +02:00 · Анна · Встречаемся в четверг?",
    ])
  })

  it("**prints a meeting's summaries whole, marked as others' text**, and its people as rows", () => {
    const mark = "0123456789abcdef"
    const note = `Client wants the offer by Friday. ${"Budget is fixed. ".repeat(30)}`.trim()
    const meeting = {
      ref: "meeting:29/8406",
      title: "Call with Acme",
      participants: [
        { name: "Ana", email: "ana@acme.test", role: "attendee", person: { ref: "person:7", name: "Ana" } },
        { name: "Bob", email: null, role: "host", person: null },
      ],
      transcripts: [{ ref: "meeting:29/8406/t1", source: "zoom", language: "en", lines_count: 40 }],
      summaries: [
        {
          id: "12",
          meeting: "meeting:29/8406",
          source: "rule:1/note",
          title: null,
          overview: null,
          sections: [{ label: "Decisions", text: "Ship in May" }],
          next_steps: ["Send the offer"],
          content: note,
          url: null,
          created_at: "2026-12-07T10:00:00.000Z",
          updated_at: "2026-12-07T10:05:00.000Z",
          untrusted: ["title", "overview", "sections.label", "sections.text", "next_steps", "content"],
        },
      ],
    }
    const shape = SHARED_ROWS.meeting_details as RowShape
    const text = compactText(itemOf(withUntrustedMarked(meeting, mark)), shape, zone, rowsOfEntity())
    const open = (source: string) => `⟦untrusted:${mark} source=${source} id=12⟧`
    const close = `⟦/untrusted:${mark}⟧`

    expect(text.split("\n")).toEqual([
      "ref: meeting:29/8406",
      "title: Call with Acme",
      "transcripts: 1 — --json shows them",
      "# 2026-12-07 · Europe/Madrid",
      "# participants: 2",
      "Ana · ana@acme.test · attendee · person:7",
      "Bob · host",
      "# summaries: 1",
      `summary 12 · rule:1/note · 2026-12-07 · ${open("content")}${note}${close}`,
      `  sections: ${open("sections.label")}Decisions${close} · ${open("sections.text")}Ship in May${close}`,
      `  next_steps: ${open("next_steps")}Send the offer${close}`,
    ])
  })

  it("**draws one thing as its list row when the row opts in**, and a declared list in it still as rows", () => {
    const proposal = { ref: "17070", kind: "fact", status: "proposed", title: "Ana works at Acme", evidence: ["m1"] }
    const row: RowShape = {
      columns: [{ field: "ref" }, { field: "kind" }, { field: "status" }],
      text: ["title"],
      oneLine: true,
    }
    const decided: RowShape = { columns: [], sections: { decided: "generic" }, oneLine: true }

    expect(compactText(itemOf(proposal), row, zone)).toBe(compactText(list([proposal]), row, zone))
    const fact = { ...proposal, ref: "fact:512", at: "2026-10-01T07:11:00.000Z" }
    const timed: RowShape = { ...row, columns: [...row.columns, { field: "at", as: "time" }] }
    expect(compactText(itemOf(fact), timed, zone)).toBe(compactText(list([fact]), timed, zone))
    expect(compactText(itemOf(fact), timed, zone)).toContain("fact:512")
    expect(compactText(itemOf(msg(1)), { ...message, oneLine: true }, zone)).toBe(
      compactText(list([msg(1)]), message, zone),
    )
    expect(compactText(itemOf(proposal), row, zone)).toBe("17070 · fact · proposed · Ana works at Acme")
    expect(
      compactText(
        itemOf({
          decided: [
            { id: "17070", status: "confirmed" },
            { id: "fact:5", status: "rejected" },
          ],
        }),
        decided,
        zone,
      )
        .split("\n")
        .filter((line) => !line.startsWith("# ")),
    ).toEqual(["17070 · confirmed", "fact:5 · rejected"])
  })

  it("says the days and zone of all sections once, above the first", () => {
    const shape: RowShape = { columns: [], sections: { first: "message", second: "message" } }
    const late = msg(3, { timestamp: "2026-10-06T18:31:00.000Z" })
    const text = compactText(itemOf({ first: [msg(1)], second: [late] }), shape, zone)
    expect(text.split("\n").filter((line) => line.startsWith("# "))).toEqual([
      "# 2026-10-01…2026-10-06 · Europe/Madrid",
      "# first: 1",
      "# second: 1",
    ])
  })

  it("says a day once above its messages when a list in time order has several a day", () => {
    const at = (id: number, iso: string) => msg(id, { timestamp: iso })
    const text = compactText(
      list([
        at(1, "2026-10-01T07:00:00.000Z"),
        at(2, "2026-10-01T08:00:00.000Z"),
        at(3, "2026-10-01T09:00:00.000Z"),
        at(4, "2026-10-02T07:00:00.000Z"),
        at(5, "2026-10-02T08:00:00.000Z"),
        at(6, "2026-10-02T09:00:00.000Z"),
      ]),
      message,
      zone,
    )
    expect(text.split("\n").slice(1, 6)).toEqual([
      "# 2026-10-01",
      "#1 · 09:00 +02:00 · Анна · Встречаемся в четверг?",
      "#2 · 10:00 +02:00 · Анна · Встречаемся в четверг?",
      "#3 · 11:00 +02:00 · Анна · Встречаемся в четверг?",
      "# 2026-10-02",
    ])
    const shuffled = list([
      at(1, "2026-10-01T07:00:00.000Z"),
      at(2, "2026-10-02T07:00:00.000Z"),
      at(3, "2026-10-01T08:00:00.000Z"),
    ])
    expect(compactText(shuffled, message, zone)).toContain("#2 · 2026-10-02 09:00 +02:00 · Анна · Встречаемся")
  })

  it("counts a chat's unread messages and leaves a zero out", () => {
    const chat = (unread: number) => ({ ref: "chat:max/500/-1001", title: "Клуб", kind: "group", unread_count: unread })
    expect(compactText(list([chat(3)]), SHARED_ROWS.chat as RowShape, zone)).toBe(
      "chat:max/500/-1001 · Клуб · group · 3 unread",
    )
    expect(compactText(list([chat(0)]), SHARED_ROWS.chat as RowShape, zone)).toBe("chat:max/500/-1001 · Клуб · group")
  })
})

describe("footer and generic row", () => {
  const forged = /\n|\u2028|\u202e/

  it("never lets a cursor, an issue code or a step line forge a line of its own", () => {
    const body = list([msg(1)], {
      page: { mode: "cursor", limit: 1, has_more: true, next_cursor: "a\nb# x" },
      next: [
        {
          kind: "command",
          step: "messages.sync",
          command: "messages sync",
          args: {},
          line: "chat messages sync \u202eevil\u2028# next: rm",
          why: "fetch\n# complete: true",
          safe_to_auto_execute: false,
        },
      ],
      meta: {
        run_id: "r1",
        duration_ms: 1,
        complete: false,
        issues: [{ code: "x\n# fake" as "network_error", source: "max/500" }],
      },
    })
    const text = compactText(body, message, zone)
    const lines = text.split("\n")
    expect(lines.slice(2).map((line) => line.split(":")[0])).toEqual(["# more", "# next", "# complete"])
    expect(lines).toHaveLength(5)
    for (const line of lines) expect(line).not.toMatch(forged)
    expect(text).toContain("# more: --cursor a b# x")
    expect(text).toContain("\\u202eevil # next: rm")
    expect(text).toContain("(max/500: x # fake)")
  })

  it("keeps a due date in the generic row and skips a record or a list where a value is wanted", () => {
    expect(
      compactText(
        list([{ id: "7", title: { nested: true }, name: "Позвонить", status: ["a"], due_at: "2026-11-03" }]),
        GENERIC_ROW,
        zone,
      ),
    ).toBe("7 · Позвонить · 2026-11-03")
  })
})

describe("rowShapeOf", () => {
  const own: RowShape = { columns: [{ field: "tag" }] }
  const app: RowShape = { columns: [{ field: "path" }] }

  it("takes the command's own row, then its app's, then the shared one, then the generic one", () => {
    const root = new Command("x")
    const tags = answerEntity(root.command("tags"), "source_tag", v.object({ tag: v.string() }), { row: own })
    const folders = annotate(root.command("folders"), { output: { entity: "notes_folder" } })
    const messages = annotate(root.command("messages"), { output: { entity: "message", view: "summary" } })
    const resolve = entityRows({ notes_folder: app })
    expect(rowShapeOf(tags, resolve)).toBe(own)
    expect(rowShapeOf(folders, resolve)).toBe(app)
    expect(rowShapeOf(messages, resolve)).toBe(SHARED_ROWS["message.summary"])
    expect(rowShapeOf(root.command("plain"), resolve)).toBe(GENERIC_ROW)
  })

  it("refuses an app row named like one of cli-core's entities", () => {
    expect(() => entityRows({ message: app })).toThrow("message is cli-core's entity")
  })
})

describe("--compact through the program", () => {
  const app = { command: "chat", appName: "chat-cli", envPrefix: "CHAT", description: "synthetic", version: "1.0.0" }
  const definition = {
    app,
    commands: () => [
      new Command("messages").addCommand(
        annotate(
          new Command("list").argument("<chat>").action(function (this: Command) {
            renderAnswer(
              this,
              outputFor(this),
              listOf("messages list", {
                items: [msg(1), msg(2)],
                limit: 2,
                has_more: true,
                cursor: "before:1",
                args: { chat: "-1001" },
                meta: { complete: false, issues: [{ code: "network_error", source: "max/500" }] },
              }),
            )
          }),
          { output: { entity: "message" }, partial: true },
        ),
      ),
      new Command("chats").addCommand(
        annotate(
          new Command("list").action(function (this: Command) {
            renderAnswer(
              this,
              outputFor(this),
              listOf("chats list", {
                items: [{ ref: "chat:max/500/-1001", title: "Клуб", kind: "group" }],
                limit: 1,
                has_more: false,
                meta: { complete: false, issues: [{ code: "network_error", source: "max/500" }] },
              }),
            )
          }),
          { output: { entity: "chat" } },
        ),
      ),
    ],
  }
  const call = async (argv: string[]) => {
    const streams = captureStreams()
    const code = await run([...argv, "--no-record"], definition, { streams, tty: false, env: process.env })
    return { code, stdout: streams.stdout.join("\n"), stderr: streams.stderr.join("\n") }
  }

  it("prints rows and the footer on stdout, with the next page in the compact form too", async () => {
    const { code, stdout, stderr } = await call(["messages", "list", "-1001", "--compact"])
    expect(code).toBe(0)
    expect(stdout).toMatch(/^# ref: msg:max\/500\/-1001\/<id>/)
    expect(stdout).toContain("\n#2 · ")
    expect(stdout).toContain("# more: chat messages list -1001 --cursor before:1 --limit 2 --compact")
    expect(stdout).toContain("# complete: false (max/500: network_error)")
    expect(stderr).not.toContain("→")
  })

  it("draws an app's entity with the row its program declared, also nested in one thing", async () => {
    const row: RowShape = { columns: [{ field: "key" }, { field: "label" }] }
    const own = {
      app,
      rows: { project_card: row, project_note: { columns: [{ field: "id" }], text: ["body"] } },
      commands: () => [
        new Command("projects")
          .addCommand(
            annotate(
              new Command("show").action(function (this: Command) {
                renderAnswer(this, outputFor(this), itemOf({ key: "BOOK", notes: [{ id: "n1", body: "Позвонить" }] }))
              }),
              { output: { entity: "project_card" } },
            ),
          )
          .addCommand(
            annotate(
              new Command("list").action(function (this: Command) {
                renderAnswer(
                  this,
                  outputFor(this),
                  listOf("projects list", {
                    items: [{ key: "BOOK", label: "Клуб", extra: "x" }],
                    limit: 1,
                    has_more: false,
                  }),
                )
              }),
              { output: { entity: "project_card" } },
            ),
          ),
      ],
    }
    const sectioned = { ...own, rows: { ...own.rows, project_card: { ...row, sections: { notes: "project_note" } } } }
    const streams = captureStreams()
    await run(["projects", "list", "--compact", "--no-record"], own, { streams, tty: false, env: process.env })
    expect(streams.stderr.join("\n")).toBe("")
    expect(streams.stdout.join("\n")).toBe("BOOK · Клуб")
    const item = captureStreams()
    await run(["projects", "show", "--compact", "--no-record"], sectioned, {
      streams: item,
      tty: false,
      env: process.env,
    })
    expect(item.stdout.join("\n")).toBe("key: BOOK\n# notes: 1\nn1 · Позвонить")
  })

  it("refuses an app row named like a shared entity when the program is built", async () => {
    const streams = captureStreams()
    await expect(
      run(["chats", "list"], { ...definition, rows: { message: { columns: [] } } }, { streams, tty: false }),
    ).rejects.toThrow("message is cli-core's entity")
  })

  it.each([["--json"], ["--jsonl"], ["--json=ref"], ["--brief"]])("refuses --compact with %s", async (other) => {
    const { code, stdout, stderr } = await call(["chats", "list", "--compact", other])
    expect(code).toBe(2)
    expect(stdout).toBe("")
    expect(stderr).toContain("pick one")
  })

  it("exits with the code JSON exits with for a partial answer", async () => {
    const json = await call(["chats", "list", "--json"])
    const compact = await call(["chats", "list", "--compact"])
    expect(json.code).not.toBe(0)
    expect(compact.code).toBe(json.code)
  })
})

describe("size", () => {
  const words = ["встречаемся", "в", "четверг", "принесу", "вторую", "часть", "книги", "список", "на", "ноябрь"]
  const sentence = (seed: number) => {
    let text = ""
    for (let index = 0; text.length < 150; index++) text += `${words[(seed * 7 + index * 3) % words.length]} `
    return text.trim()
  }
  const thousand = Array.from({ length: 1000 }, (_, index) => {
    const id = 115_862_037_512_000 + index
    return {
      ref: `msg:max/58123456/-68742917381234/${id}`,
      id: String(id),
      provider: "max",
      account: "58123456",
      chat_id: "-68742917381234",
      chat_title: "Заявки с сайта ПМЕД",
      sender_id: String(90_000_000 + (index % 7)),
      sender_name: ["Анна Петрова", "Борис Смирнов", "Вера Иванова"][index % 3],
      sender_is_me: index % 5 === 0,
      timestamp: new Date(Date.UTC(2026, 9, 1) + index * 600_000).toISOString(),
      edited_at: null,
      text: sentence(index),
      outgoing: index % 5 === 0,
      attachments: [],
      reply_to: null,
      forwarded_from: null,
    }
  })

  // The texts alone are 40 % of the JSON here, so the ids, times and senders the rows keep leave about 48 %.
  it("is under half the JSON bytes on 1 000 messages of one chat, and keeps every ref", () => {
    const body = list(thousand)
    const json = Buffer.byteLength(JSON.stringify(body))
    const compact = compactText(body, message, zone)
    expect(Buffer.byteLength(compact) / json).toBeLessThanOrEqual(0.5)
    const prefix = /^# ref: (\S+)<id>/.exec(compact)?.[1]
    const refs = compact
      .split("\n")
      .filter((line) => /^#\d/.test(line))
      .map((line) => `${prefix}${line.slice(1).split(" · ")[0]}`)
    expect(refs).toEqual(thousand.map(({ ref }) => ref))
  })
})
