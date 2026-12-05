import { INTERNAL_NOTES } from "../domain/providers.js"
import type { WarmEmbedders } from "../embeddings/embed.js"
import { skipsMeaning } from "../embeddings/engine.js"
import { questionText } from "../search/question-plan.js"
import {
  type AccountKey,
  BUSINESS_FIND_MAX,
  type BusinessHit,
  businessHitTime,
  type MessageStore,
} from "../store/store.js"
import { nearestBusinessRecords } from "./records-meaning.js"
import type { SearchAllItem, SearchAllRecordItem } from "./search-all.js"
import { contentWords, fusedLane, meaningWordsOf, QUICK_WORDS_ONLY, titleWords } from "./search-all-rank.js"

/** The account a hit of the owner's own invoice, product or wallet names: no import made it. */
export const OWN_BUSINESS: AccountKey = { provider: "business", account: INTERNAL_NOTES }

/** Why a query with fields skips the lane: only plain words reach the numbers and names, and meaning. */
export const BUSINESS_WORDS_ONLY =
  "invoices, payments, orders, contracts, subscriptions, products, wallets and wallet transactions are found by the " +
  "words of their numbers, names, lines and descriptions, and payments and wallet transactions by meaning too; " +
  "fields are not read"

export interface BusinessLane {
  items: SearchAllItem[]
  hasMore: boolean
  /** Every account read. */
  read: AccountKey[]
  by: "words" | "words and meaning"
  meaningSkipped?: string
}

/**
 * A hit's account is its source record's. An imported row whose records all moved to other entities keeps its import
 * provider with no account, so it is never taken for the owner's own.
 */
const placeOf = ({ source, imported }: BusinessHit): AccountKey =>
  source ?? (imported === undefined ? OWN_BUSINESS : { provider: imported, account: "" })

const sameAccount = (a: AccountKey, b: AccountKey) => a.provider === b.provider && a.account === b.account

/**
 * The `business` lane: numbers and names folded in memory, each hit titled as its ref reads everywhere else. Payments
 * and statement lines are found by meaning too, once embedded, outside quick and exact; the other kinds by words only.
 */
export const searchBusiness = async (
  store: MessageStore,
  request: { text: string; exact?: boolean; quick?: boolean; env?: NodeJS.ProcessEnv },
  {
    discover,
    window,
    accounts,
    cosines,
    embedders,
    command,
  }: {
    discover: boolean
    window: number
    accounts: AccountKey[] | undefined
    cosines: Map<string, number>
    embedders?: Pick<WarmEmbedders, "get">
    command?: string | undefined
  },
): Promise<BusinessLane> => {
  const { words, anyWord, without } = contentWords(titleWords(request.text, BUSINESS_WORDS_ONLY), discover)
  const found = await store.business.find({
    words,
    anyWord: anyWord || discover,
    ...(without?.length ? { without } : {}),
    limit: Math.min(window, BUSINESS_FIND_MAX),
    ...(accounts === undefined ? {} : { accounts }),
  })
  const itemsOf = async (hits: BusinessHit[], foundBy: SearchAllRecordItem["foundBy"]) => {
    const titles = await store.refs.summaries(hits.map(({ ref }) => ref))
    return hits.map(
      (hit): SearchAllRecordItem => ({
        kind: hit.kind,
        ref: hit.ref,
        ...placeOf(hit),
        title: titles.get(hit.ref)?.title ?? null,
        timestamp: new Date(businessHitTime(hit)).toISOString(),
        text: hit.text,
        review: hit.review,
        ...(hit.source === undefined ? {} : { sourceRecord: hit.source }),
        foundBy,
      }),
    )
  }
  const byWords = await itemsOf(found.items, ["title"])
  const read = accounts ?? [...(await store.business.accounts()), OWN_BUSINESS]
  const asked = meaningWordsOf(discover ? questionText(request.text) : request.text)
  let meaningSkipped: string | undefined
  let near: Awaited<ReturnType<typeof nearestBusinessRecords>> | undefined
  if (request.exact) meaningSkipped = "--exact searches words as written"
  else if (request.quick) meaningSkipped = QUICK_WORDS_ONLY
  else if (asked === undefined) meaningSkipped = "the query names a field, which meaning cannot follow"
  else
    try {
      near = await nearestBusinessRecords(store, asked, {
        kinds: ["payment", "transaction"],
        limit: Math.min(window, BUSINESS_FIND_MAX),
        ...(request.env === undefined ? {} : { env: request.env }),
        ...(command === undefined ? {} : { command }),
        ...(embedders === undefined ? {} : { embedders }),
      })
    } catch (error) {
      if (!skipsMeaning(error)) throw error
      meaningSkipped = error.message
    }
  const skipped = meaningSkipped === undefined ? {} : { meaningSkipped }
  if (near === undefined) return { items: byWords, hasMore: found.hasMore, read, by: "words", ...skipped }
  const scores = new Map(near.map(({ kind, id, score }) => [`${kind}:${id}`, score]))
  const nearHits = (await store.business.hits([...scores.keys()])).filter(
    (hit) =>
      accounts === undefined ||
      (hit.source !== undefined && accounts.some((one) => sameAccount(one, hit.source as AccountKey))),
  )
  const byMeaning = (await itemsOf(nearHits, ["meaning"])).map((hit) => ({ hit, score: scores.get(hit.ref) ?? 0 }))
  const items = fusedLane(byWords, byMeaning, discover, cosines)
  return {
    items: items.slice(0, window),
    hasMore: found.hasMore || items.length > window,
    read,
    by: "words and meaning",
    ...skipped,
  }
}
