import type { ErrorCode } from "@wirecat/cli-base"
import type { Meta, Missing, NextStep } from "@wirecat/cli-base/standards"
import type { InferOutput } from "valibot"
import { hitFiles } from "../../domain/attachments.js"
import { BUSINESS_KINDS, type BusinessKind } from "../../domain/business.js"
import { formatLocator, parseLocator } from "../../domain/locator.js"
import { senderIsMe } from "../../domain/models.js"
import { shownDay } from "../../domain/moment.js"
import { chosenTextModel } from "../../embeddings/models.js"
import type { ENTITIES } from "../../entities/index.js"
import type { SearchTotal } from "../../search/total.js"
import type { ChatCoverage } from "../../services/chat-coverage.js"
import { excerpt } from "../../services/excerpt.js"
import type { FoundMessage, SearchFound } from "../../services/messages.js"
import { MAX_SEARCH_OFFSET } from "../../services/messages-archive-search.js"
import type { MeaningSkipped } from "../../services/messages-discovery.js"
import type { FoundNote, NotesFoundOf } from "../../services/notes-search.js"
import type { SearchAllFound, SearchAllItem, SearchAllRecordItem } from "../../services/search-all.js"
import { heldPeriodLines } from "../../services/search-all-periods.js"
import type { StoredHistorySkip } from "../../store/store.js"
import { type ListBody, listOf } from "../envelope.js"
import { nextStep } from "../steps.js"
import { archiveSummary } from "./archive-summary.js"
import { historyLimitGaps } from "./history-gaps.js"

/** What a source tool's `search all` reads: never mail, which is memo's (docs/dev/TOOL-BOUNDARIES.md). */
export const SOURCE_SEARCHED = ["messages", "notes", "events", "meetings"] as const
export type SourceSearched = (typeof SOURCE_SEARCHED)[number]

/** @experimental */
export type MessageHitItem = InferOutput<(typeof ENTITIES)["message.hit"]>
/** @experimental */
export type NoteHitItem = InferOutput<(typeof ENTITIES)["note.hit"]>
/** @experimental */
export type HitItem = InferOutput<(typeof ENTITIES)["hit"]>

const nonEmpty = <T>(list: T[]): T[] | undefined => (list.length > 0 ? list : undefined)

const defined = <T extends object>(value: T): T =>
  Object.fromEntries(Object.entries(value).filter(([, one]) => one !== undefined)) as T

/** The page a `--page` asks for, as the offset the search services take. */
export const offsetOf = (page: number | undefined, limit: number): number | undefined =>
  page === undefined || page <= 1 ? undefined : (page - 1) * limit

/** Who wrote it and what, the chat's title, the mail's headers: others write them; the owner's own messages too. */
const MESSAGE_HIT_UNTRUSTED = [
  "chat_title",
  "sender_name",
  "excerpt",
  "context.sender_name",
  "context.text",
  "follow_ups.chat_title",
  "follow_ups.sender_name",
  "follow_ups.excerpt",
  "attachments.name",
]
export const MAIL_HIT_UNTRUSTED = [
  "email.subject",
  "email.from.name",
  "email.to.name",
  "email.cc.name",
  "email.bcc.name",
  "email.reply_addresses.name",
]

/** @experimental */
export const messageHitItem = (hit: FoundMessage, query = ""): MessageHitItem => {
  const at = parseLocator(hit.locator)
  const around = hit.thread?.items ?? hit.context
  return defined({
    ref: hit.locator,
    chat_title: hit.chatTitle ?? undefined,
    timestamp: hit.timestamp,
    sender_name: hit.senderName,
    sender_is_me: senderIsMe(hit, at.account),
    excerpt: hit.excerpt ?? excerpt(hit.text, query),
    matched_in: hit.matchedIn,
    score: hit.score ?? undefined,
    match: hit.match,
    corrections: hit.corrections,
    found_in: hit.source,
    discovery: hit.discovery
      ? defined({
          coverage: hit.discovery.coverage,
          matched_terms: hit.discovery.matchedTerms,
          missing_terms: hit.discovery.missingTerms,
          parent: hit.discovery.parent,
          found_by: hit.discovery.foundBy,
          reranker_score: hit.discovery.rerankerScore,
        })
      : undefined,
    email: hit.email
      ? {
          subject: hit.email.subject,
          from: hit.email.from,
          to: hit.email.to,
          cc: hit.email.cc,
          bcc: hit.email.bcc,
          reply_addresses: hit.email.replyTo,
          labels: hit.email.labels,
          thread: hit.email.thread,
          read: hit.email.read,
          flagged: hit.email.flagged,
          mail_type: hit.email.mailType,
          reach: hit.email.reach,
          sender_score: hit.email.senderScore,
        }
      : undefined,
    context: around?.map((one) => ({
      ref: formatLocator({ ...at, message: one.id }),
      timestamp: one.timestamp,
      sender_name: one.senderName,
      text: one.text,
    })),
    follow_ups: hit.followUps?.map((one) => ({
      ref: one.locator,
      chat_title: one.chatTitle ?? null,
      timestamp: one.timestamp,
      sender_name: one.senderName,
      excerpt: excerpt(one.text, query),
    })),
    attachments: nonEmpty(hitFiles(hit.attachments)),
    untrusted: hit.email ? [...MESSAGE_HIT_UNTRUSTED, ...MAIL_HIT_UNTRUSTED] : MESSAGE_HIT_UNTRUSTED,
  })
}

const accountName = ({ provider, account }: { provider: string; account: string }) => `${provider}:${account}`

/** A source left out is an issue by its code; the sentence saying why goes to a person as a note, never here. */
const metaOf = (
  accounts: readonly { provider: string; account: string }[],
  skipped: readonly { source?: string; resource?: string; code: ErrorCode; why?: string }[] = [],
  heldInPart = false,
): Partial<Meta> => ({
  accounts: accounts.map(accountName),
  complete: skipped.length === 0 && !heldInPart,
  ...(skipped.length
    ? {
        issues: skipped.map(({ source, resource, code, why }) => ({
          code,
          // The output standard takes a dotted reason only; the sentence goes to a person as a note.
          ...(why && /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/u.test(why) ? { reason: why } : {}),
          source: source ?? resource ?? "",
        })),
      }
    : {}),
})

const day = (at: string | null) => (at ? shownDay(at) : "no date")

/**
 * What the store holds of a chat that is not complete, in words. A chat that reaches its first message is only
 * behind or has gaps: saying "held from <date> only" would claim older history is missing.
 */
export const heldPhrase = ({ completeness, held }: Pick<ChatCoverage, "completeness" | "held">): string => {
  if (completeness.state === "unknown" || !held.oldestAt) return "never fetched"
  if (!completeness.reachesStart) return `held from ${day(held.oldestAt)} only`
  if (completeness.gaps) return "held from its first message, with gaps"
  return `held from its first message, behind since ${day(held.newestAt)}`
}

/**
 * The steps for chats the store holds only in part. Bounded first, when the answer's window is known, then the whole
 * chat; both name the first chat only, because a download is the owner's call. Counts and dates only, never text.
 */
const chatGaps = (rows: ChatCoverage[], since?: string): { next: NextStep[]; missing: Missing[] } => {
  const open = rows.filter(({ completeness }) => completeness.state !== "complete")
  const [first] = open
  if (!first) return { next: [], missing: [] }
  const held = heldPhrase(first)
  const steps = (args: Record<string, string>, why: string): NextStep => ({
    ...nextStep("messages.sync", { args: { chat: first.chatId, ...args } }),
    why,
  })
  return {
    next: [
      ...(since === undefined ? [] : [steps({ since_time: since }, `${held}; this reads back to ${day(since)}`)]),
      steps({}, "reads the chat back to its first message; a big group can take minutes"),
    ],
    missing: [
      {
        field: "history",
        why: `${open.length} of ${rows.length} chats hold only part of their history; the first is ${held}`,
        step: "messages.sync",
      },
    ],
  }
}

/**
 * What the archive lacked for this answer, and the step that would fill it. From a search's coverage, or from the
 * chats an answer is about (`since` is the start of the window it was asked for).
 * @experimental
 */
export const coverageGaps = (
  found: Pick<SearchFound, "coverage" | "refreshed"> | ChatCoverage[],
  shown = 0,
  since?: string,
): { next: NextStep[]; missing: Missing[] } => {
  if (Array.isArray(found)) return chatGaps(found, since)
  const coverage = found.coverage
  const stale = found.refreshed?.complete === false
  if (!coverage?.next && !stale) return { next: [], missing: [] }
  const chat = coverage?.chat ?? coverage?.attention[0]?.chatId
  return {
    next: chat === undefined ? [] : [nextStep("messages.sync", { args: { chat } })],
    missing: [
      {
        field: "coverage",
        why: stale
          ? "the fetch before searching stopped early, so the answer may be stale"
          : ((coverage && archiveSummary(coverage, shown)) ?? "the local copy may be missing messages"),
        step: "messages.sync",
      },
    ],
  }
}

/** Messages searched by words only, and the step that would add meaning: `--discover` and `search all` alike. */
const messageMeaningGap = (meaning: MeaningSkipped | undefined, field: string) => {
  const next: NextStep[] = []
  if (!meaning) return { next, missing: [] }
  // An import-only provider's CLI has neither command: wcat downloads the model and embeds the messages, and another
  // tool's command is no step of this CLI, so the reason names it.
  const own = meaning.step !== "wcat.sync" && !meaning.imported
  if (own && meaning.step === "models.download")
    next.push(nextStep("models.download", { args: { model: meaning.model } }))
  if (meaning.step === "conversations.rebuild") next.push(nextStep("conversations.rebuild", { args: {} }))
  const why = own
    ? `searched by words only: ${meaning.reason}`
    : `searched by words only: ${meaning.reason}; ${
        meaning.step === "models.download" ? `\`wcat models download ${meaning.model}\`, then ` : ""
      }\`wcat sync\` gives imported messages their vectors`
  return {
    next,
    missing: [{ field, why, ...(own && meaning.step ? { step: meaning.step } : {}) }],
  }
}

/** The pretty note for messages searched by words only, with the command that would add meaning. */
export const meaningNote = (meaning: MeaningSkipped, command: string): string => {
  const embed = meaning.imported
    ? "`wcat sync` gives imported messages their vectors"
    : `\`${command} conversations rebuild\` gives messages their vectors`
  const step =
    meaning.step === "models.download"
      ? ` — \`${meaning.imported ? "wcat" : command} models download ${meaning.model}\`, then ${embed}`
      : meaning.step === "conversations.rebuild"
        ? ` — ${embed}, a batch a run`
        : meaning.step === "wcat.sync"
          ? " — `wcat sync` gives imported messages their vectors"
          : ""
  return `meaning search not used: ${meaning.reason}${step}`
}

/** The terminal's tag on the header line of a find the search showed from the server and did not store. */
export const NOT_STORED = " · server"

/** The step that stores what a search showed from the messenger's server without storing it. */
const storeStep = (items: readonly { source?: string }[], query: string): NextStep[] => {
  const waiting = items.filter(({ source }) => source === "server").length
  if (!waiting || query === "") return []
  return [
    {
      ...nextStep("messages.sync", { args: { query } }),
      why: `${waiting} of these finds are on the messenger's server, not stored; this stores them, and a search then finds them in the store`,
    },
  ]
}

const gapsOf = (found: SearchFound): { next: NextStep[]; missing: Missing[] } => {
  const { next, missing } = coverageGaps(found, found.items.length)
  const building =
    !found.wordsReady || (found.query?.stemming?.applied === false && found.query.stemming.reason === "building")
  if (building) {
    next.push(nextStep("store.migrate", { args: {} }))
    missing.push({
      field: "text",
      why: found.wordsReady
        ? "other forms of words are not searched while their index is built"
        : "the word index is still being built",
      step: "store.migrate",
    })
  }
  const meaning = messageMeaningGap(found.meaningSkipped, "discovery")
  for (const step of meaning.next) next.push(step)
  for (const gap of meaning.missing) missing.push(gap)
  const rerank = found.rerankSkipped
  if (rerank) {
    if (rerank.step === "models.download") next.push(nextStep("models.download", { args: { model: rerank.model } }))
    missing.push({
      field: "discovery",
      why: `not reranked: ${rerank.reason}`,
      ...(rerank.step ? { step: rerank.step } : {}),
    })
  }
  if (found.picturesModel !== undefined) {
    next.push(nextStep("models.download-image", { args: { model: found.picturesModel } }))
    missing.push({
      field: "pictures",
      why: "the picture model is not downloaded, so pictures were not searched by what they show",
      step: "models.download-image",
    })
  }
  return { next, missing }
}

/** The picture lane's hits, after the text hits and not among them. */
const pictureItems = (found: SearchFound): MessageHitItem[] => {
  const shown = new Set(found.items.map(({ locator }) => locator))
  return (found.pictures ?? [])
    .filter(({ locator }) => !shown.has(locator))
    .map(({ locator, timestamp, senderName, senderIsMe, score }) => ({
      ref: locator,
      timestamp,
      sender_name: senderName,
      sender_is_me: senderIsMe,
      matched_in: "picture",
      score,
      untrusted: ["sender_name"],
    }))
}

export interface Paging {
  limit: number
  page?: number
  /** The query and options `page.next` repeats. */
  again?: Record<string, unknown>
  /** Asked for the archive alone where the messenger's server could search too. */
  archiveOnly?: boolean
}

/** "showing 20 of 144", for the human view under a page of hits; `+` when the total is a lower bound. @experimental */
export const shownOf = (shown: number, offset: number, total: SearchTotal | undefined): string | undefined =>
  total === undefined || shown === 0
    ? undefined
    : `showing ${offset + 1}–${offset + shown} of ${total.value}${total.relation === "gte" ? "+" : ""}`

/** `search messages` and `search mail`, CLI and MCP alike. */
export const messagesAnswer = (
  command: string,
  found: SearchFound,
  { limit, page, again, archiveOnly }: Paging,
  query = "",
  skips: StoredHistorySkip[] = [],
): ListBody<MessageHitItem> => {
  const accounts = found.coverage?.accounts ?? found.accounts ?? []
  const gaps = gapsOf(found)
  const limited = historyLimitGaps(skips)
  if (archiveOnly && query !== "" && gaps.missing.length + limited.missing.length > 0)
    gaps.next.unshift(nextStep("search.server", { args: { query, backend: "server" } }))
  return listOf(command, {
    items: [...found.items.map((hit) => messageHitItem(hit, query)), ...pictureItems(found)],
    limit,
    has_more: found.hasMore && (page ?? 1) * limit <= MAX_SEARCH_OFFSET,
    page: page ?? 1,
    ...(found.total ? { total: found.total } : {}),
    ...(again ? { args: again } : {}),
    next: [...storeStep(found.items, query), ...gaps.next, ...limited.next],
    missing: [...gaps.missing, ...limited.missing],
    meta: metaOf(accounts, found.skipped, coverageGaps(found).missing.length > 0 || skips.length > 0),
  })
}

/**
 * A document comes from a shared drive, where others write and edit; a note is the owner's own, in a folder of
 * theirs or written in memo, so it is left unmarked.
 */
const DOCUMENT_HIT_UNTRUSTED = ["title", "excerpt"]

/** @experimental */
export const noteHitItem = (hit: FoundNote): NoteHitItem =>
  defined({ ...hit, untrusted: hit.kind === "document" ? [...DOCUMENT_HIT_UNTRUSTED, "author"] : undefined })

// Numbers and names come from the other side's documents or an import.
const BUSINESS_UNTRUSTED = Object.fromEntries(
  BUSINESS_KINDS.map((kind) => [kind, ["title", "excerpt", "source_record.external_id"]]),
) as Record<BusinessKind, string[]>

/** The text of each kind of `search all` hit that someone other than the owner may have written. */
const ALL_HIT_UNTRUSTED: Record<HitItem["kind"], string[] | undefined> = {
  message: ["title", "excerpt", "sender_name", "attachments.name"],
  mail: ["title", "excerpt", "sender_name", "recipients", "attachments.name"],
  document: [...DOCUMENT_HIT_UNTRUSTED, "sender_name"],
  note: undefined,
  // The organizer's name comes from the invitation; a call's other side from the phone's contacts.
  event: ["title", "excerpt", "sender_name"],
  call: ["title", "excerpt", "sender_name"],
  meeting: ["title", "excerpt", "sender_name"],
  // A CRM's copy is typed by the CRM's users; the owner's own deal is his, but one rule keeps a hit's marking simple.
  deal: ["title", "excerpt"],
  lead: ["title", "excerpt"],
  // A client's file: its name and every word of it are someone else's.
  crm_file: ["title", "excerpt"],
  // Written by the tracker's users, the owner's colleagues or anyone a public issue lets in.
  issue: ["title", "excerpt", "sender_name"],
  project: ["title", "excerpt"],
  issue_comment: ["title", "excerpt", "sender_name"],
  // A pull request and what is said on it: written by whoever the repository lets in.
  change: ["title", "excerpt", "sender_name"],
  review: ["title", "excerpt", "sender_name"],
  code_comment: ["title", "excerpt", "sender_name"],
  release: ["title", "excerpt", "sender_name"],
  ...BUSINESS_UNTRUSTED,
  // A person's name and contact come from their own messages and address books.
  person: ["title", "excerpt"],
  tag: undefined,
  topic: undefined,
  own_project: undefined,
  // Most organizations are named after a sender's company domain.
  organization: ["title", "excerpt"],
  // A memory rests on others' messages, and an agent may have written it from them.
  memory: ["title", "excerpt"],
  post: ["title", "excerpt"],
  // An agent or an import may have written a task from someone else's words.
  task: ["title", "excerpt"],
}

/** Whom the owner's own mail went to, on one line: the person a hit is about when he wrote it. */
const recipientsOf = (item: SearchAllRecordItem): string | undefined => {
  const to = item.email?.to.map(({ name, address }) => name ?? address).filter(Boolean) ?? []
  return to.length ? to.join(", ") : undefined
}

/** @experimental */
export const allHitItem = (item: SearchAllItem): HitItem =>
  item.kind === "meeting"
    ? {
        kind: "meeting",
        ref: item.ref,
        provider: item.provider,
        account: item.account,
        title: item.title,
        timestamp: item.timestamp,
        excerpt: item.text,
        offset_ms: item.startMs,
        scope: item.scope,
        found_by: item.foundBy,
        id: String(item.id),
        ...(item.match === undefined ? {} : { match: item.match, corrections: item.corrections ?? [] }),
        ...(item.cueRef === undefined
          ? {}
          : {
              cue_ref: item.cueRef,
              sender_name: item.speakerName ?? null,
              language: item.language ?? null,
              ...(item.line === undefined ? {} : { line: item.line, lines_total: item.linesTotal }),
            }),
        untrusted: ALL_HIT_UNTRUSTED.meeting,
      }
    : defined({
        kind: item.kind,
        ref: item.ref,
        provider: item.provider,
        account: item.account,
        accounts: item.accounts,
        title: item.title,
        timestamp: item.timestamp,
        url: item.url,
        excerpt: item.text,
        sender_name: item.from?.name,
        sender_is_me: item.senderIsMe,
        sender_is_bot: item.senderIsBot,
        sender_ref: item.from?.ref,
        direction: item.direction,
        recipients: item.senderIsMe ? recipientsOf(item) : undefined,
        found_by: item.foundBy,
        found_in: item.kind === "message" || item.kind === "mail" ? item.source : undefined,
        match: item.match,
        corrections: item.corrections,
        review: item.review,
        source_record:
          item.sourceRecord === undefined
            ? undefined
            : {
                provider: item.sourceRecord.provider,
                account: item.sourceRecord.account,
                external_id: item.sourceRecord.externalId,
              },
        attachments: item.attachments === undefined ? undefined : nonEmpty(item.attachments),
        meeting: item.meeting,
        text_length: item.textLength,
        dated_inside: item.datedInside,
        later: item.later,
        // The other side's name in `direction` is the chat's title, which they chose.
        untrusted:
          item.later || item.direction
            ? [
                ...(ALL_HIT_UNTRUSTED[item.kind] ?? []),
                ...(item.later ? ["later.excerpt"] : []),
                ...(item.direction ? ["direction"] : []),
              ]
            : ALL_HIT_UNTRUSTED[item.kind],
      })

/** Meaning was not searched because the model is not downloaded; `--exact` leaving it out is no gap. */
const meaningGap = (skipped: string | undefined, exact: boolean) =>
  skipped === undefined || exact
    ? { next: [], missing: [] }
    : {
        next: [nextStep("models.download", { args: { model: chosenTextModel().id } })],
        missing: [{ field: "found_by", why: skipped, step: "models.download" }],
      }

/** `search notes`, CLI and MCP alike. */
export const notesAnswer = (
  command: string,
  found: NotesFoundOf,
  { limit, page, again }: Paging,
  exact = false,
): ListBody<NoteHitItem> =>
  listOf(command, {
    items: found.items.map(noteHitItem),
    limit,
    has_more: found.hasMore && found.nextOffset !== undefined,
    page: page ?? 1,
    total: found.total,
    ...(again ? { args: again } : {}),
    ...meaningGap(found.meaning_skipped, exact),
    meta: metaOf(found.accounts, found.skipped),
  })

/**
 * Rows written since the search index was last built: a search never builds it, so it says how many it
 * could not find by their words and names the command that builds it.
 */
export const notIndexedGap = (waiting: SearchAllFound["notIndexed"]) =>
  waiting === undefined
    ? { next: [], missing: [] }
    : {
        next: [
          {
            kind: "command" as const,
            step: "store.migrate",
            command: "store migrate",
            args: {},
            line: waiting.command,
            why: "builds the search index of the rows written since it was last built",
            safe_to_auto_execute: true,
          },
        ],
        missing: [
          {
            field: "items",
            why:
              `${waiting.rows} rows written since the search index was last built are not found by their words yet ` +
              `(${Object.entries(waiting.by)
                .map(([kind, rows]) => `${kind} ${rows}`)
                .join(", ")}); \`${waiting.command}\` builds it`,
          },
        ],
      }

/**
 * What `search all` says of coverage, only when it changes the answer: the query names a period, or nothing was found.
 * Then each account `periods` keeps gets one entry (`meta.accounts` names every one searched), and the archive's own
 * summary (chats never fetched) joins the first messenger's entry; beside hits it never stands alone. A hit list
 * inside every account's period says nothing: the same warning on every search sent agents searching again. The
 * sync that fills a period belongs to the account's own tool, so it is in the sentence, not a step this CLI could run.
 * @experimental
 */
export const periodGaps = (
  found: Pick<SearchAllFound, "periods" | "coverage" | "items">,
): { next: NextStep[]; missing: Missing[]; heldInPart: boolean } => {
  if (found.periods === undefined) return { next: [], missing: [], heldInPart: false }
  const archive = coverageGaps({ coverage: found.coverage }, found.items.length)
  const summary = archive.missing.map(({ why }) => why).join("; ")
  const step = archive.missing.find((one) => one.step)?.step
  const lines = heldPeriodLines(found.periods)
  const first = found.periods.sources.findIndex(({ resource }) => resource === "messages")
  const missing: Missing[] = lines.map((why, at) =>
    at === first && summary
      ? { field: "coverage", why: `${why}; ${summary}`, ...(step ? { step } : {}) }
      : { field: "coverage", why },
  )
  if (first < 0 && summary && !found.items.length)
    missing.push({ field: "coverage", why: summary, ...(step ? { step } : {}) })
  return { next: archive.next, missing, heldInPart: archive.missing.length > 0 }
}

/**
 * A `search all` page's hits, the event beside the page (`also`) on the last one: the list envelope takes no field of
 * its own. Every app's `search all` answer maps its hits with this.
 */
export const allHitItems = (found: Pick<SearchAllFound, "items" | "also">): HitItem[] => {
  const items = found.items.map(allHitItem)
  const last = items.at(-1)
  if (!found.also || !last) return items
  const also = {
    ref: found.also.ref,
    kind: found.also.kind === "call" ? ("call" as const) : ("event" as const),
    timestamp: found.also.timestamp,
    title: found.also.title,
  }
  return [...items.slice(0, -1), { ...last, also: [also], untrusted: [...(last.untrusted ?? []), "also.title"] }]
}

/** `search all`, CLI and MCP alike. A meeting account whose index is still being built says so. @experimental */
export const allAnswer = (
  command: string,
  found: SearchAllFound,
  { limit, page, again }: Paging,
  exact = false,
  skips: StoredHistorySkip[] = [],
  /** Kinds the profile's levels kept out of the search, each with why. */
  leftOut: readonly { why: string }[] = [],
): ListBody<HitItem> => {
  const limited = historyLimitGaps(skips)
  const notes = meaningGap(found.notes?.meaningSkipped, exact)
  const messages = messageMeaningGap(found.messages?.meaningSkipped, "found_by")
  const archive = periodGaps(found)
  const waiting = notIndexedGap(found.notIndexed)
  const pendingMeetings = (Array.isArray(found.meetings) ? found.meetings : []).filter(
    ({ indexing }) => indexing === "pending",
  )
  return listOf(command, {
    items: allHitItems(found),
    limit,
    has_more: found.hasMore === true && found.nextOffset !== undefined,
    page: page ?? 1,
    ...(again ? { args: again } : {}),
    next: [
      ...storeStep(
        found.items.flatMap((item) => (item.kind === "meeting" ? [] : [item])),
        typeof again?.query === "string" ? again.query : "",
      ),
      ...notes.next,
      ...messages.next.filter((step) => !notes.next.some((asked) => JSON.stringify(asked) === JSON.stringify(step))),
      ...archive.next,
      ...limited.next,
      ...waiting.next,
      ...(pendingMeetings.length && !waiting.next.length ? [nextStep("store.migrate", {})] : []),
    ],
    missing: [
      ...waiting.missing,
      ...pendingMeetings.map(({ provider, account }) => ({
        field: "items",
        why: `${provider}:${account}: meetings saved since its search index was last built are not found yet`,
        step: "store.migrate",
      })),
      ...notes.missing,
      ...(found.memories?.meaningSkipped === undefined || exact
        ? []
        : [{ field: "found_by", why: `memories by words only: ${found.memories.meaningSkipped}` }]),
      ...(found.posts?.meaningSkipped === undefined || exact
        ? []
        : [{ field: "found_by", why: `posts by words only: ${found.posts.meaningSkipped}` }]),
      ...messages.missing,
      ...archive.missing,
      ...limited.missing,
      ...leftOut.map(({ why }) => ({ field: "items", why })),
      ...(found.unmatched && !found.items.length
        ? [
            {
              field: "items",
              // Meetings are searched apart, so the words were looked up only in the other sources.
              why: `every word must be in one record, and nothing in ${found.searched.filter((one) => one !== "meetings").join(", ")} holds ${found.unmatched.map((word) => `"${word}"`).join(", ")}`,
            },
          ]
        : []),
    ],
    meta: metaOf(found.accounts, found.skipped, archive.heldInPart || skips.length > 0),
  })
}
