import type { Vocabulary } from "../search/correct.js"
import type { Stemmers } from "../search/stem.js"
import { isQueryOnly } from "./driver.js"
import { lanceOf } from "./lance/lance-vectors.js"
import { type WordHolders, wordHolders } from "./sqlite/context-words.js"
import { drainEmailIndex } from "./sqlite/email-index.js"
import { storeMailTypes } from "./sqlite/email-types.js"
import { type LaterIndex, laterIndexOver } from "./sqlite/later.js"
import { meetingHitIndexOver } from "./sqlite/meeting-hit-index.js"
import type { Corpus } from "./sqlite/note-index.js"
import { CORPORA, corpusIndexState, drainCorpus, drainNoteIndex } from "./sqlite/note-index.js"
import type { StoreContext } from "./sqlite/open.js"
import { storeKinds } from "./sqlite/people-list.js"
import type { SearchIndexFill, SearchIndexState } from "./sqlite/search-index.js"
import * as searchIndex from "./sqlite/search-index.js"
import type { StemsFill, StemsState } from "./sqlite/stems.js"
import * as stems from "./sqlite/stems.js"
import { fillStems } from "./sqlite/stems-fill.js"
import { write } from "./sqlite/transaction.js"
import * as words from "./sqlite/words.js"

/** What one upkeep slice built, row by row. */
export interface SearchUpkeep {
  messages: number
  stems: number
  notes: number
  events: number
  mail: number
  memories: number
  tasks: number
  meetings: number
  terms: number
  /** Nothing is left: every index is current. */
  done: boolean
}

/** Rows a search does not find by their words yet, by the kind searched; zeros are left out. */
export type NotIndexed = Partial<
  Record<"messages" | "notes" | "events" | "mail" | "memories" | "tasks" | "meetings", number>
>

/** How long a sync's last step may spend on the indexes its rows queued; `serve` and `store migrate` do the rest. */
export const AFTER_SYNC_MS = 2_000

/** A sync's last step: the indexes the rows it saved queued, so the next search finds them by their words. */
export const indexAfterSync = (
  store: { searchIndex: Pick<SearchIndexStore, "upkeep"> },
  { budgetMs = AFTER_SYNC_MS, signal }: { budgetMs?: number; signal?: AbortSignal } = {},
): Promise<SearchUpkeep> => {
  const stop = Date.now() + budgetMs
  return store.searchIndex.upkeep({ until: () => signal?.aborted === true || Date.now() >= stop })
}

/** How long closing a writable store may spend indexing the rows it queued. */
export const CLOSE_MS = 1_000

/**
 * The last step of a writable store's life: the rows its writes queued, so a note just added is found by its words
 * at once. The typo vocabulary waits for the next upkeep: its scan reads every source's words.
 */
export const indexBeforeClose = async (searchIndex: Pick<SearchIndexStore, "upkeep">): Promise<void> => {
  const stop = Date.now() + CLOSE_MS
  // A store that cannot index now still closes: the rows stay queued, and a search counts them as not indexed.
  await searchIndex.upkeep({ until: () => Date.now() >= stop, terms: false, people: false }).catch(() => undefined)
}

const UPKEEP_CORPORA = { events: CORPORA.event, memories: CORPORA.memory, tasks: CORPORA.task } as const

const pendingOf = (database: Parameters<typeof corpusIndexState>[0], corpus: { type: string; queued?: string }) =>
  Number(
    database
      .prepare(`SELECT count(*) AS n FROM ${corpus.type}_index_pending WHERE indexable_type = ?`)
      .get(corpus.queued ?? corpus.type)?.n ?? 0,
  )

/** @experimental */
export interface SearchIndexStore {
  /** Of `terms`, those the index knows as a word or the beginning of one. */
  knownTerms(terms: string[]): Promise<Set<string>>
  /** Known words sharing these trigrams, within the lengths, most shared first; `near` drops one before its lookup. */
  termCandidates(
    trigrams: string[],
    lengths: { shortest: number; longest: number },
    near?: (term: string) => boolean,
  ): Promise<{ term: string; docs: number }[]>
  /** The typo vocabulary of mail alone: a mail search corrects a word only to a word some mail holds. */
  mailVocabulary(): Vocabulary
  /** How far the word index is built; `undefined` on a file before it existed. */
  searchIndexState(): Promise<SearchIndexState | undefined>
  /**
   * Builds the word index towards "ready" in short batches — the normalized text, the messages up to
   * the watermark, the typo vocabulary — until done or `until` says stop. Each batch is its own write.
   */
  fillSearchIndex(options?: { until?: () => boolean }): Promise<SearchIndexFill>
  /** How far the stems are built, and by which stemmer choices; `undefined` on a file before they existed. */
  stemsState(): Promise<StemsState | undefined>
  /** Of these stems, those some message's words were stemmed to. */
  heldStems(stems: string[]): Promise<Set<string>>
  /** For each word, the chats whose title and the people whose name hold it, in any form of its stem. */
  wordHolders(words: readonly string[], stem?: (token: string) => string): Promise<WordHolders[]>
  /**
   * Builds the stems towards "ready" in short batches until done or `until` says stop; never rebuilds. Then the
   * voice-note transcripts written since, which are few, so they keep up with any stemmer choice.
   */
  fillStems(options?: { until?: () => boolean }): Promise<StemsFill>
  /**
   * The stemmer choices saved in the store for every profile, tg and MAX; `undefined` while the defaults
   * apply, `null` when a newer tool saved one this build does not know.
   */
  stemmers(): Promise<Stemmers | null | undefined>
  /** Saves them; stems built by other choices wait for `store rebuild` or `store migrate`. */
  saveStemmers(stemmers: Stemmers): Promise<void>
  /**
   * Builds every word index a search reads — the messages' words and stems, voice-note transcripts, notes, documents,
   * events, mail, memories, tasks and the typo vocabulary of every source — until done or `until` says stop. Searches
   * never do this: `serve`, `commands --serve` when idle, a sync and `store migrate` do. Nothing on a read-only open.
   * `people` also works out the people's kinds the triggers cleared, so a read-only people search finds them stored.
   * With the LanceDB backend it catches its folders up; `vectors` also rebuilds a missing one and trains its vector
   * index, a step that runs to its end once started (16 s for 455,000 vectors).
   */
  upkeep(options?: {
    until?: () => boolean
    terms?: boolean
    people?: boolean
    vectors?: boolean
  }): Promise<SearchUpkeep>
  /** Rows written since the last upkeep, which a search does not find by their words yet; cheap, every search asks. */
  notIndexed(): Promise<NotIndexed>
  /** What `search all --later` reads: a hit's record, how rare its words are, and the records written after it. */
  later(): LaterIndex
}

export const searchIndexStoreOver = (context: StoreContext): SearchIndexStore => {
  const { database } = context
  const stemmerFor = stems.stemmerCache()
  return {
    knownTerms: async (terms) => words.knownTerms(context, terms),
    termCandidates: async (trigrams, lengths, near) =>
      words.termCandidates(context, trigrams, lengths, undefined, near),
    mailVocabulary: () => words.vocabularyOver(context, words.SOURCE_WORDS.mail),
    searchIndexState: async () => searchIndex.searchIndexState(database),
    fillSearchIndex: async ({ until } = {}) =>
      isQueryOnly(database)
        ? { normalized: 0, indexed: 0, terms: 0 }
        : searchIndex.fillSearchIndex(database, { now: context.now, ...(until ? { until } : {}) }),
    stemsState: async () => stems.stemsState(database),
    heldStems: async (held) => stems.heldStems(database, held),
    wordHolders: async (words, stem) => wordHolders(context, words, stem),
    fillStems: async ({ until } = {}) => {
      if (isQueryOnly(database)) return { stemmed: 0, drained: 0 }
      const filled = fillStems(database, { now: context.now, ...(until ? { until } : {}) })
      // Read first: every search asks, and an idle drain must not take the write lock.
      const transcripts = corpusIndexState(database, CORPORA.transcript)
      if (transcripts.wanted !== null && (transcripts.pending > 0 || transcripts.built !== transcripts.wanted))
        drainCorpus(database, CORPORA.transcript, stemmerFor, until ? { until } : {})
      return filled
    },
    stemmers: async () => stems.savedStemmers(database),
    saveStemmers: async (stemmers) => write(database, () => stems.saveStoreStemmers(database, stemmers, context.now())),
    upkeep: async ({ until = () => false, terms = true, people = true, vectors = false } = {}) => {
      const built: SearchUpkeep = {
        messages: 0,
        stems: 0,
        notes: 0,
        events: 0,
        mail: 0,
        memories: 0,
        tasks: 0,
        meetings: 0,
        terms: 0,
        done: false,
      }
      if (isQueryOnly(database)) return built
      const index = searchIndex.fillSearchIndex(database, { now: context.now, until })
      built.messages = index.normalized + index.indexed + index.terms
      const filled = fillStems(database, { now: context.now, until })
      built.stems = filled.stemmed + filled.drained
      const transcripts = until() ? 0 : drainCorpus(database, CORPORA.transcript, stemmerFor, { until })
      built.stems += transcripts
      if (!until()) built.notes = drainNoteIndex(database, stemmerFor, { until })
      for (const [kind, corpus] of Object.entries(UPKEEP_CORPORA) as [keyof typeof UPKEEP_CORPORA, Corpus][])
        if (!until()) built[kind] = drainCorpus(database, corpus, stemmerFor, { until })
      // A person's kind types their mail, and storing it clears their mail's type: kinds first.
      const kinds = !people || (!until() && storeKinds(database))
      if (!until()) {
        built.mail = drainEmailIndex(database, stemmerFor, until)
        storeMailTypes(database, until)
      }
      for (const { id } of database
        .prepare("SELECT DISTINCT account_id AS id FROM meetings WHERE deleted_at IS NULL ORDER BY account_id")
        .all()) {
        if (until()) break
        built.meetings += await meetingIndexFor(context)(Number(id), until)
      }
      // The vocabulary scan reads every source's word list, so it runs only after new words came in, or once a process.
      // Messages keep their own word list, and `serve` stores them all day: a new one must not start the scan again.
      const scan = termsScanOf(database)
      const { notes, events, mail, memories, tasks, meetings } = built
      if (transcripts + notes + events + mail + memories + tasks + meetings > 0)
        Object.assign(scan, { current: false, cursor: words.sourceTermsCursor() })
      if (terms && !scan.current && !until()) {
        built.terms = words.fillSourceTerms(database, { until, cursor: scan.cursor })
        if (scan.cursor.finished) Object.assign(scan, { current: true, cursor: words.sourceTermsCursor() })
      }
      const lance = lanceOf(database)
      if (lance && !until()) await (vectors ? lance.build({ until }) : lance.catchUp(until)).catch(() => undefined)
      built.done = kinds && !until() && Object.keys(notIndexedOf(database)).length === 0
      return built
    },
    notIndexed: async () => notIndexedOf(database),
    later: () => laterIndexOver(database),
  }
}

/** One meeting account's word index, a batch per write, as `search meetings` built it before it stopped writing. */
const meetingIndexFor = (context: StoreContext) => {
  const index = meetingHitIndexOver(context)
  return async (accountId: number, until: () => boolean): Promise<number> => {
    let done = 0
    for (;;) {
      if (until()) return done
      const { indexed, remaining } = await index.indexSearch({ accountId, limit: 200, maxReadBytes: 64 * 1024 ** 2 })
      done += indexed
      if (remaining === 0 || indexed === 0) return done
    }
  }
}

/**
 * Per store file, whether the scan of every source's words for the typo vocabulary found nothing new since the last
 * words came in, and where an unfinished scan stopped. By file, not connection: `serve` opens the store anew for each
 * upkeep slice, and a mark on the connection was lost every time, so the scan ran in every slice.
 */
interface TermsScan {
  current: boolean
  cursor: words.SourceTermsCursor
}
const termsScans = new Map<string, TermsScan>()
const memoryScans = new WeakMap<object, TermsScan>()

const termsScanOf = (database: StoreContext["database"]): TermsScan => {
  const file = String(database.prepare("PRAGMA database_list").get()?.file ?? "")
  const known = file ? termsScans.get(file) : memoryScans.get(database)
  if (known) return known
  const scan = { current: false, cursor: words.sourceTermsCursor() }
  if (file) termsScans.set(file, scan)
  else memoryScans.set(database, scan)
  return scan
}

const notIndexedOf = (database: StoreContext["database"]): NotIndexed => {
  const state = searchIndex.searchIndexState(database)
  const counts: NotIndexed = {
    messages: state ? Math.max(0, state.watermark - state.filledThrough) + state.pendingNormalization : 0,
    notes: pendingOf(database, CORPORA.document) + pendingOf(database, CORPORA.note),
    events: pendingOf(database, CORPORA.event),
    mail: pendingOf(database, CORPORA.email),
    memories: pendingOf(database, CORPORA.memory),
    tasks: pendingOf(database, CORPORA.task),
    meetings: Number(database.prepare("SELECT count(*) AS n FROM meeting_index_pending").get()?.n ?? 0),
  }
  return Object.fromEntries(Object.entries(counts).filter(([, n]) => (n ?? 0) > 0)) as NotIndexed
}
