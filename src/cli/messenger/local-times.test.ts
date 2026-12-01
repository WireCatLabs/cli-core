import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { captureStreams } from "@wirecat/cli-base"
import { listEnvelopeSchema } from "@wirecat/cli-base/standards"
import * as v from "valibot"
import { afterEach, expect, it, vi } from "vitest"
import type { Chat, Message } from "../../domain/models.js"
import { ENTITIES } from "../../entities/index.js"
import type { MessengerAdapter } from "../../ports/messenger.js"
import { openStore } from "../../store/store.js"
import { run } from "../program.js"
import { settingsFor } from "../settings.js"
import type { Messenger } from "./context.js"
import { conversationsCommand } from "./conversations-command.js"
import { messagesCommand } from "./messages-command.js"

const app = { command: "chat", appName: "chat-cli", envPrefix: "CHAT", description: "synthetic", version: "1.0.0" }
const REF = "msg:chat/500/7/1"
const chat: Chat = {
  id: "7",
  title: "Book club",
  kind: "group",
  unreadCount: 0,
  lastMessageAt: "2026-01-14T23:30:00.000Z",
  participantsCount: 4,
}
// 23:30 UTC on 14 January is 00:30 on the 15th in Madrid: an agent reading UTC named the wrong day.
const message: Message = {
  id: "1",
  chatId: "7",
  senderId: "9",
  senderName: "Kai Sample",
  timestamp: "2026-01-14T23:30:00.000Z",
  editedAt: null,
  text: "Lanternfold synthetic",
  outgoing: false,
  attachments: [],
  replyTo: null,
  forwardedFrom: null,
  reactions: null,
}
const fake = {
  self: () => "500",
  me: async () => ({ id: "500", name: "Owner", username: null }),
  chats: async () => ({ items: [chat], hasMore: false }),
  history: async () => ({ items: [message], hasMore: false }),
  resolve: async () => chat,
  close: async () => {},
} as unknown as MessengerAdapter

afterEach(() => {
  vi.unstubAllEnvs()
})

const setUp = async (zone: string) => {
  vi.stubEnv("TZ", zone)
  const root = mkdtempSync(join(tmpdir(), "local-times-"))
  const env = { CHAT_PROFILE: "default", CHAT_STATE_DIR: join(root, "state"), MESSAGING_STORE: join(root, "m.db") }
  const messenger: Messenger = {
    app,
    provider: "chat",
    resolveSettings: settingsFor(app).resolveSettings,
    connect: async () => fake,
    chatArgument: "a chat",
  }
  const call = async (tty: boolean, argv: string[]) => {
    const streams = captureStreams()
    const code = await run(
      argv,
      { app, commands: () => [messagesCommand(messenger), conversationsCommand(messenger)] },
      { streams, tty, env },
    )
    expect(streams.stderr.join("\n"), argv.join(" ")).not.toMatch(/error/i)
    expect(code).toBe(0)
    return streams.stdout.join("\n")
  }
  const chatCli = (...argv: string[]) => call(false, argv)
  await chatCli("messages", "list", "7", "--json")
  return { chatCli, person: (...argv: string[]) => call(true, argv), store: env.MESSAGING_STORE }
}

it("keeps each UTC time in JSON and adds the local one beside it, the next day after local midnight", async () => {
  const { chatCli } = await setUp("Europe/Madrid")
  const listed = JSON.parse(await chatCli("messages", "list", "7", "--json"))
  expect(listed.items[0]).toMatchObject({
    timestamp: "2026-01-14T23:30:00.000Z",
    timestamp_local: "2026-01-15T00:30:00.000+01:00",
  })
  expect(listed.meta.timezone).toBe("Europe/Madrid")
  expect(v.safeParse(listEnvelopeSchema(ENTITIES.message as v.GenericSchema), listed).issues).toBeUndefined()
  const picked = JSON.parse(await chatCli("messages", "list", "7", "--json=ref,timestamp_local"))
  expect(picked.items).toEqual([{ ref: REF, timestamp_local: "2026-01-15T00:30:00.000+01:00" }])
})

it.each([
  ["Europe/Madrid", "2026-01-15 00:30 +01:00"],
  ["Asia/Vladivostok", "2026-01-15 09:30 +10:00"],
  ["America/Los_Angeles", "2026-01-14 15:30 -08:00"],
])("shows a person each time in %s with its offset", async (zone, local) => {
  const { person, store } = await setUp(zone)
  expect(await person("conversations", "batches", "show", "--chat", "7")).toContain(`1  ${local}  Kai Sample`)
  const opened = await openStore({ path: store })
  const summaries = await opened.refs.summaries([REF])
  await opened.close()
  expect(summaries.get(REF)?.title).toBe(`Kai Sample · ${local}`)
})
