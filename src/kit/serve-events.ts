import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { MessageEvent, MessageHit } from "../domain/models.js"
import type { AccountKey } from "../store/index.js"
import { openStore } from "../store/index.js"
import { contractSeed, type IdMaker, type Seed, wordIds } from "./seed.js"

/** What the cases push: every messenger with a `serve` receives these three. */
export type ServeEvent = Extract<MessageEvent, { event: "message" | "edit" | "delete" }>

export interface RunningServe {
  account: AccountKey
  /** Pushes the event as the service sends it, and resolves once `serve` has received or acknowledged it. */
  deliver(event: ServeEvent): void | Promise<void>
  /** Stops `serve` as its own stop command does, and resolves once it has ended. */
  stop(): Promise<void>
}

export interface ServeEventOptions {
  /**
   * Starts the CLI's real `serve` over its fake service, with no `watch` attached, and resolves once it listens. The
   * fake holds the seed's chats and people, and `env` names a store of the case's own. A case may start it twice.
   */
  start(at: { env: NodeJS.ProcessEnv & { MESSAGING_STORE: string }; seed: Seed }): Promise<RunningServe>
  ids?: IdMaker
  /** How long a message may take to reach the store while `serve` runs. */
  waitMs?: number
}

export interface ServeEventCase {
  name: string
  run(): Promise<void>
}

/** Past the seed's own messages, so no id is taken. */
const PUSHED = 101

/**
 * What `serve` promises: a message, an edit and a deletion it receives are in the store, whoever else listens, and an
 * old copy pushed again undoes nothing (max-cli#1089), nor does a message its own deletion overtook. It drives `serve`
 * and not the adapter, because a `serve` of the CLI's own can pass every adapter case and still save nothing. Each case
 * but the first stops `serve` and then reads the store, so what was received before the stop must be saved too. Run it as
 * `for (const { name, run } of serveEventCases(…)) it(name, run)`.
 *
 * @experimental
 */
export const serveEventCases = ({ start, ids = wordIds, waitMs = 5_000 }: ServeEventOptions): ServeEventCase[] => {
  const seed = contractSeed({ ids })
  const chat = seed.chats.find((one) => one.id === seed.busy)
  const sender = seed.people.find((one) => one.id === seed.person)
  assert.ok(chat && sender)
  const at = Date.parse(chat.lastMessageAt ?? "") + 60_000
  const pushed = (n: number, text: string): MessageHit => ({
    id: ids("message", PUSHED + n, new Date(at + n * 60_000)),
    chatId: chat.id,
    chatTitle: chat.title,
    senderId: sender.id,
    senderName: sender.name,
    timestamp: new Date(at + n * 60_000).toISOString(),
    editedAt: null,
    text,
    outgoing: false,
    attachments: [],
    replyTo: null,
    forwardedFrom: null,
    reactions: null,
  })
  const first = pushed(0, "first words")
  const create: ServeEvent = { event: "message", message: first }
  const edit: ServeEvent = {
    event: "edit",
    message: { ...first, text: "second words", editedAt: new Date(at + 5_000).toISOString() },
  }
  const remove: ServeEvent = { event: "delete", chatId: chat.id, chatTitle: chat.title, messageId: first.id }
  const last = pushed(1, "the last one")

  type Env = Parameters<ServeEventOptions["start"]>[0]["env"]
  const inStore = async (work: (env: Env) => Promise<void>) => {
    const root = mkdtempSync(join(tmpdir(), "serve-events-"))
    try {
      await work({ ...process.env, MESSAGING_STORE: join(root, "messages.db") })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
  const textsOf = async (env: Env, account: AccountKey) => {
    const store = await openStore({ path: env.MESSAGING_STORE })
    try {
      const { items } = await store.messages.messages(account, chat.id, { limit: 100 })
      return items.filter(({ id }) => id === first.id || id === last.id).map(({ text }) => text)
    } finally {
      await store.close()
    }
  }
  const session = async (env: Env, events: ServeEvent[]) => {
    const serve = await start({ env, seed })
    try {
      for (const event of events) await serve.deliver(event)
    } finally {
      await serve.stop()
    }
    return textsOf(env, serve.account)
  }

  /** `last` comes after the rest, so a `serve` that saves nothing cannot pass a case about a missing message. */
  const leaves = (name: string, sessions: ServeEvent[][], texts: string[]): ServeEventCase => ({
    name,
    run: () =>
      inStore(async (env) => {
        let held: string[] = []
        for (const events of sessions) held = await session(env, [...events, { event: "message", message: last }])
        assert.deepEqual(held, [...texts, last.text])
      }),
  })

  return [
    {
      name: "serve saves a message while it runs, with no watch attached",
      run: () =>
        inStore(async (env) => {
          const serve = await start({ env, seed })
          try {
            await serve.deliver(create)
            const until = Date.now() + waitMs
            let held = await textsOf(env, serve.account)
            while (held.length === 0 && Date.now() < until) {
              await new Promise((resolve) => setTimeout(resolve, 20))
              held = await textsOf(env, serve.account)
            }
            assert.deepEqual(held, [first.text], `the message was not in the store within ${waitMs}ms`)
          } finally {
            await serve.stop()
          }
        }),
    },
    leaves("an edit serve receives replaces the text of the same message", [[create, edit]], ["second words"]),
    leaves("a deletion serve receives takes the message out of the store's answers", [[create, edit, remove]], []),
    leaves("an old copy pushed again does not undo an edit", [[create, edit, create]], ["second words"]),
    leaves("an old copy pushed again does not bring a deleted message back", [[create, remove, create]], []),
    leaves("a deletion received before its message keeps the late copy out", [[remove, create]], []),
    leaves(
      "everything pushed again after a restart changes nothing",
      [
        [create, edit, remove],
        [create, edit, remove],
      ],
      [],
    ),
  ]
}
