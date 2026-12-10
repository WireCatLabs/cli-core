import { CliError, singleLine } from "@wirecat/cli-base"
import type { Chat, Id, Page, Provider } from "../domain/models.js"
import { PROVIDERS } from "../domain/providers.js"
import { chatReferenceOf, ensureAccount, type ProfilesOn } from "../domain/ref-arguments.js"
import { profilesOn } from "../domain/ref-summaries.js"
import { storeKeyOf } from "../ports/app.js"
import type { MessengerTraits } from "../ports/traits.js"
import { chatsMatching, isId, nearest, peopleMatching, pickChat, pickPerson } from "../resolve.js"
import { codeOf } from "../sends/guarded.js"
import type { AccountStore } from "../store/account-store.js"
import { type AccountKey, CHAT_LIST_KEY, type MessageStore } from "../store/store.js"
import type { StoredChatFilter } from "../store/types.js"
import { nothingStored, type ServiceDeps } from "./deps.js"
import { MAIL } from "./search-kind.js"

/** What a store search reads of the messenger: its saved-messages chat, and its command for a hint. */
export type Saved = Partial<Pick<MessengerTraits, "savedChatId" | "app">>

/**
 * The chat a store read is about. Offline, a chat with nothing kept answers empty, as it always has;
 * in store mode the store is the only source, so an empty answer would pass for "nothing was said".
 */
export const readChatId = async (
  deps: ServiceDeps,
  reference: string,
  store: MessageStore,
  account: AccountKey,
): Promise<string> => {
  if (deps.reads !== "store") return keptChatId(deps.messenger, reference, store, account)
  const chatId = await keptChatId(deps.messenger, reference, store, account).catch((error: unknown) => {
    if (codeOf(error) === "not_found") throw new CliError("not_found", nothingStored(deps.messenger))
    throw error
  })
  if ((await store.messages.countMessages(account, chatId)) === 0) {
    const all = (await store.chats.chats(account, { includeLeft: true })).items
    const left = all.some((one) => one.id === chatId && one.membershipState === "left")
    throw new CliError("not_found", left ? LEFT_EMPTY : nothingStored(deps.messenger), { chat: chatId })
  }
  return chatId
}

const LEFT_EMPTY = "you left this chat, and the store holds none of its messages"

/**
 * A chat as typed, found among the stored chats the way an adapter finds it among its own; `includeLeft` tries the
 * left ones last, for a read of their kept history.
 */
export const storedChatId = (
  messenger: Saved,
  reference: string,
  store: MessageStore,
  account: AccountKey,
  { includeLeft = false }: { includeLeft?: boolean } = {},
): Promise<string> => {
  const renamed = (id: Id) => store.chats.renamedChatId(account, id)
  const profilesOn = profilesOnAccount(store, messenger.app && storeKeyOf(messenger.app), account.provider)
  const among = chatIdAmong(messenger, reference, account, {
    held: () => store.chats.chats(account, {}),
    renamed,
    left: async (id) => leftIn(await store.chats.chats(account, byId(id))),
    profilesOn,
  })
  if (!includeLeft) return among
  return among.catch((error: unknown) => {
    if (codeOf(error) !== "not_found") throw error
    return chatIdAmong(messenger, reference, account, {
      held: () => store.chats.chats(account, { includeLeft: true }),
      renamed,
      profilesOn,
    })
  })
}

const keptChatId = (messenger: Saved, reference: string, store: MessageStore, account: AccountKey): Promise<string> =>
  storedChatId(messenger, reference, store, account, { includeLeft: true })

/** `storedChatId`, among the chats of the account the store is bound to; `includeLeft` tries the left ones last. */
export const chatIdIn = (
  messenger: Saved,
  reference: string,
  store: AccountStore,
  { includeLeft = false }: { includeLeft?: boolean } = {},
): Promise<string> => {
  const renamed = (id: Id) => store.chats.renamedChatId(id)
  const among = chatIdAmong(messenger, reference, store.account, {
    held: () => store.chats.chats({}),
    renamed,
    left: async (id) => leftIn(await store.chats.chats(byId(id))),
  })
  if (!includeLeft) return among
  return among.catch((error: unknown) => {
    if (codeOf(error) !== "not_found") throw error
    return chatIdAmong(messenger, reference, store.account, {
      held: () => store.chats.chats({ includeLeft: true }),
      renamed,
    })
  })
}

const byId = (id: Id): StoredChatFilter & { limit: number } => ({
  includeLeft: true,
  limit: 1,
  where: { sql: "chats.external_id = ?", params: [id] },
})

const leftIn = ({ items }: Page<Chat>) => items.some((one) => one.membershipState === "left")

/** The profiles of `app` the store recorded on an account of this provider, for a refusal to name. */
export const profilesOnAccount =
  (store: Pick<MessageStore, "accounts">, app: string | undefined, provider: Provider): ProfilesOn =>
  async (account) => {
    if (app === undefined) return undefined
    return profilesOn(await store.accounts.profiles(), app, { provider, account })
  }

/** `left` is given where a left chat is refused; it lets a numeric id the store does not hold through as typed. */
const chatIdAmong = async (
  messenger: Saved,
  reference: string,
  account: AccountKey,
  {
    held,
    renamed,
    left,
    profilesOn,
  }: {
    held: () => Promise<Page<Chat>>
    renamed: (id: Id) => Promise<Id | undefined>
    left?: (id: Id) => Promise<boolean>
    profilesOn?: ProfilesOn
  },
): Promise<string> => {
  const trimmed = reference.trim()
  if (messenger.savedChatId && ["me", "self", "saved"].includes(trimmed.toLowerCase())) {
    return messenger.savedChatId(account)
  }
  const named = chatReferenceOf(trimmed, account.provider)
  if (named) await ensureAccount(named, { account: account.account }, profilesOn)
  if (named || /^-?\d+$/.test(trimmed)) {
    const typed = named?.chat ?? trimmed
    const id = (await renamed(typed)) ?? typed
    if (await left?.(id)) throw new CliError("not_found", `you left chat ${id}`)
    return id
  }
  const chats = (await held()).items
  const exact = chats.find((one) => one.id === trimmed)
  if (exact) return exact.id
  const moved = await renamed(trimmed)
  if (moved !== undefined && chats.some((one) => one.id === moved)) return moved
  if (trimmed.startsWith("@")) {
    const username = trimmed.slice(1).toLowerCase()
    const found = chats.find((one) => String(one.providerMetadata?.username ?? "").toLowerCase() === username)
    if (!found) throw new CliError("not_found", `no stored chat is ${trimmed}`)
    return found.id
  }
  return pickChat(trimmed, chats).id
}

/** Several candidates in different accounts: which messenger each is in says which one was meant. */
const ambiguousAcross = (
  reference: string,
  what: string,
  candidates: { provider: Provider; id: Id; label: string }[],
) => {
  const width = Math.max(...candidates.map(({ provider, id }) => `${provider}  ${id}`.length))
  const lines = candidates.map(({ provider, id, label }) => `  ${`${provider}  ${id}`.padEnd(width)}  ${label}`)
  return new CliError(
    "validation_error",
    `"${singleLine(reference)}" matches ${candidates.length} ${what} in different accounts — ` +
      `name one by its id, or narrow the search with in:<messenger>:\n${lines.join("\n")}`,
    { candidates: candidates.map(({ provider, id }) => ({ provider, id })) },
  )
}

const missing = (error: unknown) => {
  if (codeOf(error) === "not_found") return undefined
  throw error
}

/** A name or a pattern, not an id or a `chat:`/`msg:` reference: its miss may be a chat the store has not seen yet. */
const byTitle = (reference: string) => !isId(reference) && !/^(?:chat|msg):/iu.test(reference.trim())

const utcMinute = (iso: string) => `${iso.slice(0, 16).replace("T", " ")} UTC`

/**
 * A chat named by title that no account's stored list holds, with when each list was last read in full: a chat
 * newer than that is not in the store. Told only "no match", an agent read whole chat lists and 100-message pages by
 * hand. Near titles are left out on purpose: a similar title is another chat, and an answer from it is wrong.
 */
const chatNotStored = async (
  store: Pick<MessageStore, "sync">,
  accounts: AccountKey[],
  reference: string,
): Promise<CliError> => {
  const title = singleLine(reference.trim())
  const messengers = accounts.filter(({ provider }) => provider !== MAIL)
  if (!messengers.length) return new CliError("not_found", `no stored chat matches "${title}"`)
  const lists = await Promise.all(
    messengers.map(async (one) => {
      const at = (await store.sync.syncState(one, CHAT_LIST_KEY))?.at
      return `${one.provider}:${one.account} chat list ${at ? `last read in full ${utcMinute(at)}` : "never read in full"}`
    }),
  )
  const quoted = `'${title.replaceAll("'", `'\\''`)}'`
  const commands = [
    ...new Set(messengers.map(({ provider }) => PROVIDERS.find(({ name }) => name === provider)?.command)),
  ].filter(isText)
  const lookup = commands.length
    ? commands.map((command) => `\`${command} <profile> chats show ${quoted}\``).join(" or ")
    : "the messenger's own tool"
  return new CliError(
    "not_found",
    `no chat titled "${title}" in the store (${lists.join("; ")}). A chat newer than that is not in it: ` +
      `look the title up once with ${lookup}, or sync that chat list, then search again`,
  )
}

/** A chat as `--chat` names it, in whichever of the accounts holds it — one of them, or it is an error. */
export const chatAmong = async (
  messenger: Saved,
  store: MessageStore,
  accounts: AccountKey[],
  reference: string,
): Promise<{ account: AccountKey; chatId: Id }> => {
  // `<provider>/<account>/<chat>`, as a msg: reference holds it, names the chat in one account: a group two of the
  // owner's accounts joined is otherwise ambiguous, and a search's own commands must not ask which one.
  const [, provider, account, chat] = /^([^/]+)\/([^/]+)\/(.+)$/u.exec(reference) ?? []
  const owner = accounts.find((one) => one.provider === provider && one.account === account)
  if (owner && chat !== undefined)
    return { account: owner, chatId: await storedChatId(messenger, chat, store, owner, { includeLeft: true }) }
  const [only] = accounts
  if (accounts.length === 1 && only) {
    const chatId = await storedChatId(messenger, reference, store, only, { includeLeft: true }).catch(
      async (error: unknown) => {
        throw codeOf(error) === "not_found" && byTitle(reference)
          ? await chatNotStored(store, accounts, reference)
          : error
      },
    )
    return { account: only, chatId }
  }
  const among = async (includeLeft: boolean) =>
    (
      await Promise.all(
        accounts.map(async (account) => {
          const held: Chat[] = (await store.chats.chats(account, includeLeft ? { includeLeft } : {})).items
          const chatId = await storedChatId(messenger, reference, store, account, { includeLeft }).catch(missing)
          const chat = held.find((one) => one.id === chatId)
          return chat ? [{ account, chat }] : []
        }),
      )
    ).flat()
  // As with one account, a chat left behind is found when no account still holds one by that name.
  const current = await among(false)
  const found = current.length > 0 ? current : await among(true)
  const [one] = found
  if (found.length === 1 && one) return { account: one.account, chatId: one.chat.id }
  if (found.length === 0)
    throw byTitle(reference)
      ? await chatNotStored(store, accounts, reference)
      : new CliError("not_found", `no stored chat matches "${singleLine(reference)}"`)
  throw ambiguousAcross(
    reference,
    "chats",
    found.map(({ account, chat }) => ({
      provider: account.provider,
      id: chat.id,
      label: singleLine(chat.title ?? ""),
    })),
  )
}

/** A sender, through the names each messenger's accounts have seen; `from:` names one person. */
export const senderAmong = async (store: MessageStore, accounts: AccountKey[], reference: string, field = "from") => {
  const providers = [...new Set(accounts.map(({ provider }) => provider))]
  const [only] = accounts
  try {
    if (accounts.length === 1 && only) {
      const person = pickPerson(reference, await store.people.people(only.provider, { account: only.account }))
      return { provider: only.provider, id: person.id }
    }
    const found = (
      await Promise.all(
        providers.map(async (provider) => {
          const ids = accounts.filter((one) => one.provider === provider).map(({ account }) => account)
          const person = await store.people
            .people(provider, { accounts: ids })
            .then((people) => pickPerson(reference, people))
            .catch(missing)
          return person ? [{ provider, person }] : []
        }),
      )
    ).flat()
    const [one] = found
    if (found.length === 1 && one) return { provider: one.provider, id: one.person.id }
    if (found.length === 0) {
      throw new CliError(
        "not_found",
        isId(reference) ? `no person ${reference} in what these accounts have seen` : `nobody matches "${reference}"`,
      )
    }
    throw ambiguousAcross(
      reference,
      "people",
      found.map(({ provider, person }) => ({ provider, id: person.id, label: singleLine(person.name ?? "") })),
    )
  } catch (error) {
    if (error instanceof CliError && error.code === "not_found") {
      throw new CliError(
        "not_found",
        `${field}:${reference} — ${error.message}; a part of the name: ${field}:*${reference}*`,
        {
          reason: "query.no-match",
        },
      )
    }
    throw error
  }
}

/** The most people or chats one name pattern may stand for in a search. */
export const MOST_NAME_MATCHES = 50

/** `candidates` are shaped as an ambiguous name's are: `{id, name, username}` for people, `{id, title}` for chats. */
const patternRefused = (
  field: string,
  pattern: string,
  what: string,
  found: number,
  near: { id: Id; label: string; candidate: Record<string, unknown> }[],
): never => {
  if (found === 0) {
    const inside = `*${pattern.replace(/^\*+|\*+$/gu, "")}*`
    const [closest] = near
    throw new CliError(
      "not_found",
      `${field}:${pattern} — no ${what} fits${near.length ? `; near: ${near.map(({ label }) => label).join(", ")}` : ""}` +
        ` — a pattern matches the whole name: ${pattern === inside ? "" : `write ${field}:${inside} for a part of it, or `}` +
        `the name: ${field}:${JSON.stringify(closest?.label ?? pattern.replace(/[*?]/gu, ""))}`,
      { reason: "query.no-match", candidates: near.map(({ candidate }) => candidate) },
    )
  }
  throw new CliError(
    "validation_error",
    `${field}:${pattern} fits ${found} ${what}, more than ${MOST_NAME_MATCHES} — write more of the name`,
    { reason: "query.too-large", budget: "name matches", limit: MOST_NAME_MATCHES, complete: false },
  )
}

/** Every sender a name pattern (`from:Станислав*`) fits, through the names each messenger's accounts have seen. */
export const sendersMatching = async (
  store: MessageStore,
  accounts: AccountKey[],
  field: string,
  pattern: string,
): Promise<{ provider: Provider; id: Id }[]> => {
  const providers = [...new Set(accounts.map(({ provider }) => provider))]
  const seen = await Promise.all(
    providers.map(async (provider) => {
      const ids = accounts.filter((one) => one.provider === provider).map(({ account }) => account)
      // One account's people carry its aliases; several accounts' do not.
      const scope = ids.length === 1 ? { account: ids[0] as string } : { accounts: ids }
      return { provider, people: (await store.people.people(provider, scope)).all() }
    }),
  )
  const found = seen.flatMap(({ provider, people }) =>
    peopleMatching(pattern, people, { byAddress: provider === MAIL }).map(({ id }) => ({ provider, id })),
  )
  if (found.length === 0 || found.length > MOST_NAME_MATCHES) {
    const people = seen.flatMap(({ people }) => people)
    const near = nearest(pattern, people, ({ name, alias }) => [name, alias].filter(isText))
    patternRefused(
      field,
      pattern,
      "person",
      found.length,
      near.map(({ id, name, username }) => ({ id, label: name ?? id, candidate: { id, name, username } })),
    )
  }
  return found
}

/** Every stored chat a name pattern (`chat:*отчёт*`) fits, left ones included: a search reads kept history. */
export const chatsMatchingIn = async (
  store: MessageStore,
  accounts: AccountKey[],
  pattern: string,
): Promise<{ account: AccountKey; chatId: Id }[]> => {
  const held = await Promise.all(
    accounts.map(async (account) => ({
      account,
      chats: (await store.chats.chats(account, { includeLeft: true })).items,
    })),
  )
  const found = held.flatMap(({ account, chats }) =>
    chatsMatching(pattern, chats).map((chat) => ({ account, chatId: chat.id })),
  )
  if (found.length === 0) {
    const inside = `*${pattern.replace(/^\*+|\*+$/gu, "")}*`
    if (pattern !== inside && held.some(({ chats }) => chatsMatching(inside, chats).length))
      patternRefused("chat", pattern, "chat", 0, [])
    throw await chatNotStored(store, accounts, pattern)
  }
  if (found.length > MOST_NAME_MATCHES) {
    const chats = held.flatMap(({ chats }) => chats)
    const near = nearest(pattern, chats, ({ title }) => [title].filter(isText))
    patternRefused(
      "chat",
      pattern,
      "chat",
      found.length,
      near.map(({ id, title }) => ({ id, label: title ?? id, candidate: { id, title } })),
    )
  }
  return found
}

const isText = (value: string | null | undefined): value is string => typeof value === "string" && value !== ""
