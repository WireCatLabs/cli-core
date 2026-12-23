import type { CacheDatabase } from "../driver.js"
import { dropAttachmentChunks } from "./email-index.js"
import { EMAIL_ENRICHMENT } from "./enrichments.js"
import { flag } from "./events.js"
import { dropChunksOf } from "./message-attachments.js"
import { assertOutsideWrite, letWaitersIn, write } from "./transaction.js"
import { dropUnusedVectors } from "./vector-index.js"

export const recountEmailThread = (database: CacheDatabase, threadId: number, now: number) =>
  database
    .prepare(
      `UPDATE email_threads SET
         emails_count = (SELECT count(*) FROM emails WHERE email_thread_id = ? AND deleted_at IS NULL),
         last_email_at = (SELECT max(coalesce(sent_at, received_at)) FROM emails
           WHERE email_thread_id = ? AND deleted_at IS NULL),
         deleted_at = CASE
           WHEN EXISTS (SELECT 1 FROM emails WHERE email_thread_id = ? AND deleted_at IS NULL) THEN NULL
           WHEN EXISTS (SELECT 1 FROM emails WHERE email_thread_id = ?) THEN coalesce(deleted_at, ?)
           ELSE deleted_at END,
         updated_at = ?
       WHERE id = ?`,
    )
    .run(threadId, threadId, threadId, threadId, now, now, threadId)

export const setEmailFlags = (
  database: CacheDatabase,
  accountId: number,
  flags: ReadonlyMap<string, { read?: boolean; flagged?: boolean }>,
  now: number,
): number => {
  const update = database.prepare(
    `UPDATE emails SET read = CASE WHEN ? IS NULL THEN read ELSE ? END,
       flagged = CASE WHEN ? IS NULL THEN flagged ELSE ? END, updated_at = ?
     WHERE account_id = ? AND external_id = ?
       AND ((? IS NOT NULL AND read IS NOT ?) OR (? IS NOT NULL AND flagged IS NOT ?))`,
  )
  let changed = 0
  for (const [externalId, { read, flagged }] of flags) {
    const readValue = flag(read),
      flaggedValue = flag(flagged)
    changed += update.run(
      readValue,
      readValue,
      flaggedValue,
      flaggedValue,
      now,
      accountId,
      externalId,
      readValue,
      readValue,
      flaggedValue,
      flaggedValue,
    ).changes
  }
  return changed
}

export const markEmailsDeleted = (
  database: CacheDatabase,
  accountId: number,
  externalIds: string[],
  now: number,
): number => {
  const mark = database.prepare(
    `UPDATE emails SET deleted_at = ?, body_text = NULL, body_html = NULL, snippet = NULL, updated_at = ?
       WHERE account_id = ? AND external_id = ? AND deleted_at IS NULL
       RETURNING id, email_thread_id`,
  )
  const forget = database.prepare(
    "UPDATE attachments SET text = NULL, normalized_text = NULL WHERE attachable_type = 'email' AND attachable_id = ?",
  )
  const unenrich = database.prepare("DELETE FROM enrichments WHERE subject_type = 'email' AND subject_id = ?")
  const unlocate = database.prepare("DELETE FROM email_locations WHERE email_id = ?")
  const threads = externalIds.flatMap((id) =>
    mark.all(now, now, accountId, id).map((r) => {
      const pieces = dropAttachmentChunks(database, Number(r.id))
      forget.run(Number(r.id))
      unlocate.run(Number(r.id))
      unenrich.run(Number(r.id))
      dropChunksOf(database, EMAIL_ENRICHMENT, [Number(r.id)])
      dropUnusedVectors(database, pieces)
      return Number(r.email_thread_id)
    }),
  )
  for (const id of new Set(threads)) recountEmailThread(database, id, now)
  return threads.length
}

export const markEmailsRestored = (
  database: CacheDatabase,
  accountId: number,
  externalIds: string[],
  now: number,
): number => {
  const unmark = database.prepare(
    `UPDATE emails SET deleted_at = NULL, updated_at = ?
       WHERE account_id = ? AND external_id = ? AND deleted_at IS NOT NULL
       RETURNING email_thread_id`,
  )
  const threads = externalIds.flatMap((id) => unmark.all(now, accountId, id).map((r) => Number(r.email_thread_id)))
  for (const id of new Set(threads)) recountEmailThread(database, id, now)
  return threads.length
}

/**
 * Takes the senders of the live mail in `mailboxes` as the owner's, beside `addresses`, and marks every email of the
 * account from any of them outgoing. Mail outside `mailboxes` from a `removed` address that is not among them is
 * incoming again. Answers the addresses, lower case.
 */
export const markOwnMail = (
  database: CacheDatabase,
  accountId: number,
  {
    addresses,
    mailboxes,
    removed = [],
  }: { addresses: readonly string[]; mailboxes: readonly string[]; removed?: readonly string[] },
  now: number,
): string[] => {
  const own = new Set(addresses.map((address) => address.trim().toLowerCase()))
  if (mailboxes.length > 0)
    for (const row of database
      .prepare(
        `SELECT DISTINCT lower(trim(e.from_address)) AS address FROM mailboxes b
           JOIN email_mailboxes m ON m.mailbox_id = b.id JOIN emails e ON e.id = m.email_id
         WHERE b.account_id = ? AND b.external_id IN (SELECT value FROM json_each(?))
           AND e.deleted_at IS NULL AND e.from_address IS NOT NULL`,
      )
      .all(accountId, JSON.stringify(mailboxes)))
      if (typeof row.address === "string" && row.address !== "") own.add(row.address)
  const disowned = removed.map((address) => address.trim().toLowerCase()).filter((address) => !own.has(address))
  const from = `AND from_identity_id IN (SELECT id FROM identities WHERE provider = 'email'
    AND external_id IN (SELECT value FROM json_each(?)))`
  if (own.size > 0)
    markInBatches(database, 1, now, `account_id = ? AND outgoing IS NOT 1 ${from}`, [
      accountId,
      JSON.stringify([...own]),
    ])
  if (disowned.length > 0)
    markInBatches(
      database,
      0,
      now,
      `account_id = ? AND outgoing = 1 ${from}
        AND NOT EXISTS (SELECT 1 FROM email_mailboxes m JOIN mailboxes b ON b.id = m.mailbox_id
          WHERE m.email_id = emails.id AND b.account_id = emails.account_id
            AND b.external_id IN (SELECT value FROM json_each(?)))`,
      [accountId, JSON.stringify(disowned), JSON.stringify(mailboxes)],
    )
  return [...own].sort()
}

const OWN_MAIL_BATCH = 2_000

/**
 * Sets `outgoing` on the emails `where` picks: found without the lock, since the first sync of a Sent mailbox marks
 * all of its mail, then `OWN_MAIL_BATCH` per write with `where` checked again under the lock.
 */
const markInBatches = (
  database: CacheDatabase,
  outgoing: number,
  now: number,
  where: string,
  params: (string | number)[],
): void => {
  assertOutsideWrite(database)
  const ids = database
    .prepare(`SELECT id FROM emails WHERE ${where}`)
    .all(...params)
    .map(({ id }) => Number(id))
  const mark = database.prepare(
    `UPDATE emails SET outgoing = ?, updated_at = ? WHERE id IN (SELECT value FROM json_each(?)) AND ${where}`,
  )
  for (let at = 0; at < ids.length; at += OWN_MAIL_BATCH) {
    write(database, () => mark.run(outgoing, now, JSON.stringify(ids.slice(at, at + OWN_MAIL_BATCH)), ...params))
    letWaitersIn()
  }
}
