import { timezoneOf } from "@wirecat/cli-base/query"
import { chunkHash } from "../conversations/chunks.js"
import type { Id } from "../domain/models.js"
import { isImportedProvider } from "../domain/providers.js"
import type { Embedder } from "../embeddings/embed.js"
import type { AccountKey, MessageStore } from "../store/store.js"
import { localModel, type NotesEmbedded, type NotesEmbedOptions, stopsAt, withLocal } from "./notes-search.js"

/** Messages read per page while looking for those without a current vector. */
const MESSAGE_PAGE = 5_000

/** Messages one local batch embeds: one short transaction writes each. Many, so some share a token count. */
const PER_BATCH = 128

export interface MessageVector {
  messagePk: number
  /** What is embedded: the message's text under its chat, sender and day. */
  text: string
  /** The message's own text, which its chunk spans. */
  length: number
  hash: string
  occurredAt: number
}

// A new Intl.DateTimeFormat per message cost about 5 s and 2 GB per 100k messages on every sync's scan.
const dayFormats = new Map<string, Intl.DateTimeFormat>()

const dayFormat = (zone: string): Intl.DateTimeFormat => {
  let format = dayFormats.get(zone)
  if (!format) {
    format = new Intl.DateTimeFormat("en-CA", { timeZone: zone })
    dayFormats.set(zone, format)
  }
  return format
}

/**
 * A message as it is embedded: its chat title, sender and local day above its text. A short reply («уйдёт в 9:40»)
 * says what it is about only through where it was said, so a question naming the chat or the month finds it by meaning.
 * A renamed chat or sender changes the hash, and the message is embedded again.
 */
export const messagePassage = (
  {
    text,
    chatTitle,
    senderName,
    sentAt,
  }: { text: string; chatTitle: string | null; senderName: string | null; sentAt: number },
  zone: string,
): string => {
  const day = dayFormat(zone).format(sentAt)
  const head = [chatTitle?.trim(), senderName?.trim(), day].filter(Boolean).join(" · ")
  return `${head}\n${text}`
}

/**
 * How often every message is compared with its vector. A renamed chat or sender, or another time zone, changes the
 * passages of messages that did not change themselves; between these checks only messages with no vector or with
 * edited text are read, so a run over a large archive reads what changed, not the archive.
 */
export const CHECK_EVERY_MS = 24 * 3_600_000

/**
 * The messages of the account, or of one chat, whose own vector is missing or older than their text: at most
 * `budget` of them in hand, and how many more there are. Gone messages lose their chunks first. When `stop` says so
 * between pages, the scan ends `cut`: the rest of the account is not looked at, so `beyond` undercounts.
 */
export const messagesWithoutVector = async (
  store: MessageStore,
  account: AccountKey,
  {
    chatId,
    model,
    budget,
    check,
    stop,
    now = Date.now(),
  }: { chatId?: Id; model: string; budget: number; check?: () => void; stop?: () => boolean; now?: number },
): Promise<{ items: MessageVector[]; beyond: number; cut?: true }> => {
  if (stop?.()) return { items: [], beyond: 0, cut: true }
  await store.vectors.dropGoneMessages(account)
  const checkedAt = chatId === undefined ? await store.vectors.messagesCheckedAt(account, model) : undefined
  const every = chatId !== undefined || checkedAt === undefined || now - checkedAt >= CHECK_EVERY_MS
  const items: MessageVector[] = []
  const zone = timezoneOf()
  const scope = { ...(chatId === undefined ? {} : { chatId }), model, every }
  let beyond = 0
  // Messages whose vector says an old passage. The filter of later runs cannot see them, so until a full check finds
  // none, every run checks all.
  let stale = 0
  let after = 0
  for (;;) {
    check?.()
    if (stop?.()) return { items, beyond, cut: true }
    // Once the budget is full, the rest only needs counting, and only messages that surely need a vector are left.
    if (!every && items.length >= budget) {
      beyond += await store.vectors.countMessagesToEmbed(account, { ...scope, after })
      break
    }
    const page = await store.vectors.messagesToEmbed(account, { ...scope, after, limit: MESSAGE_PAGE })
    const last = page.at(-1)
    if (!last) break
    after = last.messagePk
    for (const one of page) {
      const passage = messagePassage(one, zone)
      const hash = chunkHash(passage)
      if (hash === one.hash && one.embedded) continue
      if (one.embedded) stale++
      if (items.length < budget)
        items.push({ messagePk: one.messagePk, text: passage, length: one.text.length, hash, occurredAt: one.sentAt })
      else beyond++
    }
  }
  if (every && chatId === undefined && stale === 0) await store.vectors.markMessagesChecked(account, model, now)
  return { items, beyond }
}

/** Embeds `items` batch by batch, each message's chunk saved with its vector; how many were done before `stop`. */
export const embedMessageVectors = async (
  store: MessageStore,
  account: AccountKey,
  items: MessageVector[],
  { key, dims, perBatch }: { key: string; dims: number; perBatch: number },
  embedder: Embedder,
  check: (() => void) | undefined,
  stop: () => boolean,
): Promise<number> => {
  for (let at = 0; at < items.length; at += perBatch) {
    check?.()
    if (stop()) return at
    const batch = items.slice(at, at + perBatch)
    const vectors = await embedder.embed(
      batch.map(({ text }) => text),
      "passage",
    )
    await store.vectors.saveMessageVectors(
      account,
      key,
      dims,
      batch.map(({ messagePk, hash, length, occurredAt }, index) => ({
        messagePk,
        hash,
        length,
        occurredAt,
        vector: vectors[index] as Float32Array,
      })),
    )
  }
  return items.length
}

/**
 * Embeds the messages of import-only accounts (a WhatsApp chat, SMS, LinkedIn imported as records) as a messenger's
 * refresh embeds its own. No messenger CLI syncs those accounts, so without this they are found by words only.
 */
export const embedImportedMessages = (store: MessageStore, options: NotesEmbedOptions & { command?: string } = {}) =>
  embedAccountsMessages(store, ({ provider }) => isImportedProvider(provider), options)

/**
 * Embeds the messages of every account in the store, a messenger's synced ones too, so one `wcat sync` makes them
 * found by meaning without the messenger's own step. A message its messenger already embedded keeps its vector: the
 * same passage gives the same hash, and it is skipped.
 */
export const embedStoredMessages = (store: MessageStore, options: NotesEmbedOptions & { command?: string } = {}) =>
  embedAccountsMessages(store, () => true, options)

const embedAccountsMessages = async (
  store: MessageStore,
  include: (account: AccountKey) => boolean,
  {
    model: choice,
    maxChunks = Number.POSITIVE_INFINITY,
    env,
    threads,
    command,
    deadline,
    signal,
  }: NotesEmbedOptions & { command?: string } = {},
): Promise<NotesEmbedded> => {
  const { model, directory, key, engine } = localModel(choice, env, command)
  const accounts = (await store.accounts.accounts()).filter(include)
  const until = stopsAt(deadline)
  const scanStopped = () =>
    signal?.aborted ? ("cancelled" as const) : Date.now() >= until ? ("deadline" as const) : undefined
  const pending: { account: AccountKey; items: MessageVector[] }[] = []
  let total = 0
  let stoppedBy: "deadline" | "cancelled" | undefined
  const scanStop = () => {
    stoppedBy = scanStopped()
    return stoppedBy !== undefined
  }
  for (const account of accounts) {
    const { items, beyond, cut } = await messagesWithoutVector(store, account, {
      model: key,
      budget: Math.max(0, maxChunks - total),
      stop: scanStop,
    })
    // Unscanned messages cannot be counted. What was found is not embedded: past the deadline or after a cancel the
    // embedding would stop at its first batch, after seconds spent loading the model.
    if (cut) return { model: model.id, embedded: 0, left: true, stopped: stoppedBy ?? "deadline" }
    total += items.length + beyond
    if (items.length) pending.push({ account, items })
  }
  if (pending.length === 0) return { model: model.id, embedded: 0, left: total > 0, remaining: total }
  if (scanStop())
    return { model: model.id, embedded: 0, left: true, remaining: total, stopped: stoppedBy ?? "deadline" }
  let slowest = 0
  let last: number | undefined
  let stopped: "deadline" | "cancelled" | undefined
  const stop = () => {
    const now = Date.now()
    if (last !== undefined) slowest = Math.max(slowest, now - last)
    last = now
    if (signal?.aborted) stopped = "cancelled"
    else if (now + slowest >= until) stopped = "deadline"
    return stopped !== undefined
  }
  const embedded = await withLocal(
    model,
    directory,
    threads,
    async (embedder) => {
      let done = 0
      for (const { account, items } of pending) {
        done += await embedMessageVectors(
          store,
          account,
          items,
          { key, dims: model.dims, perBatch: PER_BATCH },
          embedder,
          undefined,
          stop,
        )
        if (stopped) break
      }
      return done
    },
    undefined,
    engine,
  )
  return {
    model: model.id,
    embedded,
    left: embedded < total,
    remaining: total - embedded,
    ...(stopped ? { stopped } : {}),
  }
}
