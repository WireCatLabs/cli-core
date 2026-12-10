import { INTERNAL_NOTES } from "../domain/providers.js"
import { skipsMeaning } from "../embeddings/engine.js"
import { QUERY_LIMITS } from "../search/lucene/types.js"
import { normalize } from "../store/normalize.js"
import type { MessageStore } from "../store/store.js"
import { type MemoriesQuery, searchMemoriesQuery } from "./memories-search.js"
import { nearestBusinessRecords } from "./records-meaning.js"
import type { SearchAllRecordItem } from "./search-all.js"
import { postsLane } from "./search-all-content.js"
import { fusedLane, meaningWordsOf, QUICK_WORDS_ONLY } from "./search-all-rank.js"

/** The lanes of records the owner keeps in the store itself, held by no account: `--source` names none of them. */
export const RECORD_LANES = ["people", "tags", "projects", "organizations", "memories", "posts", "tasks"] as const
export type RecordLane = (typeof RECORD_LANES)[number]

export const isRecordLane = (resource: string): resource is RecordLane =>
  (RECORD_LANES as readonly string[]).includes(resource)

const LANE_REPORT = { tasks: "taskLane", people: "personLane", posts: "posts", memories: "memories" } as const

/** Where a record of the owner's own store is found: no import made it. */
const OWN = { provider: "wirecat", account: INTERNAL_NOTES }

export interface RecordLaneFound {
  items: SearchAllRecordItem[]
  hasMore: boolean
  read: { provider: string; account: string }[]
  /** The cosine of each hit meaning found, for the merged list to compare. */
  cosines?: Map<string, number>
  /** How the lane was searched, when it can search by meaning. */
  meaning?: { by: "words" | "words and meaning"; meaningSkipped?: string }
  /** `meaning`, with the field of `search all`'s answer that reports it, when the lane has one. */
  report?: NonNullable<RecordLaneFound["meaning"]> & { field: (typeof LANE_REPORT)[keyof typeof LANE_REPORT] }
}

interface Words {
  words: string[]
  anyWord: boolean
  without?: string[]
}

const PIECE_LETTERS = 3

const wordsOf = (text: string) =>
  normalize(text)
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)

/**
 * How well names hold the query, as every title lane orders it: 0 the whole name, 1 a whole word, 2 a word's start
 * (1–2 letters only when they are the whole query), 3 a 3+ letter piece inside a word; `undefined` when they do not.
 */
export const nameTier = (names: readonly (string | null | undefined)[], { words, anyWord, without = [] }: Words) => {
  const held = names.flatMap((name) => (name ? [wordsOf(name)] : []))
  const asked = words.map(normalize).filter(Boolean)
  if (!asked.length || !held.length) return undefined
  const whole = asked.join(" ")
  if (held.some((parts) => parts.join(" ") === whole)) return 0
  const alone = asked.length === 1
  const tierOfWord = (word: string): number | undefined => {
    const piece = [...word].length >= PIECE_LETTERS
    let best: number | undefined
    for (const parts of held) {
      for (const part of parts) {
        const tier =
          part === word
            ? 1
            : part.startsWith(word) && (piece || alone)
              ? 2
              : piece && part.includes(word)
                ? 3
                : undefined
        if (tier !== undefined && (best === undefined || tier < best)) best = tier
      }
    }
    return best
  }
  // NOT keeps out a name holding the word whole or as a word's start, as it does in every word index.
  if (without.some((word) => (tierOfWord(normalize(word)) ?? 3) < 3)) return undefined
  const tiers = asked.map(tierOfWord)
  const found = tiers.filter((tier): tier is number => tier !== undefined)
  if (anyWord) return found.length ? Math.min(...found) : undefined
  return found.length === tiers.length ? Math.max(...found) : undefined
}

const ranked = <T>(rows: T[], tierOf: (row: T) => number | undefined, window: number) => {
  const held = rows.flatMap((row, order) => {
    const tier = tierOf(row)
    return tier === undefined ? [] : [{ row, tier, order }]
  })
  held.sort((a, b) => a.tier - b.tier || a.order - b.order)
  return { rows: held.slice(0, window).map(({ row }) => row), hasMore: held.length > window }
}

const plain = (text: string) => text.replace(/\s+/gu, " ").trim().slice(0, 240)

/**
 * One lane of records the owner keeps: people by name, username or alias; tags, topics and wcat's projects by name or
 * alias; organizations by name; content posts and memories by words and, outside quick and exact, by meaning.
 */
export const searchRecordLane = async (...args: Parameters<typeof recordLane>): Promise<RecordLaneFound> => {
  const found = await recordLane(...args)
  const field = LANE_REPORT[args[1] as keyof typeof LANE_REPORT]
  return found.meaning && field ? { ...found, report: { ...found.meaning, field } } : found
}

const recordLane = async (
  store: MessageStore,
  lane: RecordLane,
  {
    text,
    words: plainWords,
    window,
    ...options
  }: {
    text: string
    /** Read only by the lanes that take plain words: memories read the whole query language. */
    words: () => Words
    window: number
  } & Pick<MemoriesQuery, "quick" | "exact" | "env" | "command" | "embedders" | "timeLimitMs">,
): Promise<RecordLaneFound> => {
  if (lane === "memories") {
    const found = await searchMemoriesQuery(store, text, { limit: window, ...options })
    return {
      items: found.items.map(({ memory, foundBy }) => ({
        kind: "memory",
        ref: memory.ref,
        ...OWN,
        title: memory.subjectName,
        timestamp: memory.updatedAt,
        text: plain(memory.body),
        foundBy,
      })),
      hasMore: found.hasMore,
      read: [OWN],
      cosines: new Map(
        found.items.flatMap(({ memory, meaningScore }) =>
          meaningScore === undefined ? [] : [[memory.ref, meaningScore]],
        ),
      ),
      meaning: {
        by: found.by,
        ...(found.meaningSkipped === undefined ? {} : { meaningSkipped: found.meaningSkipped }),
      },
    }
  }
  // The other lanes take plain words: a query they cannot read is refused before any of them is read.
  const words = plainWords()
  if (lane === "tasks") return taskLane(store, text, words, window, options)
  if (lane === "people") {
    const found = await store.people.list({
      query: text,
      kind: "all",
      withoutSourceStrangers: true,
      limit: window,
      timeLimitMs: options.timeLimitMs ?? QUERY_LIMITS.milliseconds,
    })
    const members = await store.knowledge.organizationMembers()
    const work = new Map<string, string[]>()
    for (const { person, organizationName, position } of members)
      work.set(person, [...(work.get(person) ?? []), position ? `${position}, ${organizationName}` : organizationName])
    const workOf = (person: string) => work.get(person) ?? []
    const byName = new Set(found.items.map(({ person }) => person))
    const atCompany = ranked(
      members.filter(({ person }) => !byName.has(person)),
      ({ organizationName, position }) => nameTier([organizationName, position], words),
      window,
    )
    const extra = [...new Map(atCompany.rows.map((one) => [one.person, one])).values()].slice(
      0,
      Math.max(0, window - found.items.length),
    )
    return withPersonMeaning(
      store,
      text,
      [
        ...found.items.map((person) => ({
          kind: "person" as const,
          ref: person.person,
          ...OWN,
          title: person.displayName,
          timestamp: person.lastContact,
          text: [person.contact ?? person.username ?? person.displayName ?? "", ...workOf(person.person)]
            .filter(Boolean)
            .join(" · "),
          foundBy: ["title" as const],
        })),
        ...extra.map((member) => ({
          kind: "person" as const,
          ref: member.person,
          ...OWN,
          title: member.personName,
          timestamp: null,
          text: workOf(member.person).join(" · "),
          foundBy: ["words" as const],
        })),
      ],
      found.hasMore || atCompany.hasMore,
      window,
      options,
    )
  }
  if (lane === "tags" || lane === "projects") {
    const { entries } = await store.knowledge.vocabulary(lane === "projects" ? { kind: "project" } : {})
    const asked = entries.filter(({ kind }) => (lane === "projects" ? kind === "project" : kind !== "project"))
    const found = ranked(
      asked,
      (entry) => nameTier([entry.name, entry.key, ...entry.aliases.map(({ name }) => name)], words),
      window,
    )
    return {
      items: found.rows.map((entry) => ({
        kind: entry.kind === "project" ? "own_project" : entry.kind,
        ref: `${entry.kind}:${entry.id}`,
        ...OWN,
        title: entry.name,
        timestamp: null,
        text: [entry.key, ...entry.aliases.map(({ name }) => name)].filter(Boolean).join(", "),
        foundBy: ["title"],
      })),
      hasMore: found.hasMore,
      read: [OWN],
    }
  }
  if (lane === "organizations") {
    const found = ranked(
      await store.knowledge.organizationIndex(),
      ({ name, identifiers }) =>
        identifiers.includes(text.trim().toLowerCase()) ? 0 : nameTier([name, ...identifiers], words),
      window,
    )
    return {
      items: found.rows.map((organization) => ({
        kind: "organization",
        ref: organization.ref,
        ...OWN,
        title: organization.name,
        timestamp: organization.createdAt,
        text: [
          ...organization.identifiers,
          `${organization.people} people`,
          `${organization.openDeals} open deals`,
        ].join(" · "),
        foundBy: nameTier([organization.name], words) === undefined ? ["words" as const] : ["title" as const],
      })),
      hasMore: found.hasMore,
      read: [OWN],
    }
  }
  const cosines = new Map<string, number>()
  const found = await postsLane(store, {
    text,
    words,
    depth: window,
    cosines,
    ...(options.quick ? { quick: true } : {}),
    ...(options.exact ? { exact: true } : {}),
    ...(options.embedders === undefined ? {} : { embedders: options.embedders }),
    ...(options.command === undefined ? {} : { command: options.command }),
    ...(options.env === undefined ? {} : { env: options.env }),
  })
  const items = found.items.slice(0, window)
  const read = new Map<string, { provider: string; account: string }>()
  for (const { provider, account } of items) read.set(`${provider}\u0000${account}`, { provider, account })
  return {
    items,
    hasMore: found.hasMore || found.items.length > window,
    read: [...read.values()],
    cosines,
    // A store with no post found and none by meaning has nothing to say of posts: most stores hold none.
    ...(items.length || found.meaning.by === "words and meaning" ? { meaning: found.meaning } : {}),
  }
}

/** People found by name and company, joined outside quick and exact by those nearest in meaning to the query. */
const withPersonMeaning = async (
  store: MessageStore,
  text: string,
  listed: SearchAllRecordItem[],
  hasMore: boolean,
  window: number,
  { quick, exact, env, command, embedders }: Pick<MemoriesQuery, "quick" | "exact" | "env" | "command" | "embedders">,
): Promise<RecordLaneFound> => {
  const asked = meaningWordsOf(text)
  let meaningSkipped: string | undefined
  let near: Awaited<ReturnType<typeof nearestBusinessRecords>> | undefined
  if (exact) meaningSkipped = "--exact searches words as written"
  else if (quick) meaningSkipped = QUICK_WORDS_ONLY
  else if (asked === undefined) meaningSkipped = "the query names a title, which meaning cannot follow"
  else
    try {
      near = await nearestBusinessRecords(store, asked, {
        kinds: ["person"],
        limit: window,
        ...(env === undefined ? {} : { env }),
        ...(command === undefined ? {} : { command }),
        ...(embedders === undefined ? {} : { embedders }),
      })
    } catch (error) {
      if (!skipsMeaning(error)) throw error
      meaningSkipped = error.message
    }
  const cosines = new Map<string, number>()
  const skipped = meaningSkipped === undefined ? {} : { meaningSkipped }
  if (near === undefined) return { items: listed, hasMore, read: [OWN], cosines, meaning: { by: "words", ...skipped } }
  const refs = near.map(({ id }) => `person:${id}`)
  const titles = await store.refs.summaries(refs)
  const byMeaning = near.map(({ id, score }) => {
    const ref = `person:${id}`
    const hit: SearchAllRecordItem = {
      kind: "person",
      ref,
      ...OWN,
      title: titles.get(ref)?.title ?? null,
      timestamp: null,
      text: titles.get(ref)?.in ?? "",
      foundBy: ["meaning"],
    }
    return { hit, score }
  })
  const items = fusedLane(listed, byMeaning, false, cosines)
  return {
    items: items.slice(0, window),
    hasMore: hasMore || items.length > window,
    read: [OWN],
    cosines,
    meaning: { by: "words and meaning", ...skipped },
  }
}

/** The owner's tasks by the words of their title, key and description, and outside quick and exact by meaning. */
const taskLane = async (
  store: MessageStore,
  text: string,
  words: Words,
  window: number,
  { quick, exact, env, command, embedders }: Pick<MemoriesQuery, "quick" | "exact" | "env" | "command" | "embedders">,
): Promise<RecordLaneFound> => {
  const all = await store.business.tasks()
  const itemOf = (task: (typeof all)[number], foundBy: SearchAllRecordItem["foundBy"]): SearchAllRecordItem => ({
    kind: "task",
    ref: task.ref,
    ...OWN,
    title: task.title,
    timestamp: new Date(task.updatedAt).toISOString(),
    text: plain([task.key, task.status, task.description ?? ""].filter(Boolean).join(" · ")),
    foundBy,
  })
  const byWords = ranked(all, (task) => nameTier([task.title, task.key, task.description], words), window)
  const listed = byWords.rows.map((task) =>
    itemOf(task, nameTier([task.title], words) === undefined ? ["words"] : ["title"]),
  )
  const asked = meaningWordsOf(text)
  let meaningSkipped: string | undefined
  let near: Awaited<ReturnType<typeof nearestBusinessRecords>> | undefined
  if (exact) meaningSkipped = "--exact searches words as written"
  else if (quick) meaningSkipped = QUICK_WORDS_ONLY
  else if (asked === undefined) meaningSkipped = "the query names a title, which meaning cannot follow"
  else
    try {
      near = await nearestBusinessRecords(store, asked, {
        kinds: ["task"],
        limit: window,
        ...(env === undefined ? {} : { env }),
        ...(command === undefined ? {} : { command }),
        ...(embedders === undefined ? {} : { embedders }),
      })
    } catch (error) {
      if (!skipsMeaning(error)) throw error
      meaningSkipped = error.message
    }
  const cosines = new Map<string, number>()
  const skipped = meaningSkipped === undefined ? {} : { meaningSkipped }
  if (near === undefined)
    return { items: listed, hasMore: byWords.hasMore, read: [OWN], cosines, meaning: { by: "words", ...skipped } }
  const byId = new Map((await store.business.tasks(near.map(({ id }) => id))).map((task) => [task.id, task]))
  const byMeaning = near.flatMap(({ id, score }) => {
    const task = byId.get(id)
    return task ? [{ hit: itemOf(task, ["meaning"]), score }] : []
  })
  const items = fusedLane(listed, byMeaning, false, cosines)
  return {
    items: items.slice(0, window),
    hasMore: byWords.hasMore || items.length > window,
    read: [OWN],
    cosines,
    meaning: { by: "words and meaning", ...skipped },
  }
}
