import type { Message } from "../../domain/models.js"
import { isImportedProvider } from "../../domain/providers.js"
import { article, type CALL_DIRECTIONS, type SMS_DIRECTIONS } from "../../domain/record-types.js"
import type { EnvelopeSource } from "../../domain/records.js"
import { formatReference, parseReference } from "../../domain/references.js"
import type { EntryInput } from "../../meetings/index.js"
import type { AccountKey } from "../types.js"
import { calendarWritesOver } from "./calendar.js"
import { chatPkFor, findChatPk, raiseLastMessageAt, upsertChat, writeMembers } from "./chats.js"
import { crmIdentityId } from "./crm.js"
import { seenIdentity } from "./identities.js"
import { COUNTERPART_ROLE, EVENT_PERSON_ROLES_SQL, linkKind } from "./link-kinds.js"
import { linkThreadChildren, tombstone, upsertMessage } from "./messages.js"
import { requiredThing } from "./notes.js"
import type { StoreContext } from "./open.js"
import { e164Of } from "./person-matcher.js"
import { importedIdentity, linkToPerson } from "./record-matching.js"
import {
  entityOf,
  given,
  importedBy,
  type Projection,
  type ProjectionTools,
  type RecordProjector,
  type Row,
  refusal,
} from "./record-projection.js"

const CALLS_CALENDAR = "calls"
const IMPORTED_CALENDAR = "imported"

/**
 * A messenger's or a calendar's account is its sync's: an SMS or a call written there would land in a real chat or
 * calendar. Only a provider marked import-only (`imported`, as the seeded `phone`) takes them.
 */
export const importOnly = (source: EnvelopeSource, type: string): void => {
  if (!isImportedProvider(source.provider))
    refusal(
      `${article(type)} ${type} is imported only under an import-only provider such as phone; ${source.provider} is not one`,
      "record.provider-not-imported",
      "type",
    )
}

/** E.164 as a person record's phone reads, so the thread and the person agree; as written otherwise (a short code). */
const numberOf = ({ options }: Projection, typed: string): string =>
  e164Of(typed, options.phone_region?.toLowerCase()) ?? typed.trim()

/** The import's own account holds its messages and events too, so one `provider:account` in a group reaches all of it. */
const sourceAccount = ({ source, accountId }: Projection): AccountKey & { pk: number } => ({
  provider: source.provider,
  account: source.account,
  pk: accountId,
})

const counterpartOf = (projection: Projection, { context }: ProjectionTools): number | undefined => {
  const ref = entityOf(projection, "counterpart")
  return ref === undefined ? undefined : requiredThing(context.database, ref).id
}

const personsOf = (projection: Projection, { context }: ProjectionTools, role: string): number[] =>
  (projection.related.get(role) ?? []).map((ref) => requiredThing(context.database, ref).id)

/** The schema checks the shape only: a 13th month passes it, and must refuse this record, not the run. */
const millis = (fields: Row, name: string): number => {
  const at = Date.parse(String(fields[name]))
  return Number.isNaN(at) ? refusal(`fields.${name} is no moment`, "record.invalid", ["fields", name]) : at
}

/** A field the record's kind needs, which the schema cannot require of one kind only. */
const needed = <T>(fields: Row, name: string): T =>
  given<T>(fields, name) ??
  refusal(`fields.${name} is required when kind is ${String(fields.kind)}`, "record.invalid", ["fields", name])

const isSms = (fields: Row) => fields.kind === "sms"

/** A role of another kind would be dropped unseen: an SMS's sender is its number, a chat has no counterpart. */
const rolesOfKind = (projection: Projection, allowed: readonly string[]) => {
  for (const role of projection.related.keys())
    if (!allowed.includes(role))
      refusal(`${role} is no role of a ${String(projection.fields.kind)}`, "record.invalid", "relations")
}

const threadOf = (projection: Projection) =>
  isSms(projection.fields)
    ? (given<string>(projection.fields, "thread") ?? numberOf(projection, needed<string>(projection.fields, "phone")))
    : needed<string>(projection.fields, "thread")

interface Member {
  id: string
  name: string | null
  pk: number
}

/**
 * The people of a role as identities the account has seen: each the person record's own contact identity (a store
 * ref's under `<account>/person/<id>`), linked to its person before it is seen, as the messenger path would otherwise
 * give it a person of its own.
 */
const membersOf = (projection: Projection, tools: ProjectionTools, role: string): Member[] => {
  const { context } = tools
  const { source, accountId } = projection
  const targets = projection.targets.get(role) ?? []
  return personsOf(projection, tools, role).map((person, index) => {
    const target = targets[index]
    const id = target == null ? crmIdentityId(source, String(person), "person") : crmIdentityId(source, target)
    const held = context.database.prepare("SELECT name FROM persons WHERE id = ?").get(person)?.name
    const name = typeof held === "string" ? held : null
    linkToPerson(
      context,
      person,
      importedIdentity(context, { provider: source.provider, externalId: id, name }),
      source,
    )
    return { id, name, pk: seenIdentity(context, accountId, source.provider, id, name).pk }
  })
}

/** An SMS's chat is its number's dialog: its counterpart is an identity of the account whose id is the number. */
const smsSide = (projection: Projection, tools: ProjectionTools, chatId: string) => {
  const { context } = tools
  const { fields, source } = projection
  const account = sourceAccount(projection)
  const phone = numberOf(projection, needed<string>(fields, "phone"))
  const name = given<string>(fields, "name") ?? null
  const identity = importedIdentity(context, {
    provider: account.provider,
    externalId: phone,
    name,
    ...(phone.startsWith("+") ? { phone } : {}),
  })
  const person = counterpartOf(projection, tools)
  if (person !== undefined) linkToPerson(context, person, identity, source)
  seenIdentity(context, account.pk, account.provider, phone, name)
  upsertChat(context, account.pk, { id: chatId, kind: "dialog", title: name ?? phone, membershipState: "imported" })
  writeMembers(context, account, account.pk, chatId, [phone])
  return { id: phone, name }
}

/**
 * Any other kind's chat is its thread's: its members are every sender and recipient its messages named, a group once
 * more than one other person is in it. The owner is never one of them: an outgoing message's sender is the owner.
 */
const threadSide = (projection: Projection, tools: ProjectionTools, chatId: string, incoming: boolean) => {
  const { context } = tools
  const account = sourceAccount(projection)
  const [sender] = incoming ? membersOf(projection, tools, "sender") : []
  const people = [...(sender ? [sender] : []), ...membersOf(projection, tools, "recipients")]
  const chatKey = chatPkFor(context, account.pk, chatId)
  const add = context.database.prepare(
    "INSERT OR IGNORE INTO chat_members (chat_id, identity_id, created_at) VALUES (?, ?, ?)",
  )
  for (const one of people) add.run(chatKey, one.pk, context.now())
  const names = context.database
    .prepare(
      "SELECT i.name FROM chat_members m JOIN identities i ON i.id = m.identity_id WHERE m.chat_id = ? ORDER BY m.rowid",
    )
    .all(chatKey)
    .map((row) => row.name)
  const named = names.filter((name): name is string => typeof name === "string" && name !== "")
  upsertChat(context, account.pk, {
    id: chatId,
    kind: names.length > 1 ? "group" : "dialog",
    title: given<string>(projection.fields, "name") ?? (named.length > 0 ? named.join(", ") : chatId),
    membershipState: "imported",
  })
  return sender
}

const saveMessage = (projection: Projection, tools: ProjectionTools, revive = false): string => {
  importOnly(projection.source, "message")
  const { context } = tools
  const { fields, externalId, source } = projection
  const sentAt = millis(fields, "sent_at")
  const account = sourceAccount(projection)
  const incoming = (fields.direction as (typeof SMS_DIRECTIONS)[number]) === "in"
  const chatId = threadOf(projection)
  const held = findChatPk(context, account.pk, chatId)
  const membership =
    held === undefined
      ? undefined
      : context.database.prepare("SELECT membership_state FROM chats WHERE id = ?").get(held)
  if (membership !== undefined && membership.membership_state !== "imported")
    refusal(`chat ${chatId} of ${account.provider}:${account.account} is not an imported one`, "record.chat", [
      "fields",
      "thread",
    ])
  rolesOfKind(projection, isSms(fields) ? ["counterpart"] : ["sender", "recipients"])
  const sender = isSms(fields) ? smsSide(projection, tools, chatId) : threadSide(projection, tools, chatId, incoming)
  const chatKey = chatPkFor(context, account.pk, chatId)
  const read = given<boolean>(fields, "read")
  const subject = given<string>(fields, "subject")
  const message: Message = {
    id: externalId,
    chatId,
    senderId: incoming ? (sender?.id ?? null) : null,
    senderName: incoming ? (sender?.name ?? null) : null,
    timestamp: new Date(sentAt).toISOString(),
    editedAt: null,
    // The messenger path has no subject: kept as the first line, so a search for its words finds the message.
    text: subject === undefined ? String(fields.body) : `${subject}\n\n${String(fields.body)}`,
    outgoing: !incoming,
    attachments: [],
    replyTo: null,
    forwardedFrom: null,
    reactions: null,
    ...(read === undefined ? {} : { providerMetadata: { read } }),
  }
  // Seen after its tombstone, the messenger path takes a deleted message back, its text with it.
  upsertMessage(
    context,
    account,
    account.pk,
    chatKey,
    message,
    importedBy(source).source,
    revive ? context.now() + 1 : undefined,
  )
  linkThreadChildren(context, chatKey, [message.id])
  raiseLastMessageAt(context, chatKey, sentAt)
  return formatReference({
    type: "message",
    provider: account.provider,
    account: account.account,
    chat: chatId,
    message: externalId,
  })
}

/** A changed thread or number would make a second message: the one stored stays where it is. */
const staysInThread = (ref: string, projection: Projection) => {
  const stored = parseReference(ref)
  if (stored.type === "message" && stored.chat !== threadOf(projection))
    refusal(
      `a message stays in its thread (${stored.chat}): delete it and send it again under a new external_id`,
      "record.moved",
      ["fields", "thread"],
    )
}

const updateMessage = (ref: string, projection: Projection, tools: ProjectionTools): boolean => {
  staysInThread(ref, projection)
  saveMessage(projection, tools)
  return true
}

const DESCRIPTIONS: Record<(typeof CALL_DIRECTIONS)[number], string> = {
  in: "incoming call",
  out: "outgoing call",
  missed: "missed call",
}

const calendarNameOf = (fields: Row): string =>
  fields.kind === "call" ? CALLS_CALENDAR : (given<string>(fields, "calendar") ?? IMPORTED_CALENDAR)

/** The account's calendar of that name, made on its first event; looked up by its account each time, never held. */
const calendarOf = (context: StoreContext, account: AccountKey & { pk: number }, name: string): number => {
  const row = context.database
    .prepare("SELECT id FROM calendars WHERE account_id = ? AND external_id = ?")
    .get(account.pk, name)
  return row !== undefined
    ? Number(row.id)
    : calendarWritesOver(context).saveCalendar(
        account.pk,
        {
          externalId: name,
          title: name === CALLS_CALENDAR ? "Calls" : name,
          timezone: null,
          accessRole: "owner",
          primary: name === CALLS_CALENDAR,
          syncByDefault: false,
        },
        context.now(),
      ).id
}

/** The event's links to its people, the import's own, written again from the record each time. */
const relinkPeople = (context: StoreContext, eventId: number, people: Record<string, number[]>) => {
  const at = context.now()
  context.database
    .prepare(
      `DELETE FROM links WHERE from_type = 'event' AND from_id = ? AND to_type = 'person' AND kind = ${linkKind("related-to")}
         AND role IN (${EVENT_PERSON_ROLES_SQL}) AND source = 'import'`,
    )
    .run(eventId)
  const insert = context.database.prepare(
    `INSERT OR IGNORE INTO links (from_type, from_id, to_type, to_id, kind, role, source, confirmed, created_at, author,
       updated_at) VALUES ('event', ?, 'person', ?, ${linkKind("related-to")}, ?, 'import', 1, ?, 'import', ?)`,
  )
  for (const [role, persons] of Object.entries(people))
    for (const person of new Set(persons)) insert.run(eventId, person, role, at, at)
}

const saveCall = (projection: Projection, tools: ProjectionTools): string => {
  const { context } = tools
  const { fields, externalId } = projection
  const startsAt = millis(fields, "started_at")
  const phone = numberOf(projection, needed<string>(fields, "phone"))
  const direction = needed<(typeof CALL_DIRECTIONS)[number]>(fields, "direction")
  const calendarId = calendarOf(context, sourceAccount(projection), CALLS_CALENDAR)
  const seconds = given<number>(fields, "duration") ?? 0
  const entry: EntryInput = {
    externalId,
    kind: "single",
    status: "confirmed",
    title: given<string>(fields, "name") ?? phone,
    description: DESCRIPTIONS[direction],
    startsAt,
    endsAt: startsAt + seconds * 1000,
    allDay: false,
    eventType: "call",
    // A call never makes the owner busy in a plan or overlaps a meeting: it is history, not a booking.
    transparency: "transparent",
    participants: [],
    metadata: { callDirection: direction, callSeconds: seconds, callNumber: phone },
  }
  const [saved] = calendarWritesOver(context).saveAll(calendarId, [entry], context.now())
  const eventId = Number(saved?.eventId)
  const person = counterpartOf(projection, tools)
  relinkPeople(context, eventId, { [COUNTERPART_ROLE]: person === undefined ? [] : [person] })
  return `event:${eventId}`
}

const DAY_MS = 86_400_000

/** An all-day entry's days, the end one exclusive: the dates `started_at` and `ended_at` were written with. */
const daysOf = (fields: Row) => {
  const start = String(fields.started_at).slice(0, 10)
  const last = given<string>(fields, "ended_at")?.slice(0, 10)
  const end =
    last !== undefined && last > start ? last : new Date(Date.parse(start) + DAY_MS).toISOString().slice(0, 10)
  return { startDate: start, endDate: end, startsAt: Date.parse(start), endsAt: Date.parse(end) }
}

/** The series an imported occurrence belongs to, by its UID in its calendar: so search shows one hit per series. */
const seriesOf = (
  context: ProjectionTools["context"],
  calendarId: number,
  uid: string,
  title: string | null,
  now: number,
) => {
  const held = context.database
    .prepare(
      `SELECT e.event_series_id AS id FROM calendar_entries ce JOIN events e ON e.id = ce.event_id
        WHERE ce.calendar_id = ? AND ce.ical_uid = ? AND e.event_series_id IS NOT NULL LIMIT 1`,
    )
    .get(calendarId, uid)?.id
  if (held != null) return Number(held)
  return Number(
    context.database
      .prepare(
        "INSERT INTO event_series (title, recurrence, origin, created_at, updated_at) VALUES (?, NULL, 'calendar', ?, ?) RETURNING id",
      )
      .get(title, now, now)?.id,
  )
}

/** A meeting or any other entry of a calendar the import names; its people are linked, never matched by name. */
const saveEntry = (projection: Projection, tools: ProjectionTools): string => {
  const { context } = tools
  const { fields, externalId } = projection
  const startsAt = millis(fields, "started_at")
  const ended = given<string>(fields, "ended_at")
  const endsAt =
    ended !== undefined ? millis(fields, "ended_at") : startsAt + (given<number>(fields, "duration") ?? 0) * 1000
  if (endsAt < startsAt) refusal("fields.ended_at is before started_at", "record.invalid", ["fields", "ended_at"])
  const allDay = given<boolean>(fields, "all_day") === true
  const calendarId = calendarOf(context, sourceAccount(projection), calendarNameOf(fields))
  const status = given<string>(fields, "status")
  const seriesUid = given<string>(fields, "recurrence_of")
  const entry: EntryInput = {
    externalId,
    kind: "single",
    // The store makes no event of an entry first seen cancelled, and keeps a past event's status when its copies
    // cancel: both suit a sync that sees a meeting go, not an export that says it was cancelled.
    status: status === "tentative" ? "tentative" : "confirmed",
    title: needed<string>(fields, "title"),
    description: given<string>(fields, "description") ?? null,
    location: given<string>(fields, "location") ?? null,
    url: given<string>(fields, "url") ?? null,
    ...(allDay ? { allDay: true, ...daysOf(fields) } : { allDay: false, startsAt, endsAt }),
    // An occurrence another calendar shares, by UID and slot, is the same event.
    ...(seriesUid === undefined ? {} : { icalUid: seriesUid, originalStartsAt: millis(fields, "original_start") }),
    participants: [],
  }
  const [saved] = calendarWritesOver(context).saveAll(calendarId, [entry], context.now())
  const eventId = Number(saved?.eventId)
  const now = context.now()
  if (status === "cancelled")
    context.database
      .prepare("UPDATE calendar_entries SET status = 'cancelled', updated_at = ? WHERE id = ?")
      .run(now, Number(saved?.id))
  if (status === "cancelled" || seriesUid !== undefined) {
    context.database
      .prepare(
        `UPDATE events SET status = CASE WHEN NOT EXISTS (SELECT 1 FROM calendar_entries WHERE event_id = events.id
           AND deleted_at IS NULL AND status <> 'cancelled') THEN 'cancelled' ELSE status END,
           event_series_id = coalesce(event_series_id, ?), updated_at = ? WHERE id = ?`,
      )
      .run(
        seriesUid === undefined ? null : seriesOf(context, calendarId, seriesUid, entry.title ?? null, now),
        now,
        eventId,
      )
    // Search reads the event's status and series, which no index trigger watches.
    context.database
      .prepare("INSERT OR IGNORE INTO event_index_pending (indexable_type, id) VALUES ('event', ?)")
      .run(eventId)
  }
  const organizer = personsOf(projection, tools, "organizer")
  relinkPeople(context, eventId, {
    organizer,
    attendee: personsOf(projection, tools, "attendees").filter((one) => !organizer.includes(one)),
  })
  return `event:${eventId}`
}

const saveEvent = (projection: Projection, tools: ProjectionTools): string => {
  importOnly(projection.source, "event")
  const call = projection.fields.kind === "call"
  rolesOfKind(projection, call ? ["counterpart"] : ["attendees", "organizer"])
  return call ? saveCall(projection, tools) : saveEntry(projection, tools)
}

/** A changed calendar, or a call turned meeting, would leave the entry stored behind: it stays where it is. */
const staysInCalendar = (ref: string, projection: Projection, { context }: ProjectionTools) => {
  const wanted = calendarNameOf(projection.fields)
  const held = context.database
    .prepare(
      "SELECT c.external_id FROM calendar_entries ce JOIN calendars c ON c.id = ce.calendar_id " +
        "WHERE ce.event_id = ? AND c.account_id = ?",
    )
    .get(requiredThing(context.database, ref).id, projection.accountId)?.external_id
  if (held !== undefined && held !== wanted)
    refusal(
      `an event stays in its calendar (${String(held)}): delete it and send it again under a new external_id`,
      "record.moved",
      ["fields", projection.fields.kind === "call" ? "kind" : "calendar"],
    )
}

/** A deleted record's message goes as a messenger's deleted message goes: the copy is a tombstone. */
const removeMessage = (ref: string, { context }: ProjectionTools) => {
  tombstone(context, requiredThing(context.database, ref).id)
}

/** Its entries in an import-only account's calendars go, and the event is marked deleted; no sync's entry is touched. */
const removeEvent = (ref: string, { context }: ProjectionTools) => {
  const eventId = requiredThing(context.database, ref).id
  const writes = calendarWritesOver(context)
  for (const row of context.database
    .prepare(
      "SELECT ce.calendar_id, ce.external_id, a.provider FROM calendar_entries ce " +
        "JOIN calendars c ON c.id = ce.calendar_id JOIN accounts a ON a.id = c.account_id WHERE ce.event_id = ?",
    )
    .all(eventId))
    if (isImportedProvider(String(row.provider)))
      writes.removeAll(Number(row.calendar_id), [String(row.external_id)], context.now())
  context.database
    .prepare("UPDATE events SET deleted_at = coalesce(deleted_at, ?), updated_at = ? WHERE id = ?")
    .run(context.now(), context.now(), eventId)
}

const restoreEvent = (ref: string, projection: Projection, tools: ProjectionTools) => {
  staysInCalendar(ref, projection, tools)
  const eventId = requiredThing(tools.context.database, saveEvent(projection, tools)).id
  tools.context.database
    .prepare("UPDATE events SET deleted_at = NULL, updated_at = ? WHERE id = ?")
    .run(tools.context.now(), eventId)
}

export const PHONE_PROJECTORS = {
  message: {
    create: (projection, tools) => saveMessage(projection, tools),
    update: updateMessage,
    remove: removeMessage,
    restore: (ref, projection, tools) => {
      staysInThread(ref, projection)
      saveMessage(projection, tools, true)
    },
  },
  event: {
    create: saveEvent,
    update: (ref, projection, tools) => {
      staysInCalendar(ref, projection, tools)
      saveEvent(projection, tools)
      return true
    },
    remove: removeEvent,
    restore: restoreEvent,
  },
} as const satisfies Record<string, RecordProjector>
