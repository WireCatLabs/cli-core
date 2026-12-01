import { createHash } from "node:crypto"
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { captureStreams } from "@wirecat/cli-base"
import { metaOf } from "@wirecat/cli-base/commands"
import type { Command } from "commander"
import { beforeAll, expect, it } from "vitest"
import type { Message } from "../../domain/models.js"
import { openFile } from "../../store/open.js"
import { openStore } from "../../store/store.js"
import { readsAsIs, rollBackTo } from "../../testing/older-store.js"
import { app, sharedProgram } from "../../testing/shared-program.js"
import { createProgram, run } from "../program.js"
import { rememberAccount } from "./accounts.js"

const root = mkdtempSync(join(tmpdir(), "messenger-read-as-is-"))
const env = {
  ...process.env,
  CHAT_PROFILE: "default",
  CHAT_STATE_DIR: join(root, "state"),
  CHAT_CONFIG_DIR: join(root, "config"),
  MESSAGING_STORE: join(root, "m.db"),
  NO_COLOR: "1",
}
const file = env.MESSAGING_STORE
const pristine = `${file}.pristine`
const account = { provider: "chat", account: "500" }

const said = (id: string, text: string): Message => ({
  id,
  chatId: "7",
  senderId: "9",
  senderName: "Ana",
  timestamp: new Date(Date.now() - Number(id) * 600_000).toISOString(),
  editedAt: null,
  text,
  outgoing: false,
  attachments: [],
  replyTo: null,
  forwardedFrom: null,
  reactions: null,
})

const call = async (argv: string[]) => {
  const streams = captureStreams()
  const code = await run([...argv, "--json"], sharedProgram, { streams, tty: false, env })
  return { code, stdout: streams.stdout.join(""), stderr: streams.stderr.join("") }
}

const restore = () => {
  for (const extra of ["-wal", "-shm"]) rmSync(`${file}${extra}`, { force: true })
  copyFileSync(pristine, file)
}

const hash = () => createHash("sha256").update(readFileSync(file)).digest("hex")

const version = async () => {
  const database = await openFile(file)
  try {
    return (database.prepare("SELECT max(version) AS version FROM schema_migrations").get() as { version: number })
      .version
  } finally {
    database.close()
  }
}

let task = ""

beforeAll(async () => {
  rememberAccount(app, "default", "500", env)
  const store = await openStore({ path: file })
  await store.chats.saveChats(account, [
    { id: "7", title: "Ana", kind: "dialog", unreadCount: 0, lastMessageAt: null, participantsCount: null },
  ])
  await store.messages.saveMessages(
    account,
    "7",
    [said("1", "I'll send the invoice tomorrow"), said("2", "who has the keys?")],
    { via: "test" },
  )
  await store.close()
  const added = await call(["tasks", "add", "msg:chat/500/7/1", "--type", "promise", "--category", "money"])
  expect(added.code, added.stderr).toBe(0)
  task = JSON.parse(added.stdout).item.id
  const built = await call(["conversations", "links", "rebuild", "--chat", "7"])
  expect(built.code, built.stderr).toBe(0)
  const database = await openFile(file)
  rollBackTo(database, readsAsIs() + 1)
  database.exec("PRAGMA journal_mode=DELETE")
  database.close()
  copyFileSync(file, pristine)
})

const READS: (string | (() => string))[][] = [
  ["tasks", "list"],
  ["tasks", "show", () => task],
  ["tasks", "related", () => task],
  ["tasks", "categories"],
  ["tasks", "agenda"],
  ["tasks", "status"],
  ["tasks", "review", "Ana"],
  ["tasks", "duplicates", "list"],
  ["stats", "tasks", "show"],
  ["stats", "messages", "waiting"],
  ["stats", "messages", "responses"],
  ["tags", "list"],
  ["store", "status"],
  ["store", "chats", "status"],
  ["store", "check"],
  ["config", "show"],
  ["conversations", "list", "Ana"],
  ["conversations", "status"],
  ["mentions", "list"],
  ["mentions", "domains"],
  ["messages", "links", "Ana", "2"],
  ["messages", "evidence", "Ana"],
  ["searches", "list"],
  ["searches", "history"],
  ["contacts", "notes", "list", "Ana"],
  ["chats", "tracking", "list"],
  ["search", "notes", "invoice"],
  ["chats", "members", "history", "Ana"],
  ["chats", "tracking", "show", "Ana"],
  ["conversations", "consents", "list"],
  ["mentions", "places"],
  ["stats", "messages", "counters", "show", "--chat", "Ana"],
  ["store", "gaps", "show", "Ana"],
  ["replies", "test"],
]

it.each(READS.map((words) => [words.map((word) => (typeof word === "string" ? word : "<id>")).join(" "), words]))(
  "%s answers and leaves a store it reads as it is unchanged, byte for byte",
  async (_, words) => {
    restore()
    const before = hash()
    const answered = await call(words.map((word) => (typeof word === "string" ? word : word())))
    expect(answered.code, answered.stderr).toBe(0)
    expect(await version()).toBe(readsAsIs())
    expect(hash()).toBe(before)
  },
)

const localReads = (command: Command, path: string[] = []): { path: string[]; args: string[] }[] =>
  command.commands.flatMap((child) => {
    const at = [...path, child.name()]
    if (child.commands.length > 0) return localReads(child, at)
    const effects = metaOf(child).effects
    if (effects?.local !== "read" || effects.remote !== "none") return []
    return [{ path: at, args: child.registeredArguments.filter((one) => one.required).map(() => "x") }]
  })

// With made-up arguments most of these refuse, which is fine; a write refused by the read-only store is not.
it("every other local read leaves a store it reads as it is unchanged", async () => {
  const changed: string[] = []
  for (const { path, args } of localReads(createProgram(sharedProgram))) {
    restore()
    const before = hash()
    const { stderr } = await call([...path, ...args])
    if (/readonly database|SQLITE_READONLY/i.test(stderr)) changed.push(`${path.join(" ")}: ${stderr}`)
    if ((await version()) !== readsAsIs() || hash() !== before) changed.push(path.join(" "))
  }
  expect(changed).toEqual([])
}, 120_000)
