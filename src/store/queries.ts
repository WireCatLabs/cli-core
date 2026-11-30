import type { Page } from "../domain/models.js"
import type { QueryExecution } from "../search/lucene/resolved.js"
import { type AdminStoreRequest, type AdminStoreResult, adminStatisticsQuery } from "./sqlite/admin-statistics.js"
import { type ConversationEligibility, conversationEligibility } from "./sqlite/conversation-eligibility.js"
import { emailHitsByPk } from "./sqlite/emails.js"
import type { QueryGroup, QueryGrouping } from "./sqlite/lucene.js"
import * as lucene from "./sqlite/lucene.js"
import type { StoreContext } from "./sqlite/open.js"
import { type RankedEvidence, type RankingEvidenceRequest, rankingEvidence } from "./sqlite/ranking-evidence.js"
import { type RankedStoreFound, type RankingRequest, rankQuery } from "./sqlite/rankings.js"
import {
  type ChatScope,
  type NewestMessage,
  type ReplyDelay,
  replyDelays,
  type WaitingChat,
  waitingChats,
} from "./sqlite/reply-times.js"
import { titleTrigramsOver } from "./sqlite/title-trigrams.js"
import type { ScoredHit } from "./sqlite/words.js"
import type { AccountKey } from "./store.js"

/** A resolved Lucene query run over the store: hits, counts, rankings and the statistics behind them. @experimental */
export interface QueriesStore {
  matchQuery(execution: QueryExecution): Promise<Page<ScoredHit>>
  /**
   * Mail in `accounts` whose subject holds every 3+ letter piece of `words` at a word's start or inside a word, word
   * starts first, newest first in each, at most `cap`: what the mail's word index cannot find, so it ranks below.
   */
  mailBySubject(words: string, accounts: AccountKey[], cap: number): Promise<ScoredHit[]>
  /** The same matches as `matchQuery`, each counted once, grouped by chat, sender or quarter hour. */
  countQuery(execution: QueryExecution, by: QueryGrouping): Promise<QueryGroup[]>
  /** How many messages match, counted no further than `cap + 1`; `undefined` when only a full search could tell. */
  countMatches(execution: QueryExecution, cap: number): Promise<number | undefined>
  /** The keys of the messages that match, no more than `cap + 1`; `undefined` when only a full search could tell. */
  matchingPks(execution: QueryExecution, cap: number): Promise<number[] | undefined>
  conversationEligibility(execution: QueryExecution): Promise<ConversationEligibility>
  rankQuery(execution: QueryExecution, request: RankingRequest): Promise<RankedStoreFound>
  rankingEvidence(execution: QueryExecution, request: RankingEvidenceRequest): Promise<RankedEvidence>
  adminStatisticsQuery(execution: QueryExecution, request: AdminStoreRequest): Promise<AdminStoreResult>
  /** Every reply in one-to-one chats whose reply falls in the scope's period, with how long it took. */
  replyDelays(scope: ChatScope, who: "me" | "others"): Promise<ReplyDelay[]>
  waitingChats(scope: ChatScope, waits: (newest: NewestMessage) => boolean, cap: number): Promise<WaitingChat[]>
}

export const queriesStoreOver = (context: StoreContext): QueriesStore => {
  return {
    matchQuery: async (execution) => lucene.matchQuery(context, execution),
    mailBySubject: async (words, accounts, cap) => {
      if (!accounts.length) return []
      const held = (await titleTrigramsOver(context).holding("email", words, { cap: cap * 4 })).filter(
        ({ tier }) => tier === "start" || tier === "inside",
      )
      if (!held.length) return []
      const ids = context.database
        .prepare(
          `SELECT e.id FROM emails e JOIN accounts a ON a.id = e.account_id
            WHERE e.id IN (SELECT value FROM json_each(?)) AND e.deleted_at IS NULL
              AND (${accounts.map(() => "(a.provider = ? AND a.external_id = ?)").join(" OR ")})`,
        )
        .all(
          JSON.stringify(held.map(({ id }) => id)),
          ...accounts.flatMap(({ provider, account }) => [provider, account]),
        )
      const kept = new Set(ids.map(({ id }) => Number(id)))
      const order = held
        .map(({ id }) => id)
        .filter((id) => kept.has(id))
        .slice(0, cap)
      return emailHitsByPk(context.database, order).map((hit) => ({
        ...hit,
        score: null,
      }))
    },
    countQuery: async (execution, by) => lucene.countQuery(context, execution, by),
    countMatches: async (execution, cap) => lucene.countMatches(context, execution, cap),
    matchingPks: async (execution, cap) => lucene.matchingPks(context, execution, cap),
    conversationEligibility: async (execution) => conversationEligibility(context, execution),
    rankQuery: async (execution, request) => rankQuery(context, execution, request),
    rankingEvidence: async (execution, request) => rankingEvidence(context, execution, request),
    adminStatisticsQuery: async (execution, request) => adminStatisticsQuery(context, execution, request),
    replyDelays: async (scope, who) => replyDelays(context, scope, who),
    waitingChats: async (scope, waits, cap) => waitingChats(context, scope, waits, cap),
  }
}
