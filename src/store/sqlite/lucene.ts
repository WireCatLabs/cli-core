import { CliError } from "@wirecat/cli-base"
import type { Page } from "../../domain/models.js"
import { type Automaton, compileAutomaton, type MatchBudget } from "../../search/lucene/automaton.js"
import { isPresence, PRESENCE } from "../../search/lucene/registry.js"
import type { QueryExecution, ResolvedNode, ResolvedPredicate } from "../../search/lucene/resolved.js"
import { isStemmed } from "../../search/lucene/resolved.js"
import { exhausted, outOfTime, QUERY_LIMITS, searchError, sqliteLimit, tooWideTerm } from "../../search/lucene/types.js"
import { type SqlValue, TIME_LIMIT_FUNCTION, TimeLimitReached } from "../driver.js"
import { noMessagesOf, outgoingByChats, pageFromCut, prepareScoped, scopedMessages } from "./candidate-cut.js"
import { placesOf } from "./context-words.js"
import { typeCondition, typesCurrent } from "./email-types.js"
import { emailHitsByPk } from "./emails.js"
import { placeHits } from "./hit-places.js"
import {
  combine,
  FIELD_COMPILERS,
  type FieldScope,
  type Fragment,
  ftsMatch,
  type Leaf,
  MAIL,
  MESSAGES,
  newestRowsOf,
  present,
  quoted,
  SPEECH,
  type TextIndex,
  textOf,
} from "./lucene-fields.js"
import { GROUPS, type QueryGroup, type QueryGrouping } from "./lucene-groups.js"
import type { StoreContext } from "./open.js"
import { hitsByPk } from "./search.js"
import { read } from "./transaction.js"
import { attachmentsOf, type TranscriptPart, transcriptItems, transcriptTerms } from "./transcript-query.js"
import { RARITY_ORDER, withRarity } from "./word-rarity.js"
import type { ScoredHit } from "./words.js"

export { type Corpus, prefixOf } from "./lucene-fields.js"
export type { QueryGroup, QueryGrouping } from "./lucene-groups.js"

export const matchQuery = (context: StoreContext, execution: QueryExecution): Promise<Page<ScoredHit>> =>
  runQuery(context, execution) as Promise<Page<ScoredHit>>
/** Every match counted once, grouped; the work and candidate budgets of a search still apply. */
export const countQuery = (
  context: StoreContext,
  execution: QueryExecution,
  by: QueryGrouping,
): Promise<QueryGroup[]> => runQuery(context, execution, by) as Promise<QueryGroup[]>
/** All matching message keys, without materializing message bodies or imposing a hit-page limit. */
export const queryMessagePks = (context: StoreContext, execution: QueryExecution): Promise<number[]> =>
  runQuery(context, execution, "pks") as Promise<number[]>
/** How many messages match, counting no further than `cap + 1`; `undefined` as `matchingPks` says. */
export const countMatches = (context: StoreContext, execution: QueryExecution, cap: number): number | undefined =>
  matchingPks(context, execution, cap)?.length

/**
 * The keys of the messages that match, no more than `cap + 1`: one SQL query, unranked. `undefined` when a leaf is
 * checked row by row (a preset, a pattern), where it would cost as much as the search itself.
 */
export const matchingPks = (context: StoreContext, execution: QueryExecution, cap: number): number[] | undefined =>
  inTime(() => {
    const { database, corpus, check, where, from, withRanking, ranked, leaves } = compileQuery(context, {
      ...execution,
      newest: true,
    })
    if (leaves.some(({ test }) => test)) return undefined
    if (noMessagesOf(database, corpus, execution.accounts)) return []
    const statement = `${withRanking}SELECT m.id ${outgoingByChats(database, corpus, from, leaves)} WHERE ${where.sql} LIMIT ?`
    const rows = prepareScoped(database, corpus, statement).all(...ranked.params, ...where.params, cap + 1)
    check()
    return rows.map(({ id }) => Number(id))
  }, execution.timeLimitMs)
const timeLimited =
  (limitMs?: number) =>
  (error: unknown): never => {
    if (error instanceof TimeLimitReached) outOfTime(limitMs)
    throw sqliteLimit(error)
  }
const inTime = <T>(work: () => T, limitMs?: number): T => {
  try {
    return work()
  } catch (error) {
    return timeLimited(limitMs)(error)
  }
}
const compileQuery = (context: StoreContext, execution: QueryExecution, boundedAttachments = false) => {
  const { database } = context
  const corpus = execution.corpus === "mail" ? MAIL : MESSAGES
  const mail = corpus === MAIL
  if (mail && (execution.conversationIds || execution.conversationSince !== undefined))
    throw new CliError("validation_error", "mail has no conversations to search within")
  const limitMs = execution.timeLimitMs ?? QUERY_LIMITS.milliseconds
  const started = context.now() - (execution.spentMs ?? 0)
  const until = Date.now() + limitMs - (execution.spentMs ?? 0)
  const budget: MatchBudget = { work: 0 }
  let states = 0,
    expansions = 0
  const patterns = new Map<string, Automaton>()
  const expanded = new Map<string, Fragment>()
  const check = () => {
    if (execution.signal?.aborted)
      throw new CliError("validation_error", "search was aborted", { reason: "query.aborted", complete: false })
    if (context.now() - started > limitMs) outOfTime(limitMs)
  }
  const patternOf = (pattern: string, node: ResolvedPredicate) => {
    check()
    const known = patterns.get(pattern)
    if (known) return known
    const automaton = compileAutomaton(pattern, node.span)
    states += automaton.states
    if (states > QUERY_LIMITS.states) exhausted("automaton states")
    patterns.set(pattern, automaton)
    return automaton
  }
  const fragments = new Map<ResolvedPredicate, Leaf>()
  const namedSql = `SELECT att.attachable_id FROM attachments att WHERE ${attachmentsOf(corpus.item)} AND att.id IN (SELECT rowid FROM attachment_name_words WHERE attachment_name_words MATCH ?)`
  const attachmentWords = (match: string, which: "file" | "transcript" | "any") => ({
    sql: `SELECT att.attachable_id FROM attachments att WHERE ${attachmentsOf(corpus.item)}${which === "any" ? "" : ` AND ${which === "file" ? "NOT " : ""}${SPEECH}`} AND att.id IN (SELECT rowid FROM attachment_words WHERE attachment_words MATCH ?)`,
    params: [match] as SqlValue[],
  })
  const transcripts = transcriptTerms(database, execution.root, corpus.item)
  const said = (node: ResolvedPredicate, part?: TranscriptPart) =>
    transcriptItems(
      corpus.item,
      transcripts.get(node) ?? { match: ftsMatch(node), widened: [], from: node.value },
      part,
    )
  /** A bare word also matches a transcript, a file's text, a word of a file's name, and where its item is. */
  const everywhere = (node: ResolvedPredicate, fragment: Fragment, start?: string, forms = !start): Fragment => {
    if (!node.implicit || (fragment.sql === "0" && start === undefined)) return fragment
    const match = start === undefined ? ftsMatch(node) : `${quoted(start)} *`
    const files = attachmentWords(match, start === undefined ? "file" : "any")
    const spoken = forms ? said(node) : undefined
    const named = [files, ...(spoken ? [spoken] : []), { sql: namedSql, params: [match] }]
    const sets = named.concat(placesOf(execution, corpus, mail, node, scopedMessages(database, corpus)))
    const elsewhere = { sql: sets.map(({ sql }) => sql).join(" UNION "), params: sets.flatMap(({ params }) => params) }
    return {
      ...fragment,
      sql: `(${fragment.sql} OR m.id IN (${elsewhere.sql}))`,
      params: [...fragment.params, ...elsewhere.params],
      elsewhere,
    }
  }
  let current: boolean | undefined
  const fields: FieldScope = {
    database,
    execution,
    corpus,
    mail,
    boundedAttachments,
    budget,
    check,
    patternOf,
    expanded,
    attachmentWords,
    transcripts: (node) => said(node),
    everywhere,
    expand: (count) => {
      expansions += count
      return expansions
    },
    mailTypes: (filter) => {
      current ??= typesCurrent(database)
      return typeCondition(database, filter, current, check)
    },
  }
  const createLeaf = (node: ResolvedPredicate): Leaf => {
    const compiler = isPresence(node) && PRESENCE.has(node.field) ? present : FIELD_COMPILERS[node.field]
    if (!compiler) return searchError("query.unsupported-field", node.span)
    const compiled = compiler(node, fields)
    if ("node" in compiled) return compiled
    const { fragment, test } = compiled
    return { node, fragment: { ...fragment, sql: `(${fragment.sql})` }, ...(test ? { test } : {}) }
  }
  const compile = (node: ResolvedNode): Fragment => {
    if (node.kind === "predicate") {
      const leaf = createLeaf(node)
      fragments.set(node, leaf)
      return leaf.fragment
    }
    const clauses = node.clauses.map(({ occur, node }) => ({ occur, part: compile(node) }))
    const required = clauses.filter(({ occur }) => occur === "must")
    const optional = clauses.filter(({ occur }) => occur === "should")
    const prohibited = clauses.filter(({ occur }) => occur === "must_not")
    const positive = required.length
      ? combine(
          required.map(({ part }) => part),
          "AND",
        )
      : combine(
          optional.map(({ part }) => part),
          "OR",
        )
    const negatives = prohibited.map(({ part }) =>
      part.exact ? { ...part, sql: `NOT coalesce(${part.sql},0)` } : { sql: "1", params: [], exact: false },
    )
    const result = combine([positive, ...negatives], "AND")
    return { ...result, exact: clauses.every(({ part }) => part.exact) }
  }
  check()
  if (execution.accounts.length === 0) searchError("query.invalid-scope", { start: 0, end: 0 })
  const expression = compile(execution.root)
  const scopeParts = execution.accounts.map(({ provider, account }) => ({
    sql: "ac.provider=? AND ac.external_id=?",
    params: [provider, account],
    exact: true,
  }))
  let scope = combine(scopeParts, "OR")
  if (execution.chat)
    scope = combine(
      [
        scope,
        {
          sql: "ac.provider=? AND ac.external_id=? AND c.external_id=?",
          params: [execution.chat.account.provider, execution.chat.account.account, execution.chat.chatId],
          exact: true,
        },
      ],
      "AND",
    )
  else scope = combine([scope, { sql: "c.searchable=1", params: [], exact: true }], "AND")
  if (execution.senders)
    scope = combine(
      [
        scope,
        combine(
          execution.senders.map(({ provider, id }) => ({
            sql: "i.provider=? AND i.external_id=?",
            params: [provider, id],
            exact: true,
          })),
          "OR",
        ),
      ],
      "AND",
    )
  const timeLimit: Fragment[] = database.timeLimit
    ? [{ sql: `${TIME_LIMIT_FUNCTION}(?)`, params: [until], exact: true }]
    : []
  const { newer, newestOnly } = newestRowsOf(database, corpus.rows, execution.newestRows)
  let where = combine(
    [{ sql: "m.deleted_at IS NULL", params: [], exact: true }, scope, expression, ...timeLimit, ...newestOnly],
    "AND",
  )
  if (execution.conversationIds !== undefined || execution.conversationSince !== undefined) {
    const ids = execution.conversationIds
    where = combine(
      [
        where,
        {
          sql: `m.id IN (SELECT cm.message_id FROM conversation_messages cm JOIN conversations cv ON cv.id=cm.conversation_id JOIN conversation_state cs ON cs.chat_id=cv.chat_id AND cs.current_build=cv.build WHERE 1${ids === undefined ? "" : " AND cv.id IN (SELECT value FROM json_each(?))"}${execution.conversationSince === undefined ? "" : " AND cv.last_at>=?"})`,
          params: [
            ...(ids === undefined ? [] : [JSON.stringify(ids)]),
            ...(execution.conversationSince === undefined ? [] : [execution.conversationSince]),
          ],
          exact: true,
        },
      ],
      "AND",
    )
  }
  if (execution.only)
    where = combine(
      [
        where,
        {
          sql: `m.id IN (SELECT picked.id FROM json_each(?) j CROSS JOIN accounts allowed CROSS JOIN ${mail ? "email_threads" : "chats"} scoped CROSS JOIN ${mail ? "emails" : "messages"} picked
            WHERE (${execution.accounts.map(() => "(allowed.provider=? AND allowed.external_id=?)").join(" OR ") || "0"})
              AND allowed.provider=json_extract(j.value,'$.provider') AND allowed.external_id=json_extract(j.value,'$.account')
              AND scoped.account_id=allowed.id AND scoped.external_id=json_extract(j.value,'$.chatId')
              AND picked.${mail ? "email_thread_id" : "chat_id"}=scoped.id AND picked.external_id=json_extract(j.value,'$.id'))`,
          params: [JSON.stringify(execution.only), ...execution.accounts.flatMap((key) => [key.provider, key.account])],
          exact: true,
        },
      ],
      "AND",
    )
  const rowsFrom = `FROM ${corpus.rows} m`
  const joinedFrom = `${rowsFrom} JOIN ${corpus.threads} c ON c.id=m.chat_id JOIN accounts ac ON ac.id=m.account_id LEFT JOIN identities i ON i.id=m.sender_identity_id`
  let baseFrom = joinedFrom
  const requiredText = (node: ResolvedNode, index: TextIndex = "fts", partial = false): string | undefined => {
    if (node.kind === "predicate") return textOf(fragments.get(node)?.fragment, index)
    const required = node.clauses.filter(({ occur }) => occur === "must")
    const optional = node.clauses.filter(({ occur }) => occur === "should")
    if (required.length) {
      const parts = required.flatMap(({ node }) => requiredText(node, index, partial) ?? [])
      return parts.length ? parts.map((part) => `(${part})`).join(" AND ") : undefined
    }
    const parts = optional.flatMap(({ node }) => requiredText(node, index, partial) ?? [])
    const whole = partial || parts.length === optional.length
    return parts.length && whole ? parts.map((part) => `(${part})`).join(" OR ") : undefined
  }
  const stemmed = [...fragments.keys()].some(isStemmed)
  // A word found only in a file is not in the word index, so neither may filter: they rank, joined LEFT.
  const elsewhere = [...fragments.values()].some(({ fragment }) => fragment.elsewhere)
  const rankMatch = stemmed || elsewhere ? undefined : requiredText(execution.root)
  if (execution.chat && !rankMatch && !stemmed && !elsewhere) {
    baseFrom = `FROM ${corpus.threads} c JOIN accounts ac ON ac.id=c.account_id CROSS JOIN ${corpus.rows} m LEFT JOIN identities i ON i.id=m.sender_identity_id`
    where = combine([{ sql: "m.chat_id=c.id", params: [], exact: true }, where], "AND")
  }
  // A stemmed search starts from the messages its indexes name, read by key; without it SQLite walks every
  // message of the account and tests each against the index sets.
  const driverOf = (node: ResolvedNode): { sql: string; params: SqlValue[] } | undefined => {
    if (node.kind === "predicate") {
      const { fts, stems, elsewhere: other, begins } = fragments.get(node)?.fragment ?? {}
      if (fts === undefined) return undefined
      const words = `SELECT rowid AS id FROM ${corpus.words} WHERE ${corpus.words} MATCH ?${newer}`
      const own =
        isStemmed(node) && stems
          ? {
              sql: `${words} UNION SELECT rowid FROM ${corpus.stems} WHERE ${corpus.stems} MATCH ?${newer}`,
              params: [`normalized_text : (${begins ?? fts})`, `stems : (${stems})`] as SqlValue[],
            }
          : { sql: words, params: [`normalized_text : (${begins ?? fts})`] as SqlValue[] }
      return other ? { sql: `${own.sql} UNION ${other.sql}`, params: [...own.params, ...other.params] } : own
    }
    const required = node.clauses.filter(({ occur }) => occur === "must")
    const optional = node.clauses.filter(({ occur }) => occur === "should")
    const parts = required.length
      ? required.flatMap(({ node }) => driverOf(node) ?? [])
      : optional.map(({ node }) => driverOf(node))
    if (!parts.length || parts.some((part) => part === undefined)) return undefined
    const sets = parts as { sql: string; params: SqlValue[] }[]
    return {
      sql: sets.map(({ sql }) => `SELECT id FROM (${sql})`).join(required.length ? " INTERSECT " : " UNION "),
      params: sets.flatMap(({ params }) => params),
    }
  }
  const driver = stemmed || elsewhere ? driverOf(execution.root) : undefined
  const filtered = where
  if (driver) where = combine([{ sql: "m.id=d.id", params: [], exact: true }, where], "AND")
  const from = rankMatch
    ? baseFrom.replace(rowsFrom, `FROM ${corpus.words} f CROSS JOIN ${corpus.rows} m`)
    : driver
      ? baseFrom.replace(rowsFrom, `FROM d CROSS JOIN ${corpus.rows} m`)
      : baseFrom
  if (rankMatch)
    where = combine(
      [
        {
          sql: `${corpus.words} MATCH ? AND f.rank MATCH 'bm25(1.0, 0.0)' AND m.id=f.rowid`,
          params: [`normalized_text : (${rankMatch})`],
          exact: true,
        },
        where,
      ],
      "AND",
    )
  // A stemmed search ranks by stems but must not filter by them, so its ranking is a set computed once and
  // joined LEFT; joined row by row, the same query took 420 ms instead of 5 at 100k (stemming gate).
  // One word without stems (a word's start) or without any indexed form must not cost the others their bm25.
  const byStems = stemmed ? requiredText(execution.root, "stems") : undefined
  const ranking = byStems ?? (stemmed || elsewhere ? requiredText(execution.root, "fts", true) : undefined)
  const rankIndex = { table: byStems ? corpus.stems : corpus.words, column: byStems ? "stems" : "normalized_text" }
  const exactTier = stemmed && !execution.stemsOnly ? requiredText(execution.root) : undefined
  // Whole words, then the words they begin, then the other forms by their stems.
  const beginsTier = exactTier && requiredText(execution.root, "begins")
  const ranked: { sql: string[]; params: SqlValue[] } = driver
    ? { sql: [`d(id) AS MATERIALIZED (${driver.sql})`], params: [...driver.params] }
    : { sql: [], params: [] }
  if (ranking && !execution.newest) {
    ranked.sql.push(
      `f(id, rank) AS MATERIALIZED (SELECT rowid, bm25(${rankIndex.table}, 1.0, 0.0) FROM ${rankIndex.table} WHERE ${rankIndex.table} MATCH ?${newer})`,
    )
    ranked.params.push(`${rankIndex.column} : (${ranking})`)
  }
  // Among hits the message text does not hold: a transcript as typed, in another form, then a file's name, a file's
  // text, and last a garbled spelling. bm25 scores of different indexes do not compare, and a long spreadsheet must
  // not crowd out what was said.
  const placeNodes = [...fragments.values()].flatMap(({ node, fragment }) =>
    fragment.elsewhere && fragment.fts ? [node] : [],
  )
  const places = placeNodes.map(ftsMatch)
  if (places.length && !execution.newest) {
    const spoken = (part: TranscriptPart, tier: number) =>
      placeNodes.map((node) => {
        const one = said(node, part)
        return { sql: `SELECT attachable_id, ${tier} FROM (${one.sql})`, params: one.params }
      })
    const parts = [...spoken("forms", 2), ...spoken("widened", 5)]
    ranked.sql.push(
      `s(id, tier) AS MATERIALIZED (SELECT att.attachable_id, min(CASE WHEN ${SPEECH} THEN 1 ELSE 4 END) FROM attachments att WHERE ${attachmentsOf(corpus.item)} AND att.id IN (SELECT rowid FROM attachment_words WHERE attachment_words MATCH ?) GROUP BY att.attachable_id UNION ALL SELECT attachable_id, 3 FROM (${namedSql})${parts.map(({ sql }) => ` UNION ALL ${sql}`).join("")})`,
    )
    ranked.params.push(places.join(" OR "), places.join(" OR "), ...parts.flatMap(({ params }) => params))
  }
  const placeTier = places.length && !execution.newest ? "coalesce((SELECT min(tier) FROM s WHERE s.id=m.id), 6)," : ""
  const rarity =
    execution.rareWordsFirst &&
    !execution.newest &&
    !mail &&
    withRarity(database, corpus.words, [...fragments.values()], ranked)
  if (exactTier) {
    ranked.sql.push(`x(id) AS MATERIALIZED (SELECT rowid FROM ${corpus.words} WHERE ${corpus.words} MATCH ?${newer})`)
    ranked.params.push(`normalized_text : (${exactTier})`)
  }
  const beginsOrder = beginsTier && beginsTier !== exactTier ? "m.id IN (SELECT id FROM b) DESC," : ""
  if (beginsOrder) {
    ranked.sql.push(`b(id) AS MATERIALIZED (SELECT rowid FROM ${corpus.words} WHERE ${corpus.words} MATCH ?${newer})`)
    ranked.params.push(`normalized_text : (${beginsTier})`)
  }
  const withRanking = ranked.sql.length ? `WITH ${ranked.sql.join(", ")} ` : ""
  // Joined, not read by a subquery: inside a window SQLite scanned the whole set once per row.
  const rankedFrom = `${ranking && !execution.newest ? `${from} LEFT JOIN f ON f.id=m.id` : from}${rarity ? " LEFT JOIN rarity ON rarity.id=m.id" : ""}`
  const exactColumn = exactTier ? ", m.id IN (SELECT id FROM x) AS exact" : ""
  const relevance = rankMatch ? "f.rank" : ranking && !execution.newest ? "f.rank" : "NULL"
  const tiers = (rare: string) =>
    execution.newest
      ? ""
      : rankMatch
        ? `${rare}f.rank,`
        : `${exactTier ? "m.id IN (SELECT id FROM x) DESC," : ""}${beginsOrder}${ranking ? `f.rank IS NULL, ${placeTier}${rare}f.rank,` : `${placeTier}${rare}`}`
  const ties = "m.sent_at DESC, ac.provider, ac.external_id, c.external_id, m.external_id DESC"
  const order = `${tiers(rarity ? RARITY_ORDER : "")}${ties}`
  // Rarity picks a chat's hits; today's order picks the chats. Rare words of big groups otherwise filled the page,
  // and a small chat's answer fell past it.
  const acrossChats = `${tiers("")}${ties}`
  // The keys of the order that read no message row: a cut of the candidates by them keeps every page as it is.
  const indexOrder = rarity || execution.newest ? undefined : tiers("").replace(/,$/, "")
  const leaves = [...fragments.values()]
  const exact = leaves.filter(({ test }) => test === undefined)
  const projection = exact.map(({ fragment }, index) => `coalesce(${fragment.sql},0) AS q${index}`).join(",")
  const projectionParams = exact.flatMap(({ fragment }) => fragment.params)
  const evaluate = (node: ResolvedNode, row: Record<string, unknown>, text: string, attachments: string[]): boolean => {
    if (node.kind === "predicate") {
      const leaf = fragments.get(node) as Leaf
      return leaf.test ? leaf.test(text, attachments) : Number(row[`q${exact.indexOf(leaf)}`]) === 1
    }
    const must = node.clauses.filter(({ occur }) => occur === "must")
    const should = node.clauses.filter(({ occur }) => occur === "should")
    const not = node.clauses.filter(({ occur }) => occur === "must_not")
    return (
      (must.length
        ? must.every(({ node }) => evaluate(node, row, text, attachments))
        : should.length > 0 && should.some(({ node }) => evaluate(node, row, text, attachments))) &&
      not.every(({ node }) => !evaluate(node, row, text, attachments))
    )
  }
  const grouped = (by: QueryGrouping, sql: string, params: SqlValue[], source: string, prefix = ""): QueryGroup[] => {
    const group = GROUPS[by]
    const statement = `${prefix}SELECT ${group.select}, count(*) AS count ${source} WHERE ${sql} GROUP BY ${group.key}`
    return prepareScoped(database, corpus, statement)
      .all(...params)
      .map((row) => ({
        ...(row.provider == null ? {} : { provider: String(row.provider), account: String(row.account) }),
        id: row.id == null ? null : String(row.id),
        name: row.name == null ? null : String(row.name),
        ...(row.outgoing == null ? {} : { outgoing: Number(row.outgoing) === 1 }),
        count: Number(row.count),
      }))
  }
  const placed = (found: ReturnType<typeof hitsByPk>, pks: number[]) =>
    placeHits(database, corpus, [...fragments.values()], transcripts, found, pks)
  const hits = (pks: number[]) =>
    placed(mail ? emailHitsByPk(database, pks) : hitsByPk(context, pks), pks) as ReturnType<typeof hitsByPk>
  return {
    corpus,
    rowsFrom,
    hits,
    database,
    check,
    grouped,
    where,
    from,
    withRanking,
    ranked,
    leaves,
    stemmed,
    exactTier,
    beginsOrder,
    driver,
    baseFrom,
    filtered,
    ranking,
    relevance,
    rankedFrom,
    exactColumn,
    order,
    acrossChats,
    indexOrder,
    placeTier,
    projection,
    projectionParams,
    joinedFrom,
    evaluate,
  }
}

const testedTerms = (leaves: Leaf[]) => leaves.flatMap(({ node, test }) => (test ? [node.value] : []))

interface QuerySelection {
  sql: string
  params: SqlValue[]
}

/** The matcher and its consumer run synchronously in one read snapshot; exact keys stay in SQL. */
export const withQuerySelection = <T>(
  context: StoreContext,
  execution: QueryExecution,
  consume: (selection: QuerySelection, check: () => void) => T,
): T => {
  const { database } = context
  return inTime(
    () =>
      read(database, () => {
        const query = compileQuery(context, execution, true)
        const { check, leaves, where, from, withRanking, ranked } = query
        check()
        let selection: QuerySelection
        if (leaves.every(({ test }) => !test)) {
          selection = {
            sql: `${withRanking}SELECT DISTINCT m.id AS id ${from} WHERE ${where.sql}`,
            params: [...ranked.params, ...where.params],
          }
        } else {
          const candidates = database
            .prepare(
              `${withRanking}SELECT m.id AS id, length(cast(m.text AS BLOB)) AS bytes ${from} WHERE ${where.sql} ORDER BY m.id LIMIT ?`,
            )
            .all(...ranked.params, ...where.params, QUERY_LIMITS.candidates + 1)
          check()
          if (candidates.length > QUERY_LIMITS.candidates) tooWideTerm(testedTerms(leaves), "candidate rows")
          if (candidates.reduce((sum, row) => sum + Number(row.bytes), 0) > QUERY_LIMITS.bodyBytes)
            tooWideTerm(testedTerms(leaves), "body bytes")
          const matched: number[] = []
          for (let offset = 0; offset < candidates.length; offset += 500) {
            check()
            const pks = candidates.slice(offset, offset + 500).map(({ id }) => Number(id))
            const rows = database
              .prepare(
                `SELECT m.id AS id, m.text AS body${query.projection ? `,${query.projection}` : ""},(SELECT json_group_array(att.kind) FROM attachments att WHERE att.attachable_type='${query.corpus.item}' AND att.attachable_id=m.id) AS attachment_kinds ${query.joinedFrom} WHERE m.id IN (${pks.map(() => "?").join(",")})`,
              )
              .all(...query.projectionParams, ...pks)
            for (const row of rows) {
              check()
              const attachments: unknown = JSON.parse(String(row.attachment_kinds))
              if (
                query.evaluate(
                  execution.root,
                  row,
                  String(row.body),
                  Array.isArray(attachments) ? attachments.map(String) : [],
                )
              )
                matched.push(Number(row.id))
            }
          }
          selection = { sql: "SELECT value AS id FROM json_each(?)", params: [JSON.stringify(matched)] }
        }
        const result = consume(selection, check)
        if (
          result !== null &&
          (typeof result === "object" || typeof result === "function") &&
          "then" in result &&
          typeof result.then === "function"
        )
          throw new Error("query selection consumers must run synchronously")
        check()
        return result
      }),
    execution.timeLimitMs,
  )
}

const runQuery = (
  context: StoreContext,
  execution: QueryExecution,
  by?: QueryGrouping | "pks",
): Promise<Page<ScoredHit> | QueryGroup[] | number[]> => {
  try {
    return runCompiled(context, execution, by).catch(timeLimited(execution.timeLimitMs))
  } catch (error) {
    return timeLimited(execution.timeLimitMs)(error)
  }
}

const runCompiled = async (
  context: StoreContext,
  execution: QueryExecution,
  by?: QueryGrouping | "pks",
): Promise<Page<ScoredHit> | QueryGroup[] | number[]> => {
  const compiled = compileQuery(context, execution)
  const {
    corpus,
    rowsFrom,
    hits,
    database,
    check,
    grouped,
    where,
    from,
    withRanking,
    ranked,
    leaves,
    stemmed,
    exactTier,
    beginsOrder,
    driver,
    baseFrom,
    filtered,
    ranking,
    relevance,
    rankedFrom,
    exactColumn,
    order,
    acrossChats,
    indexOrder,
    placeTier,
    projection,
    projectionParams,
    joinedFrom,
    evaluate,
  } = compiled
  if (noMessagesOf(database, corpus, execution.accounts)) return by ? [] : { items: [], hasMore: false }
  if (by === "pks" && leaves.every(({ test }) => !test)) {
    const statement = `${withRanking}SELECT m.id AS id ${from} WHERE ${where.sql}`
    const rows = prepareScoped(database, corpus, statement).all(...ranked.params, ...where.params)
    await new Promise<void>((resolve) => setImmediate(resolve))
    check()
    return rows.map(({ id }) => Number(id))
  }
  if (by && by !== "pks" && leaves.every(({ test }) => !test))
    return grouped(by, where.sql, [...ranked.params, ...where.params], from, withRanking)
  // Exact forms come first, so a page they fill needs neither the stems nor their bm25: for a word in a few
  // percent of messages that was most of the cost (PERF-9). The exact tier is ranked as exact search ranks it.
  const { newest, perChat, rareWordsFirst } = execution
  if (stemmed && exactTier && driver && !newest && !perChat && !rareWordsFirst && leaves.every(({ test }) => !test)) {
    const exactRows = database
      .prepare(
        `SELECT m.id AS id, w.rank AS relevance ${baseFrom.replace(rowsFrom, `FROM ${corpus.words} w CROSS JOIN ${corpus.rows} m`)} WHERE ${corpus.words} MATCH ? AND w.rank MATCH 'bm25(1.0, 0.0)' AND m.id=w.rowid AND ${filtered.sql} ORDER BY w.rank, m.sent_at DESC, ac.provider, ac.external_id, c.external_id, m.external_id DESC LIMIT ?`,
      )
      .all(`normalized_text : (${exactTier})`, ...filtered.params, execution.limit + 1)
    await new Promise<void>((resolve) => setImmediate(resolve))
    check()
    const room = execution.limit + 1 - exactRows.length
    const keys = `${beginsOrder}${ranking ? `f.rank IS NULL, ${placeTier}f.rank,` : placeTier}`
    const otherRows =
      room > 0
        ? pageFromCut(
            compiled,
            { keys: keys.replace(/,$/, ""), notIn: "m.id NOT IN (SELECT id FROM x)" },
            (withRanking) =>
              `${withRanking}SELECT m.id AS id, ${relevance} AS relevance ${rankedFrom} WHERE ${where.sql} AND m.id NOT IN (SELECT id FROM x) ORDER BY ${keys}m.sent_at DESC, ac.provider, ac.external_id, c.external_id, m.external_id DESC LIMIT ?`,
            [...where.params, room],
          )
        : []
    await new Promise<void>((resolve) => setImmediate(resolve))
    check()
    const rows = [
      ...exactRows.map(({ id, relevance }) => ({ id, relevance, exact: true })),
      ...otherRows.map(({ id, relevance }) => ({ id, relevance, exact: false })),
    ]
    return {
      items: hits(rows.slice(0, execution.limit).map(({ id }) => Number(id))).map((hit, index) => ({
        ...hit,
        score: rows[index]?.relevance == null ? null : -Number(rows[index]?.relevance),
        exact: rows[index]?.exact === true,
      })),
      hasMore: rows.length > execution.limit,
    }
  }
  if (leaves.every(({ test }) => !test)) {
    const rows = pageFromCut(
      compiled,
      { keys: indexOrder, notIn: "" },
      (withRanking) =>
        perChat === undefined
          ? `${withRanking}SELECT m.id AS id, ${relevance} AS relevance${exactColumn} ${rankedFrom} WHERE ${where.sql} ORDER BY ${order} LIMIT ?`
          : `${withRanking}SELECT id, relevance${exactColumn ? ", exact" : ""} FROM (SELECT m.id AS id, ${relevance} AS relevance${exactColumn}, ROW_NUMBER() OVER (PARTITION BY m.chat_id ORDER BY ${order}) AS in_chat, ROW_NUMBER() OVER (ORDER BY ${acrossChats}) AS place ${rankedFrom} WHERE ${where.sql}) WHERE in_chat <= ${perChat} ORDER BY place LIMIT ?`,
      [...where.params, execution.limit + 1],
    )
    await new Promise<void>((resolve) => setImmediate(resolve))
    check()
    return {
      items: hits(rows.slice(0, execution.limit).map(({ id }) => Number(id))).map((hit, index) => ({
        ...hit,
        score: rows[index]?.relevance == null ? null : -Number(rows[index]?.relevance),
        ...(exactColumn ? { exact: Number(rows[index]?.exact) === 1 } : {}),
      })),
      hasMore: rows.length > execution.limit,
    }
  }
  const candidates = database
    .prepare(
      `${withRanking}SELECT m.id AS id, m.chat_id AS chat, ${relevance} AS relevance${exactColumn}, length(cast(m.text AS BLOB)) AS bytes ${rankedFrom} WHERE ${where.sql} ORDER BY ${order} LIMIT ?`,
    )
    .all(...ranked.params, ...where.params, QUERY_LIMITS.candidates + 1)
  await new Promise<void>((resolve) => setImmediate(resolve))
  check()
  // A page stops at its last hit, so only what it reads counts; a count or a group reads every candidate.
  const tooWide = (budget: string) => tooWideTerm(testedTerms(leaves), budget)
  if (by && candidates.length > QUERY_LIMITS.candidates) tooWide("candidate rows")
  if (by && candidates.reduce((sum, row) => sum + Number(row.bytes), 0) > QUERY_LIMITS.bodyBytes) tooWide("body bytes")
  let bytesRead = 0
  const found: number[] = []
  const scores = new Map(
    candidates.map((row) => [Number(row.id), row.relevance == null ? null : -Number(row.relevance)]),
  )
  const exactness = new Map(candidates.map((row) => [Number(row.id), Number(row.exact) === 1]))
  const [chatOf, inChat] = [new Map(candidates.map((row) => [Number(row.id), Number(row.chat)])), new Map()]
  const roomInChat = (chat: number) =>
    (inChat.set(chat, (inChat.get(chat) ?? 0) + 1).get(chat) ?? 0) <= (by || !perChat ? Infinity : perChat)
  for (let offset = 0; offset < candidates.length; offset += 500) {
    if (offset > 0) await new Promise<void>((resolve) => setImmediate(resolve))
    check()
    const chunk = candidates.slice(offset, offset + 500)
    bytesRead += chunk.reduce((sum, row) => sum + Number(row.bytes), 0)
    if (bytesRead > QUERY_LIMITS.bodyBytes) tooWide("body bytes")
    const pks = chunk.map(({ id }) => Number(id))
    const rows = database
      .prepare(
        `SELECT m.id AS id,m.text AS body${projection ? `,${projection}` : ""},(SELECT json_group_array(att.kind) FROM attachments att WHERE att.attachable_type='${corpus.item}' AND att.attachable_id=m.id) AS attachment_kinds ${joinedFrom} WHERE m.id IN (${pks.map(() => "?").join(",")})`,
      )
      .all(...projectionParams, ...pks)
    const byPk = new Map(rows.map((row) => [Number(row.id), row]))
    for (const id of pks) {
      check()
      const row = byPk.get(id) as Record<string, unknown>
      const attachments: unknown = JSON.parse(String(row.attachment_kinds))
      if (
        evaluate(execution.root, row, String(row.body), Array.isArray(attachments) ? attachments.map(String) : []) &&
        roomInChat(chatOf.get(id) as number)
      )
        found.push(id)
      if (!by && found.length > execution.limit) break
    }
    if (!by && found.length > execution.limit) break
  }
  if (found.length <= execution.limit && candidates.length > QUERY_LIMITS.candidates) tooWide("candidate rows")
  if (by === "pks") return found
  if (by) return grouped(by, "m.id IN (SELECT value FROM json_each(?))", [JSON.stringify(found)], joinedFrom)
  return {
    items: hits(found.slice(0, execution.limit)).map((hit, index) => ({
      ...hit,
      score: scores.get(found[index] as number) ?? null,
      ...(exactColumn ? { exact: exactness.get(found[index] as number) === true } : {}),
    })),
    hasMore: found.length > execution.limit,
  }
}
