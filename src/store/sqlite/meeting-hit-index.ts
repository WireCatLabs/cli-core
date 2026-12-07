import { CliError } from "@wirecat/cli-base"
import type { MeetingSearchIndexStore } from "../../meetings/index.js"
import { NORMALIZER_VERSION, normalize } from "../normalize.js"
import { type INDEX_CODES, indexedText, meetingRowid } from "./meeting-index-values.js"
import { checkMeetingCancelled } from "./meeting-operation.js"
import { positiveReadInteger } from "./meeting-reads.js"
import {
  meetingCurrentIndexRows,
  meetingQueuedIndexRows,
  meetingStemmableText,
  meetingStemState,
  meetingStemStateName,
} from "./meeting-stem-state.js"
import type { StoreContext } from "./open.js"
import { assertOutsideWrite, letWaitersIn, WRITE_TEXT_BYTES, withinBytes, write } from "./transaction.js"

const MOVED_TRIES = 3

/** Whether a row is live now, asked under the lock of one row: the candidates are read before it. */
const LIVE: Record<keyof typeof INDEX_CODES, string> = {
  meeting_transcript_row: `SELECT 1 FROM meeting_transcript_rows r JOIN meeting_transcripts t ON t.id=r.meeting_transcript_id
    JOIN meetings m ON m.id=t.meeting_id WHERE r.id=? AND m.account_id=? AND m.deleted_at IS NULL
    AND t.deleted_at IS NULL AND t.superseded_at IS NULL`,
  meeting_chat_message: `SELECT 1 FROM meeting_chat_messages c JOIN meetings m ON m.id=c.meeting_id
    WHERE c.id=? AND m.account_id=? AND m.deleted_at IS NULL`,
  meeting_summary: `SELECT 1 FROM meeting_summaries s JOIN meetings m ON m.id=s.meeting_id
    WHERE s.id=? AND m.account_id=? AND m.deleted_at IS NULL`,
}

/**
 * The scans that pick the rows and count what is left cover the whole account, so they run without the lock; the
 * write indexes at most `WRITE_TEXT_BYTES` of their text, asks each row again whether it is live, and gives up when
 * another process moved the account's state in between. Under one write the scans held the lock on every upkeep.
 */
export function meetingHitIndexOver({ database, now }: StoreContext): MeetingSearchIndexStore {
  return {
    async indexSearch(original) {
      const input = { ...original }
      checkMeetingCancelled(input.signal)
      positiveReadInteger(input.accountId, "accountId")
      const limit = input.limit ?? 100
      const maxReadBytes = input.maxReadBytes ?? 4 * 1024 ** 2
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000)
        throw new CliError("validation_error", "Meeting indexing limit must be from 1 through 1000")
      if (!Number.isSafeInteger(maxReadBytes) || maxReadBytes < 1 || maxReadBytes > 64 * 1024 ** 2)
        throw new CliError("validation_error", "Meeting indexing byte limit must be from 1 through 67108864")
      assertOutsideWrite(database)
      if (!database.prepare("SELECT 1 FROM accounts WHERE id=?").get(input.accountId))
        throw new CliError("not_found", "Meeting index account not found")
      // Another process that indexed the account between the read and the write moves its state: read it again.
      for (let attempt = 1; ; attempt += 1) {
        const state = meetingStemState(database, input.accountId)
        const candidates = `WITH current AS (${meetingCurrentIndexRows}), queued AS (${meetingQueuedIndexRows}), candidates AS (SELECT * FROM current WHERE rid>? UNION SELECT * FROM queued)`
        const account = input.accountId
        const found = database
          .prepare(`${candidates} SELECT * FROM candidates ORDER BY rid LIMIT ?`)
          .all(account, account, account, account, state.through, limit)
        let bytes = 0
        for (const row of found) {
          const size = Number(row.bytes)
          bytes += size
          if (!Number.isSafeInteger(size) || size < 0 || bytes > maxReadBytes)
            throw new CliError("validation_error", "Meeting indexing exceeds its stored text byte budget")
        }
        const rows = withinBytes(found, (row) => Number(row.bytes), Math.min(maxReadBytes, WRITE_TEXT_BYTES))
        const advanced = rows.reduce((through, row) => Math.max(through, Number(row.rid)), state.through)
        const leftover = Number(
          database
            .prepare(`SELECT count(*) AS n FROM (${meetingCurrentIndexRows}) WHERE rid>?`)
            .get(account, account, account, advanced)?.n ?? 0,
        )
        const through = leftover === 0 ? Math.max(advanced, state.watermark) : advanced
        const indexed = write(
          database,
          () => {
            checkMeetingCancelled(input.signal)
            if (!database.prepare("SELECT 1 FROM accounts WHERE id=?").get(account))
              throw new CliError("not_found", "Meeting index account not found")
            const saved = database
              .prepare("SELECT analyzer,normalizer_version,filled_through FROM search_index_state WHERE name=?")
              .get(meetingStemStateName(account))
            const stillThrough =
              saved?.analyzer === state.identity && Number(saved.normalizer_version) === NORMALIZER_VERSION
                ? Number(saved.filled_through)
                : 0
            if (stillThrough !== state.through) return undefined
            const remove = database.prepare("DELETE FROM meeting_words WHERE rowid=?")
            const removeStems = database.prepare("DELETE FROM meeting_stems WHERE rowid=?")
            const addStems = database.prepare("INSERT INTO meeting_stems(rowid,stems,scope) VALUES(?,?,?)")
            const add = database.prepare("INSERT INTO meeting_words(rowid,normalized_text,scope) VALUES(?,?,?)")
            const dequeue = database.prepare("DELETE FROM meeting_index_pending WHERE indexable_type=? AND id=?")
            const live = Object.fromEntries(
              Object.entries(LIVE).map(([kind, query]) => [kind, database.prepare(query)]),
            ) as Record<keyof typeof INDEX_CODES, ReturnType<typeof database.prepare>>
            for (const row of rows) {
              checkMeetingCancelled(input.signal)
              const kind = String(row.indexable_type) as keyof typeof INDEX_CODES
              const id = Number(row.id)
              remove.run(meetingRowid(kind, id))
              removeStems.run(meetingRowid(kind, id))
              if (live[kind].get(id, account)) {
                let text: string
                try {
                  text = indexedText(database, kind, id) ?? ""
                } catch {
                  throw new CliError("invalid_response", "Stored meeting search text has invalid structured text")
                }
                const normalized = normalize(text)
                const stemmed = state.stemmer?.indexText(meetingStemmableText(text))
                if (normalized) add.run(meetingRowid(kind, id), normalized, kind)
                if (stemmed) addStems.run(meetingRowid(kind, id), stemmed, kind)
              }
              dequeue.run(kind, id)
            }
            database
              .prepare(
                "INSERT INTO search_index_state(name,watermark,filled_through,terms_through,normalizer_version,built_at,analyzer) VALUES(?,?,?,?,?,?,?) ON CONFLICT(name) DO UPDATE SET watermark=excluded.watermark,filled_through=excluded.filled_through,normalizer_version=excluded.normalizer_version,built_at=excluded.built_at,analyzer=excluded.analyzer",
              )
              .run(
                meetingStemStateName(account),
                state.watermark,
                through,
                0,
                NORMALIZER_VERSION,
                leftover === 0 ? now() : null,
                state.identity,
              )
            return rows.length
          },
          { beforeCommit: () => checkMeetingCancelled(input.signal) },
        )
        letWaitersIn()
        if (indexed === undefined && attempt < MOVED_TRIES) continue
        const remaining = Number(
          database
            .prepare(`${candidates} SELECT count(*) AS n FROM candidates`)
            .get(account, account, account, account, indexed === undefined ? state.through : through)?.n ?? 0,
        )
        checkMeetingCancelled(input.signal)
        return { indexed: indexed ?? 0, remaining }
      }
    },
  }
}
