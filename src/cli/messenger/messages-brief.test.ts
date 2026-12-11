import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { captureStreams } from "@wirecat/cli-base"
import { describe, expect, it } from "vitest"
import { fakeAdapter } from "../../kit/fake.js"
import { contractSeed } from "../../kit/seed.js"
import { run } from "../program.js"
import { settingsFor } from "../settings.js"
import type { Messenger } from "./context.js"
import { messagesCommand } from "./messages-command.js"

const app = { command: "chat", appName: "chat-cli", envPrefix: "CHAT", description: "test", version: "1" }

const seeded = () => {
  const seed = contractSeed()
  const chat = seed.chats[0]?.id ?? ""
  const [question, answer] = seed.messages.filter((one) => one.chatId === chat).slice(-2)
  if (!question || !answer) throw new Error("the seed has no busy chat")
  Object.assign(answer, {
    editedAt: answer.timestamp,
    replyTo: {
      id: question.id,
      senderId: question.senderId,
      senderName: question.senderName,
      timestamp: question.timestamp,
      text: question.text,
      attachments: [],
      outgoing: question.outgoing,
    },
    reactions: [{ emoji: "👍", count: 2 }],
    attachments: [{ kind: "file", name: "portfolio.pdf", mime: "application/pdf", size: 52_000 }],
    providerMetadata: { graph: { views: 120 } },
  })
  return { seed, chat, answer }
}

const list = async (...flags: string[]) => {
  const { seed, chat, answer } = seeded()
  const root = mkdtempSync(join(tmpdir(), "brief-"))
  const messenger: Messenger = {
    app,
    provider: "chat",
    resolveSettings: settingsFor(app).resolveSettings,
    chatArgument: "a chat",
    connect: async () => fakeAdapter(seed),
  }
  const streams = captureStreams()
  const env = { CHAT_PROFILE: "default", CHAT_STATE_DIR: join(root, "state"), CHAT_CONFIG_DIR: join(root, "config") }
  const code = await run(
    ["messages", "list", chat, ...flags],
    { app, commands: () => [messagesCommand(messenger)] },
    { streams, tty: false, env },
  )
  expect(code).toBe(0)
  const items = JSON.parse(streams.stdout.join("")).items as Record<string, unknown>[]
  return items.find((one) => one.id === answer.id) ?? {}
}

describe("messages list --brief in a pipe", () => {
  it("keeps the text, the sender, the reply and the attachment's name, and drops the provider's fields", async () => {
    const brief = await list("--brief")
    expect(Object.keys(brief).sort()).toEqual(
      ["attachments", "id", "ref", "reply_to", "sender_id", "sender_is_me", "sender_name", "text", "timestamp"].sort(),
    )
    expect(brief.sender_is_me).toBe(true)
    expect(brief.attachments).toEqual([{ kind: "file", name: "portfolio.pdf" }])
    expect(Object.keys(brief.reply_to as object).sort()).toEqual(["id", "sender_id", "sender_name", "text"])
  })

  it("leaves the default answer whole", async () => {
    const whole = await list()
    expect(whole).toMatchObject({ provider: "chat", edited_at: expect.any(String), reactions: expect.any(Array) })
    expect(whole.provider_metadata).toEqual({ graph: { views: 120 } })
  })
})
