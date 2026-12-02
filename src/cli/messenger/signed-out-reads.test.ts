import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CliError, captureStreams } from "@wirecat/cli-base"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { Chat, Message } from "../../domain/models.js"
import { openStore } from "../../store/store.js"
import { run } from "../program.js"
import { settingsFor } from "../settings.js"
import { rememberAccount } from "./accounts.js"
import { chatsCommand } from "./chats-command.js"
import type { Messenger, ProfileState } from "./context.js"
import { messagesCommand } from "./messages-command.js"

const app = { command: "chat", appName: "chat-cli", envPrefix: "CHAT", description: "Test", version: "1.0.0" }
const account = { provider: "chat", account: "500" }
const CHAT = "42"

const chat: Chat = {
  id: CHAT,
  title: "Book club",
  kind: "group",
  unreadCount: 0,
  lastMessageAt: "2026-10-19T10:01:00.000Z",
  participantsCount: 3,
}
const message: Message = {
  id: "1",
  chatId: CHAT,
  senderId: "500",
  senderName: "Me",
  timestamp: "2026-10-19T10:01:00.000Z",
  editedAt: null,
  text: "kept from the last sync",
  outgoing: true,
  attachments: [],
  replyTo: null,
  forwardedFrom: null,
  reactions: null,
}

let env: Record<string, string>
const connect = vi.fn<Messenger["connect"]>()

beforeEach(async () => {
  const root = mkdtempSync(join(tmpdir(), "signed-out-reads-"))
  env = {
    CHAT_CONFIG_DIR: join(root, "config"),
    CHAT_STATE_DIR: join(root, "state"),
    MESSAGING_STORE: join(root, "messages.db"),
  }
  mkdirSync(env.CHAT_CONFIG_DIR as string)
  writeFileSync(join(env.CHAT_CONFIG_DIR as string, "config.json"), JSON.stringify({ profiles: { alpha: {} } }))
  rememberAccount(app, "alpha", "500", env)
  const store = await openStore({ path: env.MESSAGING_STORE as string })
  await store.chats.saveChats(account, [chat])
  await store.messages.saveMessages(account, CHAT, [message], { via: "history" })
  await store.close()
  connect.mockReset()
})

const invoke = async (state: ProfileState | undefined, argv: string[]) => {
  const messenger: Messenger = {
    app,
    provider: "chat",
    connect,
    resolveSettings: settingsFor(app).resolveSettings,
    chatArgument: "a chat",
    ...(state ? { profileState: () => state } : {}),
  }
  const streams = captureStreams()
  const code = await run(
    ["alpha", ...argv, "--json", "--no-record"],
    { app, commands: () => [messagesCommand(messenger), chatsCommand(messenger)] },
    { env, streams, tty: false },
  )
  const out = streams.stdout.join("")
  return { code, out: out ? JSON.parse(out) : undefined, stderr: streams.stderr.join("\n") }
}

const NO_SESSION = new CliError("authentication_error", 'no session for profile "alpha" — run `chat alpha setup`')

describe("a read with no session", () => {
  it("answers `messages list` from the store and says so", async () => {
    connect.mockRejectedValue(NO_SESSION)

    const result = await invoke("signed-out", ["messages", "list", CHAT])

    expect(result.code).toBe(0)
    expect(result.out.items.map((one: { text: string }) => one.text)).toEqual(["kept from the last sync"])
    expect(result.stderr).toContain("not signed in — answering from the local store only, as with --offline")
    expect(connect).toHaveBeenCalledTimes(1)
  })

  it("answers `chats list` from the store", async () => {
    connect.mockRejectedValue(NO_SESSION)

    const result = await invoke("signed-out", ["chats", "list"])

    expect(result.code).toBe(0)
    expect(result.out.items.map((one: { title: string }) => one.title)).toEqual(["Book club"])
  })

  it("keeps a network failure when the profile looks signed out", async () => {
    connect.mockRejectedValue(new CliError("network_error", "the messenger did not answer"))

    const result = await invoke("signed-out", ["messages", "list", CHAT])

    expect(JSON.parse(result.stderr).error.code).toBe("network_error")
    expect(result.stderr).not.toContain("answering from the local store")
  })

  it("still connects for a command the store cannot answer", async () => {
    connect.mockRejectedValue(NO_SESSION)

    const result = await invoke("signed-out", ["chats", "inspect", "https://example.com/join"])

    expect(connect).toHaveBeenCalled()
    expect(result.stderr).not.toContain("answering from the local store")
  })
})

describe("a read with a session that fails", () => {
  it("keeps a network failure as it is", async () => {
    connect.mockRejectedValue(new CliError("network_error", "the messenger did not answer"))

    const result = await invoke("signed-in", ["messages", "list", CHAT])

    expect(connect).toHaveBeenCalled()
    expect(JSON.parse(result.stderr).error).toMatchObject({
      code: "network_error",
      message: "the messenger did not answer",
    })
  })

  it.each([
    ["signed-in", "signed-in"],
    ["no profileState", undefined],
  ] as const)("names --offline in a sign-in failure (%s)", async (_, state) => {
    connect.mockRejectedValue(
      new CliError("authentication_error", "the saved login is gone", { reason: "session.missing" }),
    )

    const result = await invoke(state, ["messages", "list", CHAT])

    expect(JSON.parse(result.stderr).error).toMatchObject({
      code: "authentication_error",
      message: "the saved login is gone; to read what this computer already holds, add --offline",
      reason: "session.missing",
    })
  })
})
