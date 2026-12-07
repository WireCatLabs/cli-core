import { mkdirSync, mkdtempSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import { captureStreams } from "@wirecat/cli-base"
import { memoryKeyring } from "@wirecat/cli-base/testing"
import * as v from "valibot"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { Chat, Message } from "../../domain/models.js"
import type { TextModel } from "../../embeddings/models.js"
import { ENTITIES } from "../../entities/index.js"
import type { MessengerAdapter } from "../../ports/messenger.js"
import { run } from "../program.js"
import { settingsFor } from "../settings.js"
import type { Messenger } from "./context.js"
import { conversationsCommand } from "./conversations-command.js"
import { messagesCommand } from "./messages-command.js"
import { meaningAnswer } from "./sync-meaning.js"

const tiny: TextModel = {
  id: "e5-small",
  title: "the tiny fixture under the default model's name",
  languages: "test",
  licence: "none",
  dims: 4,
  maxTokens: 64,
  chunksPerSecond: 1,
  pooling: "mean",
  prefix: { query: "", passage: "" },
  onnx: "onnx/model.onnx",
  files: [{ name: "onnx/model.onnx", url: "", sha256: "", bytes: 318 }],
}

vi.mock("../../embeddings/models.js", async (original) => {
  const real = await original<typeof import("../../embeddings/models.js")>()
  return { ...real, textModel: (id: string) => (id === "e5-small" ? tiny : real.textModel(id)) }
})

const app = {
  command: "chat",
  appName: "chat-cli",
  envPrefix: "CHAT",
  description: "A test messenger",
  version: "1.0.0",
}

const group: Chat = {
  id: "7",
  title: "Harbour crew",
  kind: "group",
  unreadCount: 0,
  lastMessageAt: "2026-11-20T09:30:00.000Z",
  participantsCount: 4,
}

// More messages than one embedding batch (8), so the step goes on past its first batch.
const LINES = [
  "Did the breakwater survey come back?",
  "Yes, the divers sent it last night",
  "Any cracks on the north side?",
  "Two small ones near the quay",
  "Can the crane crew look at them this week?",
  "Thursday at the earliest",
  "Fine, book the pontoon for Thursday",
  "Booked, and the ferry timetable is updated",
  "The harbour master wants the report by Friday",
  "I will send it after lunch",
  "Thanks, the cat on the pier says hello",
  "Ha, give the kitten some fish",
]

const messages: Message[] = LINES.map((text, index) => ({
  id: String(index + 1),
  chatId: "7",
  senderId: index % 2 ? "9" : "8",
  senderName: index % 2 ? "Marco" : "Lena",
  timestamp: `2026-11-20T09:${String(10 + index)}:00.000Z`,
  editedAt: null,
  text,
  outgoing: false,
  attachments: [],
  replyTo: null,
  forwardedFrom: null,
  reactions: null,
}))

const adapter: MessengerAdapter = {
  self: () => "500",
  me: async () => ({ id: "500", name: "Owner", username: null }),
  chats: async () => ({ items: [group], hasMore: false }),
  history: async () => ({ items: [...messages].reverse(), hasMore: false }),
  resolve: async () => group,
  chat: async () => ({ ...group, members: [] }),
  send: async () => ({ message: messages[0] as Message, sendId: "1" }),
  logout: async () => {},
  close: async () => {},
}

let root = ""
let env: NodeJS.ProcessEnv = {}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "sync-meaning-"))
  env = {
    CHAT_PROFILE: "default",
    CHAT_STATE_DIR: join(root, "state"),
    CHAT_CONFIG_DIR: join(root, "config"),
    MESSAGING_STORE: join(root, "m.db"),
    WIRECAT_STATE_DIR: join(root, "cache"),
  }
  vi.stubEnv("WIRECAT_STATE_DIR", join(root, "cache"))
})
afterEach(() => {
  vi.unstubAllEnvs()
})

const download = () => {
  mkdirSync(join(root, "cache", "models", "text"), { recursive: true })
  symlinkSync(
    fileURLToPath(new URL("../../embeddings/fixtures/tiny", import.meta.url)),
    join(root, "cache", "models", "text", "e5-small"),
  )
}

const keyring = memoryKeyring()
const messenger: Messenger = {
  app,
  provider: "chat",
  resolveSettings: settingsFor(app).resolveSettings,
  connect: async () => adapter,
  chatArgument: "a chat",
}

const cli = async (args: string[], entity: keyof typeof ENTITIES) => {
  const streams = captureStreams()
  const code = await run(
    [...args, "--json"],
    { app, commands: () => [messagesCommand(messenger), conversationsCommand(messenger)] },
    { streams, tty: false, env, keyring },
  )
  expect(code, streams.stderr.join("\n")).toBe(0)
  const answer = JSON.parse(streams.stdout[0] ?? "null")
  v.parse(ENTITIES[entity], answer.item)
  return {
    item: answer.item,
    meta: answer.meta,
    missing: answer.missing,
    next: answer.next,
    stderr: streams.stderr.join("\n"),
  }
}

const sync = (...extra: string[]) => cli(["messages", "sync", "--all", ...extra], "message_sync")

/** Messages with a vector of their own, and passages saved more than once: the second must stay 0. */
const vectors = () => {
  const db = new DatabaseSync(String(env.MESSAGING_STORE), { readOnly: true })
  try {
    return db
      .prepare(
        `SELECT
          (SELECT count(*) FROM messages m WHERE EXISTS (SELECT 1 FROM chunks k JOIN embeddings e
            ON e.content_hash = k.content_hash WHERE k.chunkable_type = 'message' AND k.chunkable_id = m.id))
            AS messages,
          (SELECT count(*) FROM embeddings) AS rows,
          (SELECT count(*) - count(DISTINCT content_hash || ':' || model) FROM embeddings) AS twice`,
      )
      .get() as { messages: number; rows: number; twice: number }
  } finally {
    db.close()
  }
}

it("a plain messages sync builds and embeds what it fetched, and the next sync embeds nothing again", async () => {
  download()
  const first = await sync()
  expect(first.item.meaning).toMatchObject({
    model: "e5-small",
    model_available: true,
    built: 1,
    messages_embedded: LINES.length,
    messages_left: 0,
    chats_left: 0,
  })
  expect(first.item.meaning.chunks_embedded).toBeGreaterThan(0)
  expect(first.meta?.complete).not.toBe(false)
  const after = vectors()
  expect(after).toMatchObject({ messages: LINES.length, twice: 0 })
  expect(after.rows).toBe(first.item.meaning.chunks_embedded + first.item.meaning.messages_embedded)

  const second = await sync()
  expect(second.item.meaning).toMatchObject({ chunks_embedded: 0, messages_embedded: 0, messages_left: 0 })
  expect(vectors()).toEqual(after)
})

it("without a downloaded model it still builds, says how to get the model, and the sync succeeds", async () => {
  const { item, stderr } = await sync()
  expect(item.meaning).toMatchObject({ model_available: false, built: 1, messages_embedded: 0 })
  expect(item.meaning.skipped).toMatch(/models download \S+/)
  expect(stderr).toContain("not embedded for search by meaning")
})

it("a rebuild that leaves messages without a vector answers incomplete until a later run embeds the last", async () => {
  download()
  await sync("--no-catch-up")
  const rebuild = () => cli(["conversations", "rebuild", "--max-chunks", "3"], "conversation_preparation")
  const cut = await rebuild()
  expect(cut.item.messages.left).toBeGreaterThan(0)
  expect(cut.meta).toMatchObject({ complete: false })
  expect(cut.missing).toContainEqual(expect.objectContaining({ field: "messages", step: "conversations.rebuild" }))
  expect(cut.next).toContainEqual(expect.objectContaining({ step: "conversations.rebuild", args: { max_chunks: 3 } }))

  let last = cut
  for (let run = 0; run < 10 && last.meta?.complete === false; run++) last = await rebuild()
  expect(last.meta?.complete).not.toBe(false)
  expect(last.item.messages?.left ?? 0).toBe(0)
  expect(vectors()).toMatchObject({ messages: LINES.length, twice: 0 })
})

it("a sync's answer with messages left is incomplete and runs the same sync next; a missing model only names it", () => {
  const meaning = { model: "e5-small", modelAvailable: true, built: 1, chunksEmbedded: 2, messagesEmbedded: 3 }
  expect(meaningAnswer({ ...meaning, messagesLeft: 9, chatsLeft: 0 }, { chat: "7" })).toMatchObject({
    incomplete: true,
    next: [{ step: "messages.sync-again", args: { chat: "7" } }],
    missing: [{ field: "meaning", step: "messages.sync-again" }],
  })
  const absent = { ...meaning, modelAvailable: false, messagesLeft: 0, chatsLeft: 0, skipped: "not downloaded" }
  expect(meaningAnswer(absent, { all: true })).toMatchObject({
    incomplete: false,
    next: [{ step: "models.download", args: { model: "e5-small" } }],
    missing: [{ step: "models.download" }],
  })
})

it("--no-catch-up leaves the conversations and vectors to a later step", async () => {
  download()
  const { item } = await sync("--no-catch-up")
  expect(item.meaning).toBeUndefined()
  expect(vectors().rows).toBe(0)
})
