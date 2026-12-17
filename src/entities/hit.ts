import * as v from "valibot"
import { BUSINESS_KINDS } from "../domain/business.js"
import { hitFile } from "./attachment.js"
import { about, count, reference, text, time, untrusted } from "./fields.js"

/**
 * One result of `search all`: a message, a mail, a note, a calendar event, a phone call, a meeting passage, a deal, a lead, the text
 * of a downloaded CRM file, a tracker's issue, project or issue comment, a code host's change (a pull request), review,
 * change comment or release, or an invoice, payment, order, contract,
 * subscription, product or wallet; a person, a tag, a topic, one of wcat's own projects, an organization, a memory, a
 * content post or a task.
 */
export const hit = v.strictObject({
  kind: v.picklist([
    "message",
    "mail",
    "note",
    "document",
    "event",
    "call",
    "meeting",
    "deal",
    "lead",
    "crm_file",
    "issue",
    "project",
    "issue_comment",
    "change",
    "review",
    "code_comment",
    "release",
    ...BUSINESS_KINDS,
    "person",
    "tag",
    "topic",
    "own_project",
    "organization",
    "memory",
    "post",
    "task",
  ]),
  ref: reference,
  provider: text,
  url: v.optional(text),
  account: about(text, "The account it was found in; a note's folder id, or `internal` for a note written in wcat."),
  accounts: about(
    v.optional(v.array(text)),
    "A tracker hit that more than one sign-in holds: every account it was found in, `account` first.",
  ),
  title: about(
    v.nullable(text),
    "The chat, the mail thread's subject, the note's, the event's or the meeting's title.",
  ),
  timestamp: about(v.nullable(time), "Null for a meeting whose start is unknown."),
  excerpt: text,
  sender_name: about(
    v.optional(v.nullable(text)),
    "Who it is from: a message's or mail's writer, a call's other side, an event's organizer, an issue's assignee " +
      "or creator, a comment's author.",
  ),
  sender_is_me: about(v.optional(v.boolean()), "A message's, mail's, call's or event's: whether that is the owner."),
  sender_is_bot: about(
    v.optional(v.literal(true)),
    "A message a bot sent: the store's flag, or a name or username ending in bot. A bot's text that names a person " +
      "is not that person's message.",
  ),
  sender_ref: about(v.optional(v.nullable(reference)), "That person's `person:` reference, where the store has one."),
  direction: about(
    v.optional(text),
    "A message in a private chat: who wrote to whom, `me → <the other side>` or `<the other side> → me`.",
  ),
  recipients: about(v.optional(text), "A mail the owner sent: whom it went to, names joined by commas."),
  found_by: v.optional(v.array(v.picklist(["title", "words", "meaning"]))),
  found_in: about(
    v.optional(v.picklist(["archive", "server", "both"])),
    "A message's, where the messenger's server was asked: the local archive, the server, or both. `server`: shown " +
      "from the server's answer and not stored; `messages sync --query` stores it.",
  ),
  offset_ms: about(v.optional(v.nullable(count)), "How far into the meeting the passage is."),
  scope: about(
    v.optional(v.picklist(["title", "transcript", "chat", "summary"])),
    "A meeting hit's place: its title, transcript, chat or summary.",
  ),
  cue_ref: about(
    v.optional(reference),
    "A meeting transcript hit's cue, which `meetings passage` opens with the lines around it.",
  ),
  language: about(
    v.optional(v.nullable(text)),
    "A meeting transcript hit's transcript language (`ru`, `en`…), `null` when unknown.",
  ),
  line: about(
    v.optional(v.pipe(count, v.minValue(1))),
    "A meeting transcript hit's line, from 1, of `lines_total` lines in its transcript.",
  ),
  lines_total: v.optional(count),
  match: about(
    v.optional(v.picklist(["corrected"])),
    "`corrected`: a meeting hit found only through a spelling speech recognition may have garbled.",
  ),
  corrections: about(
    v.optional(v.array(v.strictObject({ from: text, to: v.array(text) }))),
    "For a `corrected` hit, the stored words each such query word matched.",
  ),
  id: about(
    v.optional(v.pipe(v.string(), v.minLength(1))),
    "A meeting passage's stored line, so two passages of one meeting stay apart; `search meetings` gives the same.",
  ),
  review: about(
    v.optional(v.picklist(["proposed", "confirmed"])),
    "A business hit's: `proposed` waits for the owner; a product or a wallet has no review and is `confirmed`.",
  ),
  source_record: about(
    v.optional(v.strictObject({ provider: text, account: text, external_id: text })),
    "A business hit's record in the import that made it; absent for one the owner or an agent wrote.",
  ),
  meeting: about(v.optional(reference), "A document's: the meeting it is the transcript, recording or notes of."),
  text_length: about(
    v.optional(count),
    "A note's or a document's whole text in characters, when the excerpt is only a part of it.",
  ),
  dated_inside: about(
    v.optional(count),
    "A note's or a document's lines (a Sheet's rows) dated inside the query's `date:` or the period its words name; " +
      "the excerpt shows those lines.",
  ),
  read: about(
    v.optional(v.strictObject({ command: text, why: text })),
    "A note or a document whose excerpt is a part of it: the command that reads its whole text, and what is left.",
  ),
  attachments: about(v.optional(v.array(hitFile)), "A message's files; absent when it has none."),
  later: about(
    v.optional(
      v.array(
        v.strictObject({ ref: reference, kind: v.picklist(["message", "document"]), timestamp: time, excerpt: text }),
      ),
    ),
    "On one of a page's first 20 hits unless turned off or under a quick search: records written after it that may " +
      "change or answer what it says (those of its chat's next 5 messages that go with it, the newest of its thread " +
      "or title, and records sharing its rare words), oldest first. A record shows once, under the first hit it follows.",
  ),
  also: about(
    v.optional(
      v.array(
        v.strictObject({
          ref: reference,
          kind: v.picklist(["event", "call"]),
          timestamp: v.nullable(time),
          title: v.nullable(text),
        }),
      ),
    ),
    "On the last hit of a first page only: a calendar event whose title holds the query's words but that ranked " +
      "below the page; at most one.",
  ),
  /** Absent on a note hit: the owner wrote it. */
  untrusted,
})
