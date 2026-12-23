import { CliError } from "@wirecat/cli-base"
import { formatLocator } from "../../domain/locator.js"
import type { Id } from "../../domain/models.js"
import type { AccountKey } from "../types.js"
import { purgeChats, revisedBy, stricterPrivacy } from "./chats.js"
import { historyStartKey } from "./completeness.js"
import { pointerPairs } from "./entity-types.js"
import { evidenceSignature, resignEvidence, storedEvidenceMetadata } from "./evidence-signature.js"
import { tombstone, writeDerivedReactions } from "./messages.js"
import { targetKey } from "./notes.js"
import type { StoreContext } from "./open.js"
import { markRange, ranges } from "./ranges.js"
import { syncStateOf, writeState } from "./sync.js"
import { write } from "./transaction.js"
import { purgeVectorsOf } from "./vectors.js"

export interface ChatRekey {
  outcome: "renamed" | "merged" | "unchanged"
  /** Messages that moved from the chat stored under the new id into the kept one. */
  messages: number
  /** Messages both chats held under one id; the kept chat's copy stays. */
  duplicates: number
}

export interface ChatRekeys {
  /** How many of the pairs this pass got to, from the first: the rest wait for another pass. */
  taken: number
  applied: { from: Id; to: Id; rekey: ChatRekey }[]
  refused: { from: Id; to: Id; error: unknown }[]
}

const chatRow = (context: StoreContext, accountKey: number, chatId: Id) =>
  context.database.prepare("SELECT * FROM chats WHERE account_id = ? AND external_id = ?").get(accountKey, chatId)

/**
 * Re-points every `<x>_type = type` pointer from one row to another. A pointer the kept row already has (a unique
 * key) is a duplicate and goes. Involvements are derived and recomputed, so they are left for the purge.
 */
const pointerMover = (context: StoreContext, type: "chat" | "message") => {
  const statements = pointerPairs(context.database)
    .filter(({ table }) => table !== "involvements")
    .map(({ table, pointer }) => {
      const where = `WHERE ${pointer}_type = '${type}' AND ${pointer}_id = ?`
      return [
        context.database.prepare(`UPDATE OR IGNORE ${table} SET ${pointer}_id = ? ${where}`),
        context.database.prepare(`DELETE FROM ${table} ${where}`),
      ] as const
    })
  const cited = context.database.prepare(
    "SELECT id, metadata FROM links WHERE kind = 'evidence' AND to_type = ? AND to_id = ?",
  )
  return (from: number, to: number): void => {
    const evidence = cited.all(type, from)
    for (const [move, drop] of statements) {
      move.run(to, from)
      drop.run(from)
    }
    // The kept row is the same source under another id; signed as it is, the next check sees no change.
    const signature = evidenceSignature(context.database, { type, id: to })
    for (const link of evidence)
      resignEvidence(context.database, Number(link.id), signature, context.now(), storedEvidenceMetadata(link.metadata))
  }
}

const renameText = (context: StoreContext, key: AccountKey, accountKey: number, from: Id, to: Id): void => {
  const { database } = context
  database
    .prepare(
      "UPDATE OR REPLACE sync_cursors SET key = substr(key, 1, length(key) - length(?)) || ? WHERE account_id = ? AND key LIKE '%:' || ? AND substr(key, length(key) - length(?) + 1) = ?",
    )
    .run(from, to, accountKey, from, from, from)
  const locator = (chat: Id) => formatLocator({ provider: key.provider, account: key.account, chat, message: "" })
  const [old, renamed] = [locator(from), locator(to)]
  for (const table of ["tasks", "task_pairs"])
    database
      .prepare(
        `UPDATE ${table} SET source_locator = ? || substr(source_locator, length(?) + 1) WHERE substr(source_locator, 1, length(?)) = ?`,
      )
      .run(renamed, old, old, old)
  database
    .prepare("UPDATE tasks SET source_group = ? WHERE source_group = ? AND substr(source_locator, 1, length(?)) = ?")
    .run(to, from, renamed, renamed)
  const relink = database.prepare("UPDATE links SET target_text = ?, target_folded = ? WHERE id = ?")
  for (const row of database
    .prepare("SELECT id, target_text FROM links WHERE to_id IS NULL AND substr(target_text, 1, length(?)) = ?")
    .all(old, old)) {
    const text = renamed + String(row.target_text).slice(old.length)
    relink.run(text, targetKey(text), Number(row.id))
  }
}

/**
 * A person may have one open stay per chat, so an open stay in both chats becomes one. Left behind, the absorbed one
 * would be purged with the observations that moved still pointing at it, and the foreign key refuses the re-key.
 */
const foldOpenStays = (context: StoreContext, kept: number, gone: number): void => {
  const { database } = context
  const pairs = database
    .prepare(
      "SELECT g.id AS gone, k.id AS kept FROM member_stays g JOIN member_stays k ON k.chat_id = ? AND k.identity_id = g.identity_id AND k.left_at IS NULL WHERE g.chat_id = ? AND g.left_at IS NULL",
    )
    .all(kept, gone)
  const fold = database.prepare(
    `UPDATE member_stays SET
       first_seen_at = min(member_stays.first_seen_at, g.first_seen_at),
       last_seen_at = max(member_stays.last_seen_at, g.last_seen_at),
       joined_at = coalesce(min(member_stays.joined_at, g.joined_at), member_stays.joined_at, g.joined_at),
       role = CASE WHEN g.last_seen_at > member_stays.last_seen_at THEN coalesce(g.role, member_stays.role)
         ELSE coalesce(member_stays.role, g.role) END,
       invited_by_identity_id = coalesce(member_stays.invited_by_identity_id, g.invited_by_identity_id),
       updated_at = ?
     FROM (SELECT * FROM member_stays WHERE id = ?) AS g WHERE member_stays.id = ?`,
  )
  const observed = database.prepare("UPDATE member_observation_members SET member_stay_id = ? WHERE member_stay_id = ?")
  const drop = database.prepare("DELETE FROM member_stays WHERE id = ?")
  for (const pair of pairs) {
    fold.run(context.now(), Number(pair.gone), Number(pair.kept))
    observed.run(Number(pair.kept), Number(pair.gone))
    drop.run(Number(pair.gone))
  }
}

/**
 * Two copies of one message become one text: the later edit's, with the other text kept as a revision. Without a later
 * edit in the absorbed copy the kept text stands, and evidence that cites it is signed again, since it did not change.
 */
const textMerger = (context: StoreContext) => {
  const { database, now } = context
  const read = database.prepare("SELECT text, edited_at FROM messages WHERE id = ?")
  const revise = database.prepare(
    `INSERT INTO message_revisions (message_id, text, edited_at, created_at) SELECT ?, ?, ?, ?
       WHERE NOT EXISTS (SELECT 1 FROM message_revisions WHERE message_id = ? AND text = ?)`,
  )
  const keepText = (kept: number, { text, edited_at }: Row): void => {
    revise.run(kept, String(text), time(edited_at), now(), kept, String(text))
  }
  const edited = database.prepare("UPDATE messages SET edited_at = ? WHERE id = ?")
  const take = database.prepare(
    `UPDATE messages SET (text, normalized_text, normalizer_version, edited_at, mentions) =
       (SELECT text, normalized_text, normalizer_version, edited_at, mentions FROM messages WHERE id = ?) WHERE id = ?`,
  )
  const cited = database.prepare(
    "SELECT id, metadata FROM links WHERE kind = 'evidence' AND to_type = 'message' AND to_id = ?",
  )
  return (gone: number, kept: number): void => {
    const [absorbed, held] = [read.get(gone), read.get(kept)]
    if (!absorbed || !held) return
    const later = (time(absorbed.edited_at) ?? 0) > (time(held.edited_at) ?? 0)
    const same = absorbed.text === held.text
    if (same && !later) return
    if (!same && later) {
      keepText(kept, held)
      take.run(gone, kept)
      purgeVectorsOf(context, kept)
      return
    }
    const source = { type: "message", id: kept } as const
    const before = evidenceSignature(database, source)
    if (same) edited.run(time(absorbed.edited_at), kept)
    else keepText(kept, absorbed)
    const after = evidenceSignature(database, source)
    for (const link of cited.all(kept)) {
      const metadata = storedEvidenceMetadata(link.metadata)
      if (metadata?.sig !== before.sig) continue
      const cited_rev = metadata.cited_rev === before.rev ? after.rev : metadata.cited_rev
      resignEvidence(database, Number(link.id), after, now(), { ...metadata, cited_rev })
    }
  }
}

/** Moves what the chat stored under the new id holds into the kept one, then purges it. */
const absorb = (context: StoreContext, kept: number, gone: number): Omit<ChatRekey, "outcome"> => {
  const { database } = context
  const pairs = database
    .prepare(
      "SELECT g.id AS gone, k.id AS kept, g.deleted_at IS NOT NULL OR k.deleted_at IS NOT NULL AS deleted FROM messages g JOIN messages k ON k.chat_id = ? AND k.external_id = g.external_id WHERE g.chat_id = ?",
    )
    .all(kept, gone)
    .map((row) => ({ gone: Number(row.gone), kept: Number(row.kept), deleted: Boolean(row.deleted) }))
  const moveMessagePointers = pointerMover(context, "message")
  const mergeText = textMerger(context)
  const threads = database.prepare("UPDATE messages SET thread_root_id = ? WHERE thread_root_id = ?")
  // Without a time on either star, the kept copy's word stands and the absorbed one only fills a gap.
  const star = database.prepare(
    "UPDATE messages SET starred = (SELECT starred FROM messages WHERE id = ?) WHERE id = ? AND starred IS NULL",
  )
  // A receipt only moves a message forward, so the copy that got further wins.
  const delivery = database.prepare(
    "UPDATE messages SET delivery = nullif(max(coalesce(delivery, 0), coalesce((SELECT delivery FROM messages WHERE id = ?), 0)), 0) WHERE id = ? AND outgoing = 1",
  )
  const links = ["message_id", "parent_id"].map((column) =>
    database.prepare(`UPDATE OR IGNORE message_links SET ${column} = ? WHERE ${column} = ?`),
  )
  for (const pair of pairs) {
    threads.run(pair.kept, pair.gone)
    star.run(pair.gone, pair.kept)
    delivery.run(pair.gone, pair.kept)
    // Both copies become tombstones before anything moves, so only what a deletion keeps (the owner's links) moves.
    if (pair.deleted) {
      tombstone(context, pair.gone)
      tombstone(context, pair.kept)
    } else mergeText(pair.gone, pair.kept)
    for (const link of links) link.run(pair.kept, pair.gone)
    moveMessagePointers(pair.gone, pair.kept)
  }
  const moved = database
    .prepare(
      "UPDATE messages SET chat_id = ? WHERE chat_id = ? AND external_id NOT IN (SELECT external_id FROM messages WHERE chat_id = ?)",
    )
    .run(kept, gone, kept).changes
  database.prepare("UPDATE OR IGNORE message_links SET chat_id = ? WHERE chat_id = ? AND build IS NULL").run(kept, gone)
  database
    .prepare(
      "DELETE FROM poll_votes WHERE chat_id = ? AND EXISTS (SELECT 1 FROM poll_votes g WHERE g.chat_id = ? AND g.message_external_id = poll_votes.message_external_id AND g.identity_id = poll_votes.identity_id AND g.voted_at > poll_votes.voted_at)",
    )
    .run(kept, gone)
  database
    .prepare(
      "DELETE FROM message_reactions WHERE chat_id = ? AND EXISTS (SELECT 1 FROM message_reactions g WHERE g.chat_id = ? AND g.message_external_id = message_reactions.message_external_id AND g.identity_id = message_reactions.identity_id AND g.reacted_at > message_reactions.reacted_at)",
    )
    .run(kept, gone)
  // The absorbed copy of an event both chats hold is purged, so the people only it named move first.
  database
    .prepare(
      "INSERT OR IGNORE INTO chat_event_people (chat_event_id, identity_id) SELECT k.id, p.identity_id FROM chat_events g JOIN chat_events k ON k.chat_id = ? AND k.source_id = g.source_id JOIN chat_event_people p ON p.chat_event_id = g.id WHERE g.chat_id = ?",
    )
    .run(kept, gone)
  foldOpenStays(context, kept, gone)
  for (const table of [
    "poll_votes",
    "message_reactions",
    "chat_revisions",
    "chat_events",
    "message_transcripts",
    "chat_members",
    "member_stays",
    "member_counts",
    "member_observations",
    "canonical_auto_tag_claims",
  ])
    database.prepare(`UPDATE OR IGNORE ${table} SET chat_id = ? WHERE chat_id = ?`).run(kept, gone)
  // Moved members fire no insert trigger, so the chat's involvements are queued by hand.
  database.prepare("INSERT OR IGNORE INTO involvement_pending (indexable_type, id) VALUES ('chat', ?)").run(kept)
  database
    .prepare(
      "UPDATE message_transcripts SET message_id = (SELECT id FROM messages m WHERE m.chat_id = message_transcripts.chat_id AND m.external_id = message_transcripts.message_external_id) WHERE chat_id = ?",
    )
    .run(kept)
  database
    .prepare(
      "DELETE FROM message_transcripts WHERE chat_id = ? AND message_id IN (SELECT id FROM messages WHERE chat_id = ? AND deleted_at IS NOT NULL)",
    )
    .run(kept, kept)
  for (const { id } of database
    .prepare("SELECT DISTINCT message_external_id AS id FROM message_reactions WHERE chat_id = ?")
    .all(kept) as { id: string }[])
    writeDerivedReactions(context, kept, id)
  database.prepare("UPDATE chats SET parent_chat_id = ? WHERE parent_chat_id = ?").run(kept, gone)
  for (const { from, to } of ranges(context, gone)) markRange(context, kept, from, to)
  pointerMover(context, "chat")(gone, kept)
  purgeChats(context, [gone])
  database
    .prepare(
      "UPDATE chats SET message_count = (SELECT count(*) FROM messages WHERE chat_id = ? AND deleted_at IS NULL) WHERE id = ?",
    )
    .run(kept, kept)
  return { messages: moved, duplicates: pairs.length }
}

const scalar = (value: unknown): string | number | null =>
  typeof value === "string" || typeof value === "number" ? value : null

const time = (value: unknown): number | null => (typeof value === "number" ? value : null)

const latest = (a: unknown, b: unknown): number | null => {
  const [one, other] = [time(a), time(b)]
  return one === null ? other : other === null ? one : Math.max(one, other)
}

/** Each copy was read back to its own first message, so the merged chat starts at the earlier one. */
const earliestStart = (context: StoreContext, accountKey: number, from: Id, to: Id): void => {
  const starts = [from, to].map((id) => syncStateOf(context, accountKey, historyStartKey(id))?.value)
  if (starts[0] === undefined || !starts.every((start) => Number.isSafeInteger(Number(start)))) return
  writeState(context, accountKey, historyStartKey(from), String(Math.min(...starts.map(Number))))
}

type Row = NonNullable<ReturnType<typeof chatRow>>

const privacyOf = (row: Row) => ({
  searchable: Number(row.searchable),
  scope: typeof row.scope === "string" ? row.scope : null,
})

const MESSENGER_FIELDS = [
  "title",
  "unread_count",
  "unread_counted_at",
  "muted",
  "archived",
  "marked_unread",
  "participants_count",
  "metadata",
  "username",
  "description",
  "details_fetched_at",
] as const

/**
 * The re-key of a chat stored only under its new id changes no row, so the trigger records nothing; the old id is
 * written by hand, once, so a read by it still finds the chat.
 */
const recordOldId = ({ database, now }: StoreContext, accountKey: number, chat: number, from: Id, to: Id): void => {
  database
    .prepare(
      `INSERT INTO chat_revisions (chat_id, account_id, field, old_value, new_value, source, created_at)
        SELECT ?, ?, 'external_id', ?, ?, 'rekey', ? WHERE NOT EXISTS (SELECT 1 FROM chat_revisions
          WHERE chat_id = ? AND field = 'external_id' AND old_value = ?)`,
    )
    .run(chat, accountKey, from, to, now(), chat, from)
}

/**
 * A chat the messenger now names by another id: renamed in place, or merged into the row already stored under the
 * new id's twin, each change recorded in `chat_revisions`. Replaying it changes nothing; naming a chat the store does
 * not hold records only the old id, when the new one is stored. Runs inside `write`.
 */
export const rekeyChat = (context: StoreContext, key: AccountKey, accountKey: number, from: Id, to: Id): ChatRekey => {
  const old = from === to ? undefined : chatRow(context, accountKey, from)
  const twin = from === to ? undefined : chatRow(context, accountKey, to)
  if (!old) {
    if (twin) recordOldId(context, accountKey, Number(twin.id), from, to)
    return { outcome: "unchanged", messages: 0, duplicates: 0 }
  }
  return revisedBy(context, twin ? "merge" : "rekey", () => moveChat(context, key, accountKey, old, twin, from, to))
}

const moveChat = (
  context: StoreContext,
  key: AccountKey,
  accountKey: number,
  old: Row,
  twin: Row | undefined,
  from: Id,
  to: Id,
): ChatRekey => {
  const kept = Number(old.id)
  let moved = { messages: 0, duplicates: 0 }
  if (twin) {
    if (old.kind !== twin.kind && old.kind !== "unknown" && twin.kind !== "unknown")
      throw new CliError("validation_error", `a ${String(old.kind)} and a ${String(twin.kind)} are not one chat`)
    const strict = stricterPrivacy(context, accountKey, privacyOf(old), privacyOf(twin))
    moved = absorb(context, kept, Number(twin.id))
    earliestStart(context, accountKey, from, to)
    const fields = MESSENGER_FIELDS.map((field) => `${field} = coalesce(?, ${field})`).join(", ")
    context.database
      .prepare(
        // Left only when both were: a complete chat list that named the new id before the re-key marked the old one.
        `UPDATE chats SET ${fields}, kind = CASE WHEN kind = 'unknown' THEN ? ELSE kind END,
           membership_state = CASE WHEN ? IS NULL THEN nullif(membership_state, 'left') ELSE coalesce(nullif(?, 'left'), membership_state) END,
           muted_until = CASE WHEN ? IS NULL THEN muted_until ELSE ? END,
           searchable = ?, scope = ?, last_message_at = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        ...MESSENGER_FIELDS.map((field) => scalar(twin[field])),
        scalar(twin.kind),
        scalar(twin.membership_state),
        scalar(twin.membership_state),
        scalar(twin.muted),
        scalar(twin.muted_until),
        strict.searchable,
        strict.scope,
        latest(old.last_message_at, twin.last_message_at),
        context.now(),
        kept,
      )
  }
  context.database.prepare("UPDATE chats SET external_id = ?, updated_at = ? WHERE id = ?").run(to, context.now(), kept)
  renameText(context, key, accountKey, from, to)
  return { outcome: twin ? "merged" : "renamed", ...moved }
}

/**
 * Re-keys in order, each in its own savepoint so a refused one leaves the others applied, and stops once `lockMs` has
 * passed: the caller lets the other processes at the write lock before the next pass. Runs inside `write`.
 */
export const rekeyChats = (
  context: StoreContext,
  key: AccountKey,
  accountKey: number,
  pairs: readonly { from: Id; to: Id }[],
  lockMs: number,
): ChatRekeys => {
  const done: ChatRekeys = { taken: 0, applied: [], refused: [] }
  const started = performance.now()
  for (const { from, to } of pairs) {
    if (done.taken > 0 && performance.now() - started >= lockMs) break
    done.taken += 1
    try {
      done.applied.push({
        from,
        to,
        rekey: write(context.database, () => rekeyChat(context, key, accountKey, from, to)),
      })
    } catch (error) {
      done.refused.push({ from, to, error })
    }
  }
  return done
}
