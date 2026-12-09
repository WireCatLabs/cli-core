import { plainQuery } from "../search/lucene/plain.js"
import { STOP_WORDS } from "../search/task-similarity.js"
import { normalize } from "../store/normalize.js"
import type { AccountKey, MessageStore } from "../store/store.js"
import type { PersonRecord } from "../store/types.js"

/** How many hits of each named person's chat go on top of the page. */
export const PERSON_HITS = 3
const PEOPLE = 2
/** A longer name is a shop, a group or a channel's title, not a person. */
const NAME_PARTS = 3
const LEAST_LETTERS = 4
const CONTACTS = 10

/**
 * What someone is to the owner, not who they are: "my sister" must not bring up a contact saved as "Sister Li", nor
 * "my wife's flight" the one saved as "Wife" over the chat that is about the flight.
 */
const RELATIONS = new Set(
  (
    "sister brother wife husband mother father mama papa aunt auntie uncle cousin niece nephew daughter grandma " +
    "grandpa granny grandmother grandfather baby honey darling dear family friend buddy boss chief teacher coach " +
    "doctor professor mentor director manager colleague neighbor neighbour client landlord partner mister madam " +
    "сестра брат жена муж мама папа тетя дядя бабушка дедушка дочь сестренка братик друг подруга начальник шеф " +
    "учитель тренер доктор врач коллега сосед соседка клиент"
  ).split(" "),
)

/**
 * Ordinary words a contact saved as a place or a business holds: "shop" in a question is not "Small appliance shop".
 * A person's name part is rarely one of them.
 */
const ORDINARY = new Set(
  (
    "shop store market mall outlet cafe coffee restaurant bakery kitchen pizza sushi food delivery service services " +
    "repair salon beauty clinic dental hospital pharmacy bank taxi hotel hostel school academy office studio agency " +
    "center centre company group team club support appliance appliances electronics furniture hardware auto garage " +
    "laundry cleaning travel tours rental realty insurance fitness small home house official online news channel " +
    "магазин кафе кофе ресторан пекарня пицца суши еда доставка сервис ремонт салон красоты клиника стоматология " +
    "больница аптека банк такси отель школа офис студия агентство центр компания группа клуб поддержка техника " +
    "мебель автосервис гараж химчистка уборка туры аренда недвижимость страхование фитнес дом новости канал"
  ).split(" "),
)

const PLAIN = /^[\p{L}\p{N}\s,.?!'’-]+$/u
const parts = (text: string): string[] => normalize(text).match(/[\p{L}\p{N}]+/gu) ?? []

/** The words of a plain question that could be a part of someone's name. */
const nameWords = (text: string): string[] =>
  PLAIN.test(text)
    ? [
        ...new Set(
          parts(text).filter(
            (word) =>
              [...word].length >= LEAST_LETTERS &&
              !/^\p{N}+$/u.test(word) &&
              !STOP_WORDS.has(word) &&
              !RELATIONS.has(word) &&
              !ORDINARY.has(word),
          ),
        ),
      ]
    : []

export interface Named {
  account: AccountKey
  /** Their id in the account, which finds the person they are across sources. */
  id: string
  chatId: string
  name: string
}

/**
 * The people a question names by a part of their own name, not their alias, who have a private chat with the owner:
 * at most two, in the order the question names them. Bots, service chats and organizations stay out: "Telegram" must
 * not find Telegram's service notifications.
 */
export const peopleNamed = async (store: MessageStore, accounts: AccountKey[], text: string): Promise<Named[]> => {
  const found: Named[] = []
  for (const word of nameWords(text))
    for (const account of accounts) {
      const { items } = await store.people.contacts(account, {
        query: word,
        kind: "person",
        order: "recent",
        limit: CONTACTS,
      })
      for (const { id, name } of items) {
        if (found.length === PEOPLE) return found
        const own = parts(name ?? "")
        if (!own.includes(word) || own.length > NAME_PARTS) continue
        const dialog = (await store.chats.chatsWith(account, id)).find(({ kind }) => kind === "dialog")
        if (!dialog || found.some((one) => one.chatId === dialog.id && one.account.account === account.account))
          continue
        found.push({ account, id, chatId: dialog.id, name: name as string })
      }
    }
  return found
}

/** The question with every part of the name taken out, a possessive too: what to look for inside their chat. */
const withoutName = (text: string, name: string) =>
  parts(name)
    .reduce(
      (rest, part) => rest.replace(new RegExp(`(?<![\\p{L}\\p{N}])${part}(?:['’]s)?(?![\\p{L}\\p{N}])`, "giu"), " "),
      text,
    )
    .replace(/\s+/gu, " ")
    .trim()

export interface PersonChat {
  account: AccountKey
  chatId: string
  /** The question inside that chat: its name left out. */
  text: string
}

/**
 * Messages never hold their own chat's or sender's name, so a question naming a person ("when is the cupping at
 * Shen's shop?") misses their chat: each named person's private chat, with the question to ask inside it. Only for a
 * question in plain words, as typed: a field such as `chat:` says where to look already.
 */
export const personChats = (named: readonly Named[], text: string): PersonChat[] =>
  named.flatMap(({ account, chatId, name }) => {
    const rest = asked(text, name)
    // A `chat:` in the text, not the request's `chat`, is a filter meaning follows too.
    return rest === undefined ? [] : [{ account, chatId, text: `chat:"${quoted(chatId)}" ${rest}` }]
  })

/** A pending proposal's address may be someone else of that name: one hit of it, after the person's own. */
const PROPOSED_HITS = 1
const PROPOSALS = 10
const ADDRESSES = 3

export interface PersonMail {
  /** The question inside mail from or to one of the person's addresses: its name left out. */
  text: string
  /** The most hits all the queries of one `group` give together: a person's own, or a namesake's. */
  hits: number
  group: string
}

const quoted = (value: string) => value.replaceAll('"', '\\"')

const asked = (text: string, name: string): string | undefined => {
  const rest = withoutName(text, name)
  return parts(rest).some((word) => !STOP_WORDS.has(word)) ? plainQuery(rest) : undefined
}

const addressesOf = (person: PersonRecord | undefined): string[] =>
  (person?.identities ?? []).flatMap(({ provider, id, email, emails }) => [
    ...(provider === "email" ? [String(id)] : []),
    ...(email ? [email] : []),
    ...(emails ?? []),
  ])

/**
 * A Telegram contact's mail sits on the same person under another identity, or on a namesake a scan proposed to join
 * (the same full name in two sources): each named person's mail, from them or to them, theirs first, as `run` finds it. The proposal is
 * not the owner's yes, so its mail counts for less.
 */
export const personMail = async <T>(
  store: MessageStore,
  named: readonly Named[],
  text: string,
  run: (query: PersonMail) => Promise<T[]>,
): Promise<T[]> => {
  const queries: PersonMail[] = []
  const seen = new Set<string>()
  const add = (addresses: string[], rest: string, hits: number, group: string) => {
    for (const address of [...new Set(addresses.map((one) => one.toLowerCase()))].slice(0, ADDRESSES)) {
      if (seen.has(address)) continue
      seen.add(address)
      for (const field of ["from", "to"]) queries.push({ text: `${field}:"${quoted(address)}" ${rest}`, hits, group })
    }
  }
  for (const { account, id, name } of named) {
    const rest = asked(text, name)
    const person = rest === undefined ? undefined : await store.people.personOf({ provider: account.provider, id })
    if (rest === undefined || !person) continue
    add(addressesOf(person), rest, PERSON_HITS, person.uid)
    const { items } = await store.people.linkProposals({ person: person.uid, limit: PROPOSALS, offset: 0 })
    for (const { persons } of items)
      for (const other of persons.filter((one) => one !== `person:${person.uid}`))
        add(addressesOf(await store.people.personByUid(other.slice("person:".length))), rest, PROPOSED_HITS, other)
  }
  const taken = new Map<string, number>()
  let hits: T[] = []
  for (const query of queries.sort((a, b) => b.hits - a.hits)) {
    const left = query.hits - (taken.get(query.group) ?? 0)
    const more = left > 0 ? (await run(query)).slice(0, left) : []
    taken.set(query.group, query.hits - left + more.length)
    hits = hits.concat(more)
  }
  return hits
}
