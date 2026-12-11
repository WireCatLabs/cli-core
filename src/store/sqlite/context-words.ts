import { type QueryNode, walkQuery } from "@wirecat/cli-base/query"
import type { QueryExecution, ResolvedPredicate } from "../../search/lucene/resolved.js"
import { isStemmed } from "../../search/lucene/resolved.js"
import type { SqlValue } from "../driver.js"
import { fold } from "../normalize.js"
import { type Corpus, ftsMatch, stemMatch } from "./lucene-fields.js"
import type { StoreContext } from "./open.js"
import { trigramPart } from "./trigram-match.js"

/** The chats whose title and the people whose name hold a word: where a message is, and who wrote it. */
export interface WordHolders {
  chats: number[]
  senders: number[]
}

/** A word in more titles or names than this says nothing of where a message is: such a word matches by its text alone. */
export const MOST_HOLDERS = 200

const tokensOf = (text: string): string[] =>
  text
    .normalize("NFC")
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) ?? []

/**
 * For each word, the chats whose title and the identities whose name hold it as a whole word, in its own form or
 * another form of the same stem («выплат» finds «Выплаты авторам»). The trigram indexes narrow; the words decide.
 */
export const wordHolders = (
  { database }: StoreContext,
  words: readonly string[],
  stem: (token: string) => string = (token) => token,
): WordHolders[] =>
  words.map((word) => {
    const typed = tokensOf(word)[0]
    if (typed === undefined) return { chats: [], senders: [] }
    const wanted = stem(typed)
    // The stem is how the word starts in every form; a trigram needs three letters of it.
    const start = [...typed].slice(0, Math.max(3, [...wanted].length)).join("")
    if ([...start].length < 3) return { chats: [], senders: [] }
    const holds = (text: string | null) =>
      tokensOf(text ?? "").some((token) => fold(token) === fold(typed) || stem(token) === wanted)
    const found = (sql: string): number[] => {
      const rows = database.prepare(sql).all(trigramPart(start)) as { id: number; text: string | null }[]
      const ids = rows.filter(({ text }) => holds(text)).map(({ id }) => id)
      return ids.length > MOST_HOLDERS ? [] : ids
    }
    return {
      chats: found(
        `SELECT c.id, c.title AS text FROM chats_fts f JOIN chats c ON c.id = f.rowid
          WHERE chats_fts MATCH ? LIMIT ${MOST_HOLDERS * 5}`,
      ),
      senders: found(
        `SELECT i.id, i.name AS text FROM identities_fts f JOIN identities i ON i.id = f.rowid
          WHERE identities_fts MATCH 'name : ' || ? LIMIT ${MOST_HOLDERS * 5}`,
      ),
    }
  })

const bound = (sql: string, value: unknown) => ({ sql, params: [JSON.stringify(value)] as SqlValue[] })

/** The items whose own text holds any bare word of the query, by words or by stems; none when no word has a context. */
const ownWords = (execution: QueryExecution, corpus: Corpus) => {
  const bare = walkQuery(execution.root as QueryNode).filter(
    (leaf) => leaf.kind === "predicate" && leaf.implicit === true && isStemmed(leaf),
  ) as ResolvedPredicate[]
  if (!bare.some(({ resolution }) => resolution?.context)) return undefined
  const { stemmer } = execution
  const stems = stemmer ? bare.flatMap((leaf) => stemMatch(stemmer, leaf) ?? []) : []
  const words = `SELECT rowid FROM ${corpus.words} WHERE ${corpus.words} MATCH ?`
  return {
    sql: stems.length ? `${words} UNION SELECT rowid FROM ${corpus.stems} WHERE ${corpus.stems} MATCH ?` : words,
    params: [
      `normalized_text : (${bare.map((leaf) => `(${ftsMatch(leaf)})`).join(" OR ")})`,
      ...(stems.length ? [`stems : (${stems.map((one) => `(${one})`).join(" OR ")})`] : []),
    ] as SqlValue[],
  }
}

/**
 * A bare word's chat title, sender's name (a mail's recipients' too) or local date, as a set of item ids (none or one),
 * for an item whose own text holds another word of the query: «реестр выплат авторам» finds «Итоговый реестр уйдёт в
 * банк» in the chat «Выплаты авторам». A mail's subject is its text already.
 */
export const placesOf = (
  execution: QueryExecution,
  corpus: Corpus,
  mail: boolean,
  node: ResolvedPredicate,
  indexed = "",
): { sql: string; params: SqlValue[] }[] => {
  const context = node.resolution?.context
  const own = context && ownWords(execution, corpus)
  if (!context || !own) return []
  const parts = [
    ...(context.chats.length && !mail ? [bound("r.chat_id IN (SELECT value FROM json_each(?))", context.chats)] : []),
    ...(context.senders.length
      ? [bound("r.sender_identity_id IN (SELECT value FROM json_each(?))", context.senders)]
      : []),
    // A mail the owner sent names its person only as a recipient: «бронь корта Арсений» finds the mail to Арсений.
    ...(context.senders.length && mail
      ? [
          bound(
            "r.id IN (SELECT email_id FROM email_recipients WHERE identity_id IN (SELECT value FROM json_each(?)))",
            context.senders,
          ),
        ]
      : []),
    ...(context.dates.length
      ? [
          bound(
            "EXISTS (SELECT 1 FROM json_each(?) d WHERE r.sent_at >= d.value->>0 AND r.sent_at < d.value->>1)",
            context.dates,
          ),
        ]
      : []),
  ]
  if (!parts.length) return []
  return [
    {
      sql: `SELECT r.id FROM ${corpus.rows} r${indexed} WHERE r.id IN (${own.sql}) AND (${parts.map(({ sql }) => sql).join(" OR ")})`,
      params: [...own.params, ...parts.flatMap(({ params }) => params)],
    },
  ]
}
