import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseLucene } from "@wirecat/cli-base/query"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { SourceFile } from "../documents.js"
import type { Message } from "../domain/models.js"
import { useProviders } from "../domain/providers.js"
import { sampleMeeting } from "../meetings/testing/index.js"
import { SEARCH_QUERY } from "../search/lucene/types.js"
import { wordsQueryOf } from "../search/words-query.js"
import { type AccountKey, type MessageStore, openStore } from "../store/store.js"
import { syncTracker } from "../tracker/index.js"
import { exampleTrackerRows, fakeTrackerSource } from "../tracker/testing/index.js"
import { documentIngestion } from "./documents/ingestion.js"
import { documentKnowledge } from "./documents/knowledge.js"
import { searchEvents } from "./events-search.js"
import { listDocuments } from "./listings.js"
import { searchMeetingHits } from "./meeting-hit-search.js"
import { searchMemoriesQuery } from "./memories-search.js"
import { searchNotes } from "./notes-search.js"
import { type SearchedResource, searchAll } from "./search-all.js"

/**
 * One table of what every source supports (the owner's rule of 2026-11-29: every entity is searched the same way).
 * A source that stops supporting a feature fails here; a gap still open is listed with its reason, and is checked to
 * still fail, so a fixed gap must leave the list.
 */
type Feature =
  | "whole word"
  | "word start, 3 letters"
  | "word start, 2 letters"
  | "word start, 1 letter"
  | "title piece"
  | "stems"
  | "typo"
  | "-word"
  | '"phrase"'
  | "OR"
  | "wildcard"
  | "question"

interface Doc {
  title: string
  body: string
}
const ASIC: Doc = { title: "AsicMinerValue", body: "Quarterly report from Anastasia about Valencia" }
// "from" and "reports" both, apart, so a phrase is told from its words.
const PLAN: Doc = { title: "Plan draft", body: "From the plan: a draft about reports" }

/** Each feature's query, and which of the two records it must find. */
const FEATURES: Record<Feature, { query: string; finds: ("asic" | "plan")[] }> = {
  "whole word": { query: "anastasia", finds: ["asic"] },
  "word start, 3 letters": { query: "ana", finds: ["asic"] },
  "word start, 2 letters": { query: "an", finds: ["asic"] },
  "word start, 1 letter": { query: "q", finds: ["asic"] },
  "title piece": { query: "miner", finds: ["asic"] },
  stems: { query: "reporting", finds: ["asic", "plan"] },
  typo: { query: "Valencai", finds: ["asic"] },
  "-word": { query: "about -draft", finds: ["asic"] },
  '"phrase"': { query: '"report from"', finds: ["asic"] },
  OR: { query: "anastasia OR draft", finds: ["asic", "plan"] },
  wildcard: { query: "valen*", finds: ["asic"] },
  // No record holds "go": a question finds what holds some of its words, as the docs promise.
  question: { query: "where did Anastasia go in Valencia?", finds: ["asic"] },
}

interface Source {
  seed(store: MessageStore): Promise<void>
  /** The text of each hit: enough to tell the two records apart. */
  find(store: MessageStore, query: string): Promise<string[]>
  /** Features this source does not have yet, each with why. */
  gaps?: Partial<Record<Feature, string>>
}

const STRICT_QUESTION =
  "reads a question as strict words: only search all, search memories and search messages --discover read it by any word"
const documentsOf = new Map<MessageStore, { knowledge: ReturnType<typeof documentKnowledge>; ref: string }>()
const ME: AccountKey = { provider: "telegram", account: "100" }
const NOW = Date.UTC(2026, 10, 29, 12)
const together = ({ title, body }: Doc) => `${title} ${body}`
const lane = (only: SearchedResource, kind?: string) => async (store: MessageStore, text: string) =>
  (await searchAll(store, ME, { text, limit: 20, only: [only], timezone: "UTC" })).items
    .filter((item) => kind === undefined || item.kind === kind)
    .map((item) => `${"title" in item ? (item.title ?? "") : ""} ${item.text ?? ""}`)
const plain = (text: string, what: string) => wordsQueryOf(parseLucene(text, SEARCH_QUERY).root, what)

const message = (id: string, text: string): Message => ({
  id,
  chatId: "7",
  senderId: "200",
  senderName: "alice",
  timestamp: "2026-10-01T10:00:00.000Z",
  editedAt: null,
  text,
  outgoing: false,
  attachments: [],
  replyTo: null,
  forwardedFrom: null,
  reactions: null,
})

const SOURCES: Record<string, Source> = {
  messages: {
    seed: async (store) => {
      await store.chats.saveChats(ME, [
        { id: "7", title: "Chat 7", kind: "group", unreadCount: 0, lastMessageAt: null, participantsCount: null },
      ])
      await store.messages.saveMessages(ME, "7", [message("1", together(ASIC)), message("2", together(PLAN))], {
        via: "history",
      })
    },
    find: lane("messages"),
    gaps: { "title piece": "a message has no title" },
  },
  notes: {
    seed: async (store) => {
      const folder = await store.notes.addFolder({ name: "vault" })
      for (const doc of [ASIC, PLAN])
        await store.notes.saveFileNote({
          folderId: folder.id,
          path: `${doc.title}.md`,
          title: doc.title,
          text: doc.body,
        })
    },
    find: async (store, text) =>
      (await searchNotes(store, text, { limit: 20, timezone: "UTC", env: {} })).items.map(
        (hit) => `${hit.title ?? ""} ${hit.excerpt ?? ""}`,
      ),
    gaps: { question: `search notes ${STRICT_QUESTION}` },
  },
  "documents list": {
    seed: async (store) => {
      const folder = await store.notes.addFolder({ name: "vault" })
      for (const doc of [ASIC, PLAN])
        await store.notes.saveFileNote({
          folderId: folder.id,
          path: `${doc.title}.md`,
          title: doc.title,
          text: doc.body,
        })
    },
    find: async (store, text) =>
      (await listDocuments(store, { text, zone: "UTC", now: NOW, limit: 50, offset: 0 })).items.map(
        (hit) => hit.title ?? "",
      ),
    gaps: { question: `the documents list ${STRICT_QUESTION}` },
  },
  events: {
    seed: async (store) => {
      await store.accounts.registerProvider({ name: "google-calendar", kind: "events", aliases: [], command: "gcal" })
      const accountId = await store.accounts.saveAccount({ provider: "google-calendar", account: "o" }, { name: null })
      const [calendar] = await store.calendar.saveCalendars(
        accountId,
        [{ externalId: "p", title: "Work", timezone: "UTC", accessRole: "owner", primary: true, syncByDefault: true }],
        1,
      )
      await store.calendar.saveEntries(
        calendar?.id as number,
        [ASIC, PLAN].map((doc, at) => ({
          externalId: `e${at}`,
          kind: "single" as const,
          status: "confirmed",
          title: doc.title,
          description: doc.body,
          startsAt: NOW + at * 3_600_000,
          endsAt: NOW + at * 3_600_000 + 1_800_000,
        })),
        1,
      )
    },
    find: async (store, text) =>
      (await searchEvents(store, text, { limit: 20, env: {} })).items.map((hit) => `${hit.title ?? ""} ${hit.excerpt}`),
    gaps: { question: `search events ${STRICT_QUESTION}` },
  },
  meetings: {
    seed: async (store) => {
      const accountId = await store.accounts.saveAccount({ provider: "example", account: "m" }, { name: "M" })
      for (const [at, doc] of [ASIC, PLAN].entries()) {
        const input = sampleMeeting()
        input.meeting.accountId = accountId
        input.meeting.externalId = `m${at}`
        input.meeting.title = doc.title
        const row = input.transcripts[0].rows[0]
        input.transcripts[0].rows.splice(0, input.transcripts[0].rows.length, { ...row, position: 0, text: doc.body })
        input.chat.splice(0)
        await store.meetings.saveMeeting(input)
      }
      let left: { remaining: number }
      do left = await store.meetings.indexSearch({ accountId, limit: 50 })
      while (left.remaining)
    },
    find: async (store, text) =>
      (await searchMeetingHits(store, text, { accountId: 1 })).items.map(
        (hit) => `${hit.source?.title ?? ""} ${hit.text}`,
      ),
    gaps: { question: `search meetings ${STRICT_QUESTION}` },
  },
  memories: {
    seed: async (store) => {
      const note = await store.notes.addNote({ text: "evidence" })
      for (const doc of [ASIC, PLAN])
        await store.memories.add({
          kind: "summary",
          body: together(doc),
          scope: "work",
          evidence: [note.ref],
          author: { bot: "digest-writer", model: "synthetic-model-1" },
        })
    },
    // The path `wcat search memories` takes, so a gap in it fails here.
    find: async (store, text) =>
      (await searchMemoriesQuery(store, text, { limit: 20, env: {} })).items.map(({ memory }) => memory.body),
    gaps: { "title piece": "a memory has no title" },
  },
  // `memories search DOC_ID` of the documents CLIs: one document's memories, through the same service.
  "memories of a document": {
    seed: async (store) => {
      const ingest = documentIngestion(store, {
        collectionName: (account) => `synthetic:${account}`,
        externalId: (id) => id,
        catalogInput: (item: SourceFile) => ({ externalId: item.id, kind: "file", name: item.name, parents: [] }),
        frontMatter: () => ({}),
      })
      const file: SourceFile = {
        id: "doc-a",
        name: "doc-a",
        parents: ["root"],
        mime: "text/plain",
        url: "https://example.invalid/doc-a",
        trashed: false,
        canDownload: true,
      }
      const ref = await ingest.save(
        "synthetic",
        { metadata: file, text: "evidence", markdown: "evidence", tabs: [] },
        "h",
      )
      const knowledge = documentKnowledge(store, async (account) => (await ingest.collection(account, false))?.id)
      for (const doc of [ASIC, PLAN])
        await knowledge.addMemory("synthetic", ref, {
          author: "owner",
          body: together(doc),
          scope: "work",
          kind: "summary",
        })
      documentsOf.set(store, { knowledge, ref })
    },
    find: async (store, text) => {
      const held = documentsOf.get(store)
      if (!held) throw new Error("not seeded")
      return (await held.knowledge.searchMemories("synthetic", held.ref, text)).items.map(({ body }) => body)
    },
    gaps: { "title piece": "a memory has no title" },
  },
  "memories in search all": {
    seed: async (store) => SOURCES.memories?.seed(store),
    find: lane("memories", "memory"),
    gaps: { "title piece": "a memory has no title" },
  },
  posts: {
    seed: async (store) => {
      await store.content.save(
        { provider: "example-site", account: "site" },
        "post",
        [ASIC, PLAN].map((doc, at) => ({ externalId: `p${at}`, ...doc, status: "published" as const })),
        1,
      )
    },
    find: async (store, text) =>
      (await store.content.find(plain(text, "posts"))).items.map(
        (hit) => `${hit.item.record.title ?? ""} ${hit.item.record.body ?? ""}`,
      ),
    gaps: {
      "title piece": "content posts have no title trigram index",
      stems: "content posts have no stems table",
      question: "posts read a question's ? as a wildcard and refuse it",
    },
  },
  deals: {
    seed: async (store) => {
      await store.deals.addPipeline({ name: "Sales", stages: ["Call"], by: "owner" })
      for (const doc of [ASIC, PLAN]) await store.deals.add({ by: "owner", title: together(doc), stage: "Call" })
    },
    find: lane("crm", "deal"),
  },
  "crm files": {
    seed: async (store) => {
      for (const [at, doc] of [ASIC, PLAN].entries())
        await store.crmFiles.save(
          { provider: "example-crm", account: "portal" },
          {
            externalId: `deal:${at}:record:${at}`,
            ownerKind: "deal",
            ownerId: String(at),
            ownerAssignee: null,
            source: "record",
            name: `${doc.title}.pdf`,
            mime: "application/pdf",
            size: 100,
            externalCreatedAt: null,
            localPath: null,
            contentSha256: null,
            text: together(doc),
            extraction: "extracted",
            extractionError: null,
            downloadedBy: "7",
            downloadedAt: 1_000 + at,
          },
        )
    },
    find: lane("crm", "crm_file"),
    gaps: {
      "title piece": "a CRM file's name is not indexed",
      stems: "CRM files have no stems table",
    },
  },
  tracker: {
    seed: async (store) => {
      const rows = exampleTrackerRows()
      await syncTracker(
        fakeTrackerSource({
          rows: {
            ...rows,
            project: [],
            comment: [],
            issue: [ASIC, PLAN].map((doc, at) => ({
              ...(rows.issue[1] as (typeof rows.issue)[number]),
              externalId: `issue-${at}`,
              key: `ENG-${at}`,
              title: doc.title,
              description: doc.body,
              project: undefined,
              updatedAt: NOW + at,
            })),
          },
        }),
        store,
        { provider: "linear", account: "user-1" },
        { now: NOW },
      )
    },
    find: lane("tracker"),
  },
  tasks: {
    seed: async (store) => {
      await store.knowledge.addProject({ name: "Harbour launch", key: "HRB", type: "work" })
      for (const doc of [ASIC, PLAN])
        await store.tasks.create({ project: "HRB", title: doc.title, description: doc.body, type: "chore" }, "owner")
    },
    find: async (store, text) =>
      (await store.tasks.board(parseLucene(text, { defaultField: "text" }), { limit: 50 })).items.map(
        ({ title }) => title,
      ),
    gaps: {
      typo: "tasks list filters in one SQL query, and a correction needs the vocabulary read first",
      question: `tasks list ${STRICT_QUESTION}`,
    },
  },
  business: {
    seed: async (store) => {
      for (const doc of [ASIC, PLAN]) await store.products.add({ by: "owner", name: together(doc) })
    },
    find: lane("business"),
    gaps: {
      stems: "business records match numbers and names: no stems",
      typo: "business records do not correct a misspelt word",
    },
  },
}

const recordsOf = (texts: string[]) =>
  [
    ...new Set(
      texts.flatMap((text) =>
        /asicminer|anastasia|quarterly/iu.test(text) ? ["asic"] : /plan|draft/iu.test(text) ? ["plan"] : ["other"],
      ),
    ),
  ].sort()

for (const [name, source] of Object.entries(SOURCES))
  describe(`search parity: ${name}`, () => {
    let store: MessageStore
    beforeAll(async () => {
      const path = join(mkdtempSync(join(tmpdir(), "parity-")), "store.db")
      store = await openStore({ path, now: () => NOW })
      await source.seed(store)
      await store.searchIndex.upkeep()
    })
    afterAll(async () => {
      await store.close()
      useProviders([])
    })
    for (const [feature, { query, finds }] of Object.entries(FEATURES) as [Feature, (typeof FEATURES)[Feature]][]) {
      const gap = source.gaps?.[feature]
      const check = async () => expect(recordsOf(await source.find(store, query))).toEqual([...finds].sort())
      if (gap === undefined) it(`${feature}: ${query}`, check)
      else it.fails(`${feature}: ${query} — not yet: ${gap}`, check)
    }
  })
