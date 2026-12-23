import { randomUUID } from "node:crypto"
import { CliError, isCliError } from "@wirecat/cli-base"
import { zonedMoment } from "@wirecat/cli-base/query"
import type { EntryInput, EventStore, StoredCalendar, StoredEntry, StoredParticipant } from "../meetings/index.js"
import type { AppIdentity } from "../ports/app.js"
import type { Warn } from "../runs/events.js"
import { afterWrite, madeDetails } from "../sends/after-write.js"
import { type Asker, type GuardSettings, guardFor, type SendGuard } from "../sends/guard.js"
import { guardedWrite } from "../sends/guarded.js"
import { keyedGuard } from "../sends/keyed-guard.js"
import { DEFAULT_PERMISSIONS, levelFor, type PermissionKey } from "../sends/permissions.js"
import { refuseSharedToken } from "../sends/profile-writes.js"
import { newOperationId } from "../sends/send-id.js"
import { isFeedCalendar } from "./feeds.js"
import { readIcs } from "./ics.js"
import { calendarIn, entryItem, eventIdOf, eventOf, plusDays } from "./reads.js"
import { kindBoundLines, repeatRule, ruleCount, ruleEnd, ruleEndingBefore, ruleLine, splitDates } from "./recurrence.js"
import {
  CALENDAR_WRITE_DEFAULTS,
  type CalendarWrite,
  type CalendarWriter,
  EVENTS_DELETE_SERIES_KEY,
  EVENTS_NOTIFY_KEY,
  type EventDraft,
  type EventPatch,
  type EventResponse,
  type FollowingScope,
  type WriteScope,
} from "./writer.js"

/** What a CLI or an MCP host hands the calendar writes for one profile. */
export interface CalendarWrites {
  writer: CalendarWriter
  app: AppIdentity
  /** The profile's levels, read on every write so a config change applies at once. */
  settings: () => GuardSettings & { configuredProfiles?: readonly string[] }
  /**
   * Keys a write must also pass beyond its command path, so denying them cannot be bypassed through the shared
   * commands: gcal names its generated API's (`api.calendar.events.insert`).
   */
  extraKeys?: (write: CalendarWrite) => readonly PermissionKey[]
  env?: NodeJS.ProcessEnv
  warn?: Warn
}

export const EVENT_RESPONSES: readonly EventResponse[] = ["accepted", "tentative", "declined"]

/** An event's fields as typed: times in the caller's zone; an all-day event's dates, `endDate` its last day. */
export interface EventFields {
  title?: string
  startTime?: string
  endTime?: string
  startDate?: string
  endDate?: string
  location?: string
  description?: string
  attendees?: string[]
  /** An RFC 5545 rule, with or without `RRULE:`; on a change, only with the series' scope. */
  repeat?: string
  /** A meeting service to make a new meeting link with, one of the writer's `conferences`. */
  conference?: string
}

export interface WriteContext {
  store: EventStore
  accountId: number
  writes: CalendarWrites
  /** A terminal's question, or an agent's go-ahead (WC-MCP-7). */
  ask: Asker
  now: number
  zone: string
  /** How the caller spells an input in a hint: `--notify or --no-notify` on the command line, `notify` over MCP. */
  names: {
    notify: string
    id: string
    calendar: string
    series: string
    following: string
    repeat: string
    conference: string
  }
}

/** Each write is checked by its command's path, the key a declared CLI's `commandPermissions` already knows. */
const COMMAND_KEY: Record<CalendarWrite, PermissionKey> = {
  create: "events.create",
  "quick-add": "events.create",
  import: "events.import",
  update: "events.update",
  delete: "events.delete",
  respond: "events.respond",
  move: "events.move",
}

const DATE = /^\d{4}-\d{2}-\d{2}$/u
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u

const dateOf = (text: string, what: string) => {
  const [year, month, day] = text.split("-").map(Number) as [number, number, number]
  if (!DATE.test(text) || new Date(Date.UTC(year, month - 1, day)).toISOString().slice(0, 10) !== text)
    throw new CliError("validation_error", `${what} of an all-day event is a date, YYYY-MM-DD`)
  return text
}

const momentOf = (text: string, zone: string) => zonedMoment(text, zone, { start: 0, end: text.length })

/**
 * Typed fields into a draft, or into a patch with only what was given. `allDay` is the kind of the event a patch
 * changes, for a repeat rule's UNTIL when the patch keeps the times.
 */
export const draftOf = (
  fields: EventFields,
  zone: string,
  { whole, allDay = false }: { whole: boolean; allDay?: boolean },
): EventPatch => {
  const patch: EventPatch = {}
  if (fields.title !== undefined) {
    if (!fields.title.trim()) throw new CliError("validation_error", "an event needs a title")
    patch.title = fields.title.trim()
  } else if (whole) throw new CliError("validation_error", "an event needs a title")
  const timed = fields.startTime !== undefined || fields.endTime !== undefined
  const dated = fields.startDate !== undefined || fields.endDate !== undefined
  if (timed && dated) throw new CliError("validation_error", "an event has start and end times, or dates, not both")
  if (timed || dated || whole) {
    const [start, end] = dated ? [fields.startDate, fields.endDate] : [fields.startTime, fields.endTime]
    if (start === undefined || end === undefined)
      throw new CliError("validation_error", "an event needs its start and its end")
    if (dated) {
      patch.startDate = dateOf(start, "the start")
      patch.endDate = plusDays(dateOf(end, "the end"), 1)
      if (patch.endDate <= patch.startDate) throw new CliError("validation_error", "the event ends before it starts")
    } else {
      patch.startsAt = momentOf(start, zone)
      patch.endsAt = momentOf(end, zone)
      if (patch.endsAt <= patch.startsAt) throw new CliError("validation_error", "the event ends before it starts")
    }
    patch.timezone = zone
  }
  if (fields.location !== undefined) patch.location = fields.location.trim() || null
  if (fields.description !== undefined) patch.description = fields.description.trim() || null
  if (fields.attendees !== undefined)
    patch.attendees = [...new Set(fields.attendees.map((one) => one.trim().toLowerCase()))].map((email) => {
      if (!EMAIL.test(email)) throw new CliError("validation_error", `${email} is not an email address`)
      return { email }
    })
  if (fields.repeat !== undefined)
    patch.recurrence = [
      repeatRule(fields.repeat, {
        allDay: patch.startDate !== undefined || (patch.startsAt === undefined && allDay),
      }),
    ]
  if (fields.conference !== undefined) patch.conference = { provider: fields.conference, requestId: randomUUID() }
  if (!whole && Object.keys(patch).length === 0) throw new CliError("validation_error", "nothing to change")
  return patch
}

/** A meeting link only from a service the writer names, and never over a link the attendees already have. */
const checkConference = (
  context: WriteContext,
  fields: EventFields,
  existing: readonly { joinUrl: string | null }[] = [],
) => {
  const wanted = fields.conference
  if (wanted === undefined) return
  const offered = context.writes.writer.conferences ?? []
  const flag = context.names.conference
  if (!offered.includes(wanted))
    throw new CliError(
      "validation_error",
      offered.length
        ? `${flag} takes ${offered.join(", ")}, not ${wanted}`
        : `this calendar cannot add a meeting link; leave out ${flag}`,
      { param: flag },
    )
  if (existing.some(({ joinUrl }) => joinUrl))
    throw new CliError(
      "validation_error",
      `the event already has a meeting link, which its attendees use; leave out ${flag}`,
      { reason: "event.conference-exists", param: flag },
    )
}

/** The profile's guard over the write's main key and its other keys (`keyedGuard`). */
const writeGuard = (context: WriteContext, extra: readonly PermissionKey[]): SendGuard => {
  const settings = context.writes.settings()
  const defaults = { ...DEFAULT_PERMISSIONS, ...CALENDAR_WRITE_DEFAULTS, ...settings.permissionDefaults }
  refuseSharedToken(context.writes.app, context.writes.env ?? process.env, settings.configuredProfiles)
  return keyedGuard(
    (ask) =>
      guardFor(
        context.writes.app,
        { ...settings, permissionDefaults: defaults },
        context.writes.warn ?? (() => {}),
        context.writes.env,
        ask,
      ),
    context.ask,
    (key) => levelFor(settings.permissions, key, defaults).level,
    extra,
  )
}

const notifyOf = (context: WriteContext, choice: boolean | undefined, others: boolean): boolean => {
  if (choice !== undefined) return choice
  if (others)
    throw new CliError(
      "validation_error",
      `the event has attendees other than you: say whether the provider mails them (${context.names.notify})`,
      { reason: "event.notify-required", param: context.names.notify },
    )
  return false
}

const hasOthers = (participants: readonly Pick<StoredParticipant, "self" | "resource">[]) =>
  participants.some((one) => !one.self && !one.resource)

const keysFor = (context: WriteContext, write: CalendarWrite, notify: boolean): PermissionKey[] => [
  ...(context.writes.extraKeys?.(write) ?? []),
  ...(notify ? [EVENTS_NOTIFY_KEY] : []),
]

const answerOf = (operationId: string, saved: StoredEntry | undefined, repeats = false) => ({
  operation_id: operationId,
  event: saved?.eventId == null ? null : `event:${saved.eventId}`,
  entry: saved ? entryItem(saved) : null,
  // Only the series is saved here; its occurrences come with the provider's expansion on the next sync.
  ...(repeats ? { hint: "sync to store its occurrences" } : {}),
})

/** An id every provider takes as a client-chosen one: Google's base32hex `[a-v0-9]`, a CalDAV UID, a Graph id. */
export const newEventId = (): string => randomUUID().replaceAll("-", "")

const ID = /^[a-v0-9]{5,1024}$/u

const idOf = (context: WriteContext, given: string | undefined) => {
  if (given !== undefined && !ID.test(given))
    throw new CliError(
      "validation_error",
      `${context.names.id} is the id a create's outcome_unknown named: 5 to 1024 of a-v and 0-9`,
      { param: context.names.id },
    )
  return given ?? newEventId()
}

/** A create whose answer was lost names its id, so the owner's retry finds the event instead of making another. */
const retryable = async <T>(context: WriteContext, id: string, write: () => Promise<T>): Promise<T> => {
  try {
    return await write()
  } catch (error) {
    if (isCliError(error) && error.code === "outcome_unknown")
      throw new CliError(
        "outcome_unknown",
        `${error.message} — repeat with ${context.names.id} ${id}: the provider then finds the event ` +
          "instead of making a second one",
        { ...error.details, operation_id: id },
      )
    throw error
  }
}

/** The save of a new event. A failure names its id: a create repeated with it finds the event. */
const savedAfterCreate = <T>(context: WriteContext, id: string, save: () => Promise<T>): Promise<T> =>
  afterWrite(
    {
      operationId: id,
      made: `the provider made event ${id}`,
      next: `sync to store it — do not create it again: a create repeated with ${context.names.id} ${id} finds it`,
      details: { id },
    },
    save,
  )

const savedAfterChange = <T>(reference: string, operationId: string, save: () => Promise<T>): Promise<T> =>
  afterWrite({ operationId, made: `the provider changed ${reference}` }, save)

const READ_ONLY = new Set(["reader", "free-busy"])

/** A calendar the account may only read refuses here, before any question is asked or anything is journaled. */
const writable = (calendar: StoredCalendar): StoredCalendar => {
  if (READ_ONLY.has(calendar.accessRole ?? ""))
    throw new CliError(
      "permission_error",
      isFeedCalendar(calendar)
        ? `calendar ${calendar.id} is a feed, read again from its address on every sync; its events cannot be changed`
        : `calendar ${calendar.id} is read-only for this account`,
      { reason: "calendar.read-only", sent: false },
    )
  return calendar
}

export const createEvent = async (
  context: WriteContext,
  calendarReference: string,
  fields: EventFields,
  options: { notify?: boolean; id?: string } = {},
) => {
  const calendar = writable(await calendarIn(context.store, context.accountId, calendarReference))
  checkConference(context, fields)
  const draft = draftOf(fields, context.zone, { whole: true }) as EventDraft
  const id = idOf(context, options.id)
  const notify = notifyOf(context, options.notify, (draft.attendees?.length ?? 0) > 0)
  const guard = writeGuard(context, keysFor(context, "create", notify))
  const entry = await retryable(context, id, () =>
    guardedWrite(
      guard,
      { chatId: null, kind: "edit", key: COMMAND_KEY.create, operationId: id, sendId: id, notify },
      () => context.writes.writer.create(calendar, draft, { id, notify }),
    ),
  )
  const [saved] = await savedAfterCreate(context, id, () =>
    context.store.saveEntries(calendar.id, [entry], context.now),
  )
  return answerOf(id, saved, draft.recurrence !== undefined)
}

/** The longest line `createEventFromText` sends; a quick add is one sentence, not a description. */
const TEXT_MAX = 1000
/** How far the provider's clock may run behind this computer's when a retry looks for what a lost quick add made. */
const CLOCK_SKEW_MS = 120_000
const TIME_DIGITS = 9

/**
 * A quick add's id: `q`, which no hex create id has, then when it was sent, so a retry knows from when to look for the
 * event it may have made.
 */
const quickId = (at: number) => `q${at.toString(32).padStart(TIME_DIGITS, "0")}${newEventId()}`
const QUICK_ID = new RegExp(`^q[a-v0-9]{${TIME_DIGITS}}[a-f0-9]{32}$`, "u")
const sentAt = (id: string) => Number.parseInt(id.slice(1, 1 + TIME_DIGITS), 32)

const wordsOf = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []

/**
 * What a lost quick add made: an event this account made on the calendar since the attempt, whose title's every word
 * is in the line. The provider builds the title from the line's own words.
 */
const lostQuickAdd = async (context: WriteContext, calendar: StoredCalendar, line: string, id: string) => {
  const quickAdded = context.writes.writer.quickAdded
  if (!quickAdded)
    throw new CliError(
      "validation_error",
      `this provider cannot find a lost quick add; leave out ${context.names.id}`,
      {
        param: context.names.id,
      },
    )
  const words = new Set(wordsOf(line))
  const found = (await quickAdded.call(context.writes.writer, calendar, sentAt(id) - CLOCK_SKEW_MS)).filter(
    (entry) => entry.status !== "cancelled" && wordsOf(entry.title ?? "").every((word) => words.has(word)),
  )
  if (found.length > 1)
    throw new CliError(
      "validation_error",
      `${found.length} events made since that attempt could be the one it added; look with events list ` +
        "changed_at>=today and add it again only if none is",
      { reason: "event.quick-add-ambiguous", operation_id: id, retryable: false },
    )
  return found[0]
}

/**
 * An event the provider makes from one line of text, as Google's quickAdd. Nobody is mailed unless `notify` says so:
 * the attendees are known only once the provider has read the text. The provider picks the event's id, so a retry
 * with the `id` a lost attempt named first looks for the event that attempt made.
 */
export const createEventFromText = async (
  context: WriteContext,
  calendarReference: string,
  text: string,
  options: { notify?: boolean; id?: string } = {},
) => {
  const quickAdd = context.writes.writer.quickAdd
  if (!quickAdd) throw new CliError("configuration_error", "this provider cannot make an event from text")
  const line = text.trim()
  if (!line) throw new CliError("validation_error", "the text is empty: say what, when and where")
  if (line.length > TEXT_MAX || /[\r\n]/u.test(line))
    throw new CliError("validation_error", `the text is one line of at most ${TEXT_MAX} characters`)
  if (options.id !== undefined && !QUICK_ID.test(options.id))
    throw new CliError("validation_error", `${context.names.id} is the id a quick add's outcome_unknown named`, {
      param: context.names.id,
    })
  const calendar = writable(await calendarIn(context.store, context.accountId, calendarReference))
  const lost = options.id === undefined ? undefined : await lostQuickAdd(context, calendar, line, options.id)
  const notify = options.notify ?? false
  const id = lost ? (options.id as string) : quickId(context.now)
  let entry: EntryInput
  if (lost) entry = lost
  else {
    const guard = writeGuard(context, keysFor(context, "quick-add", notify))
    entry = await retryable(context, id, () =>
      guardedWrite(
        guard,
        { chatId: null, kind: "edit", key: COMMAND_KEY["quick-add"], operationId: id, sendId: id, notify },
        () => quickAdd.call(context.writes.writer, calendar, line, { notify }),
      ),
    )
  }
  const [saved] = await savedAfterCreate(context, id, () =>
    context.store.saveEntries(calendar.id, [entry], context.now),
  )
  return answerOf(id, saved, (entry.recurrence?.length ?? 0) > 0)
}

/** The most events one import sends: a file of more is refused before anything goes. */
export const IMPORT_MAX = 500
const IMPORT_AGAIN = "Running the import again sends every event again under its UID"

/**
 * The events of an iCalendar text into a calendar, one provider call each, in the file's order. The whole import is
 * one write for the guard: one question, one journal line. A failure part way names the UIDs already imported, the one
 * the provider did not take (`failed`) or the store did not keep (`unsaved`), and is journaled as sent once any was made.
 */
export const importEvents = async (context: WriteContext, calendarReference: string, text: string) => {
  const writer = context.writes.writer
  if (!writer.importEvent) throw new CliError("configuration_error", "this provider cannot import events")
  const { events, skipped } = readIcs(text, context.zone)
  if (events.length === 0)
    throw new CliError(
      "validation_error",
      skipped.length
        ? `no event in the file can be imported: ${skipped.map(({ reason }) => reason).join("; ")}`
        : "the file holds no event (VEVENT)",
      { reason: "ics.no-events", skipped: skipped.map(({ uid, reason }) => ({ uid, reason })) },
    )
  if (events.length > IMPORT_MAX)
    throw new CliError(
      "validation_error",
      `the file holds ${events.length} events; one import takes at most ${IMPORT_MAX}`,
      { reason: "ics.too-many" },
    )
  const calendar = writable(await calendarIn(context.store, context.accountId, calendarReference))
  const guard = writeGuard(context, keysFor(context, "import", false))
  const id = newEventId()
  const imported: { uid: string; event: string | null; entry: ReturnType<typeof entryItem> | null }[] = []
  await guardedWrite(
    guard,
    { chatId: null, kind: "edit", key: COMMAND_KEY.import, operationId: id, sendId: id, notify: false },
    async () => {
      const done = () => imported.map(({ uid }) => uid)
      for (const event of events) {
        let entry: EntryInput
        try {
          const answered = await writer.importEvent?.call(writer, calendar, event)
          if (!answered) throw new CliError("invalid_response", "the provider returned no event")
          entry = answered
        } catch (error) {
          throw new CliError(
            isCliError(error) ? error.code : "provider_error",
            `${error instanceof Error ? error.message : String(error)} — at the event with UID ${event.uid}; ` +
              `${imported.length} of ${events.length} were imported before it (details.imported). ${IMPORT_AGAIN}`,
            {
              ...(isCliError(error) ? error.details : {}),
              ...(imported.length ? madeDetails(error, id) : { operation_id: id, retryable: false }),
              imported: done(),
              failed: event.uid,
            },
          )
        }
        const [saved] = await afterWrite(
          {
            operationId: id,
            made: `the provider imported the event with UID ${event.uid}, ${imported.length + 1} of ${events.length}`,
            next: `sync to store it. ${IMPORT_AGAIN}`,
            details: { imported: [...done(), event.uid], unsaved: event.uid },
          },
          () => context.store.saveEntries(calendar.id, [entry], context.now),
        )
        imported.push({
          uid: event.uid,
          event: saved?.eventId == null ? null : `event:${saved.eventId}`,
          entry: saved ? entryItem(saved) : null,
        })
      }
    },
  )
  return {
    operation_id: id,
    calendar: String(calendar.id),
    imported,
    skipped: skipped.map(({ uid, reason }) => ({ uid, reason })),
  }
}

interface Target {
  calendar: StoredCalendar
  /** The entry the owner named. */
  entry: StoredEntry
  /** What the write changes: the entry, or its series. */
  target: StoredEntry
  participants: StoredParticipant[]
}

const targetOf = async (
  context: WriteContext,
  reference: string,
  { calendar, scope }: { calendar?: string; scope: FollowingScope },
): Promise<Target> => {
  const details = await eventOf(context.store, context.accountId, eventIdOf(reference))
  const calendars = await context.store.calendars(context.accountId)
  const only = calendar === undefined ? undefined : await calendarIn(context.store, context.accountId, calendar)
  const live = details.entries.filter(
    (one) => one.deletedAt === null && one.status !== "cancelled" && (!only || one.calendarId === only.id),
  )
  const [entry] = live
  if (!entry) throw new CliError("not_found", `${reference} has no live copy${only ? ` on calendar ${only.id}` : ""}`)
  if (live.length > 1)
    throw new CliError(
      "validation_error",
      `${reference} is on calendars ${live.map(({ calendarId }) => calendarId).join(", ")}; name one with ` +
        `${context.names.calendar}`,
      { param: context.names.calendar },
    )
  const owner = writable(calendars.find(({ id }) => id === entry.calendarId) as StoredCalendar)
  let target = entry
  if (scope !== "this") {
    const flag = scope === "series" ? context.names.series : context.names.following
    if (entry.kind !== "occurrence" || !entry.seriesExternalId)
      throw new CliError("validation_error", `${reference} does not repeat; leave out ${flag}`, { param: flag })
    const series = await context.store.entry(entry.calendarId, entry.seriesExternalId)
    if (!series) throw new CliError("not_found", `the series of ${reference} is not stored; sync and try again`)
    target = series
  }
  if (!target.etag)
    throw new CliError("validation_error", `no provider version is stored for ${reference}; sync and try again`, {
      reason: "event.conflict",
      sent: false,
    })
  return {
    calendar: owner,
    entry,
    target,
    participants: details.participants.filter(({ entryId }) => entryId === entry.id),
  }
}

interface ScopeChoice {
  calendar?: string
  series?: boolean
  /** This occurrence and every later one of its series. */
  following?: boolean
  notify?: boolean
}

const scopeOf = (context: WriteContext, { series, following }: ScopeChoice): FollowingScope => {
  if (series && following)
    throw new CliError("validation_error", `choose ${context.names.series} or ${context.names.following}, not both`, {
      param: context.names.following,
    })
  return following ? "following" : series ? "series" : "this"
}

/**
 * A new COUNT or UNTIL that drops slots the series had deletes them as surely as a delete of the series does, so it
 * takes that key too. A bound this cannot compare with the old one counts as shorter.
 */
const shortens = (target: StoredEntry, rule: string, zone: string): boolean => {
  // A date UNTIL takes in its whole day.
  const endOf = (line: string, in_: string) => {
    const end = ruleEnd(line, in_)
    return end !== undefined && /UNTIL=\d{8}(?:;|$)/iu.test(line) ? end + 86_400_000 - 1 : end
  }
  const [until, count] = [endOf(rule, zone), ruleCount(rule)]
  if (until === undefined && count === undefined) return false
  const before = ruleLine(target.recurrence ?? [])
  const [wasUntil, wasCount] = before === undefined ? [] : [endOf(before, target.timezone ?? zone), ruleCount(before)]
  if (until !== undefined) return wasUntil === undefined || until < wasUntil
  return wasCount === undefined || Number(count) < Number(wasCount)
}

export const updateEvent = async (
  context: WriteContext,
  reference: string,
  fields: EventFields,
  options: ScopeChoice & { id?: string } = {},
): Promise<object> => {
  if (scopeOf(context, options) === "following") return updateFollowing(context, reference, fields, options)
  if (options.id !== undefined)
    throw new CliError("validation_error", `${context.names.id} goes with ${context.names.following} only`, {
      param: context.names.id,
    })
  const scope: WriteScope = options.series ? "series" : "this"
  if (fields.repeat !== undefined && scope !== "series")
    throw new CliError("validation_error", `a repeat rule belongs to the whole series: add ${context.names.series}`, {
      param: context.names.series,
    })
  const { calendar, entry: named, target, participants } = await targetOf(context, reference, { ...options, scope })
  checkConference(context, fields, [named, target])
  const patch = draftOf(fields, context.zone, { whole: false, allDay: target.allDay })
  const kept = (target.recurrence ?? []).filter((line) => !/^RRULE:/iu.test(line))
  if (patch.recurrence) patch.recurrence = [...patch.recurrence, ...kept]
  const switching = patch.startDate !== undefined ? !target.allDay : patch.startsAt !== undefined && target.allDay
  const bound = kindBoundLines(patch.recurrence ? kept : (target.recurrence ?? []))
  if (switching && bound.length)
    throw new CliError(
      "validation_error",
      `${reference} repeats with ${bound.join(", ")}, which hold a ${target.allDay ? "date" : "time"}; ` +
        (patch.recurrence || bound.some((line) => !/^RRULE:/iu.test(line))
          ? "change its kind in the calendar itself"
          : `give its rule again with ${context.names.repeat} and UNTIL as a ${target.allDay ? "UTC time" : "date"}`),
      { reason: "event.repeat-kind" },
    )
  const notify = notifyOf(context, options.notify, hasOthers(participants) || (patch.attendees?.length ?? 0) > 0)
  const ends = patch.recurrence !== undefined && shortens(target, patch.recurrence[0] as string, context.zone)
  const operationId = newOperationId()
  const entry = await guardedWrite(
    writeGuard(context, [...keysFor(context, "update", notify), ...(ends ? [EVENTS_DELETE_SERIES_KEY] : [])]),
    { chatId: null, kind: "edit", key: COMMAND_KEY.update, operationId, notify },
    () =>
      context.writes.writer.update(calendar, target.externalId, patch, { scope, etag: target.etag as string, notify }),
  )
  const [saved] = await savedAfterChange(reference, operationId, () =>
    context.store.saveEntries(calendar.id, [entry], context.now),
  )
  return answerOf(operationId, saved, patch.recurrence !== undefined || (switching && scope === "series"))
}

export const deleteEvent = async (
  context: WriteContext,
  reference: string,
  options: ScopeChoice = {},
): Promise<object> => {
  if (scopeOf(context, options) === "following") return deleteFollowing(context, reference, options)
  const scope: WriteScope = options.series ? "series" : "this"
  const { calendar, entry, target, participants } = await targetOf(context, reference, { ...options, scope })
  const notify = notifyOf(context, options.notify, hasOthers(participants))
  const operationId = newOperationId()
  await guardedWrite(
    writeGuard(context, keysFor(context, "delete", notify)),
    {
      chatId: null,
      kind: "edit",
      key: scope === "series" ? EVENTS_DELETE_SERIES_KEY : COMMAND_KEY.delete,
      operationId,
      notify,
    },
    () => context.writes.writer.remove(calendar, target.externalId, { scope, etag: target.etag as string, notify }),
  )
  const removed = await savedAfterChange(reference, operationId, () =>
    context.store.removeEntries(calendar.id, [target.externalId], context.now),
  )
  return {
    operation_id: operationId,
    event: entry.eventId === null ? null : `event:${entry.eventId}`,
    scope,
    removed,
  }
}

export const respondToEvent = async (
  context: WriteContext,
  reference: string,
  response: EventResponse,
  options: { calendar?: string; notify?: boolean } = {},
) => {
  if (!EVENT_RESPONSES.includes(response))
    throw new CliError("validation_error", `a response is one of ${EVENT_RESPONSES.join(", ")}`)
  const { calendar, target, participants } = await targetOf(context, reference, { ...options, scope: "this" })
  const notify = notifyOf(context, options.notify, hasOthers(participants))
  const operationId = newOperationId()
  const entry = await guardedWrite(
    writeGuard(context, keysFor(context, "respond", notify)),
    { chatId: null, kind: "edit", key: COMMAND_KEY.respond, operationId, notify },
    () => context.writes.writer.respond(calendar, target.externalId, response, { etag: target.etag as string, notify }),
  )
  const [saved] = await savedAfterChange(reference, operationId, () =>
    context.store.saveEntries(calendar.id, [entry], context.now),
  )
  return answerOf(operationId, saved)
}

interface Split {
  /** The occurrence's slot as first scheduled: a moved occurrence still splits where it belonged. */
  at: number
  /** The slot is the series' first: the change is the whole series'. */
  first: boolean
  rule: string
  /** The series already ends before the slot: an earlier try split it. */
  ended: boolean
  /** The zone a floating EXDATE or RDATE is read in. */
  zone: string
}

const midnight = (date: string) => Date.parse(`${date}T00:00:00Z`)

const splitOf = (context: WriteContext, reference: string, { entry, target }: Target): Split => {
  if (entry.originalStartsAt === null)
    throw new CliError("not_found", `the slot of ${reference} in its series is not stored; sync and try again`)
  const at = entry.originalStartsAt
  const rule = ruleLine(target.recurrence ?? [])
  if (!rule)
    throw new CliError(
      "validation_error",
      `the series of ${reference} repeats by single dates only; change it in the calendar itself`,
      { reason: "event.repeat-split" },
    )
  const zone = target.timezone ?? context.zone
  const end = ruleEnd(rule, zone)
  const first = target.allDay
    ? target.startDate !== null && at <= midnight(target.startDate)
    : at <= (target.startsAt ?? 0)
  return { at, first, rule, ended: end !== undefined && end < at, zone }
}

/** The old series' rule ending before the split, with the dates and other lines that belong before it. */
const endedRecurrence = (target: StoredEntry, split: Split) => [
  ruleEndingBefore(split.rule, split.at, { allDay: target.allDay }),
  ...(target.recurrence ?? []).filter((line) => !/^(RRULE|EXDATE|RDATE)[:;]/iu.test(line)),
  ...splitDates(target.recurrence ?? [], split.at, split.zone).before,
]

/** Each later write of a split carries what was done already, so the owner's retry completes it without a double. */
const afterCreate = async <T>(context: WriteContext, id: string, write: () => Promise<T>): Promise<T> => {
  try {
    return await write()
  } catch (error) {
    const code = isCliError(error) ? error.code : "provider_error"
    // A lost answer may have ended the old series: after a sync this occurrence is gone, and a retry finds nothing.
    const next =
      code === "outcome_unknown"
        ? `sync: if the series now ends before this occurrence, the split is done; if not, repeat with ` +
          `${context.names.id} ${id}, which finds the new series instead of making it again`
        : `repeat with ${context.names.id} ${id}: the new series is found, not made again, and the old one ends`
    const why = error instanceof Error ? error.message : String(error)
    throw new CliError(code, `${why}; the new series ${id} is made — ${next}`, madeDetails(error, id))
  }
}

/**
 * "This and all following" from the writer's own writes, so every provider has it: neither RFC 5545 nor Google's API has
 * such a change (https://developers.google.com/workspace/calendar/api/guides/recurringevents only warns against
 * changing the instances one by one for it). The new series is made first, under an id journaled before the call, and then the old one ends before the slot:
 * a conflict on the old series stops nothing being lost, and a retry with the id finds the new series. Until then
 * later slots show twice, never none.
 */
const updateFollowing = async (
  context: WriteContext,
  reference: string,
  fields: EventFields,
  options: ScopeChoice & { id?: string },
): Promise<object> => {
  if (fields.conference !== undefined)
    throw new CliError(
      "validation_error",
      `${context.names.conference} goes with one occurrence or ${context.names.series}, not ${context.names.following}`,
      { param: context.names.conference },
    )
  const found = await targetOf(context, reference, { ...options, scope: "following" })
  const { calendar, entry, target, participants } = found
  const split = splitOf(context, reference, found)
  if (split.first && !split.ended) {
    const { following: _following, id: _id, ...rest } = options
    return updateEvent(context, reference, fields, { ...rest, series: true })
  }
  const patch = draftOf(fields, context.zone, { whole: false, allDay: target.allDay })
  if ((patch.startDate !== undefined && !target.allDay) || (patch.startsAt !== undefined && target.allDay))
    throw new CliError(
      "validation_error",
      `a switch between timed and all-day changes the whole series: use ${context.names.series}`,
      { param: context.names.series, reason: "event.repeat-kind" },
    )
  const count = ruleCount(split.rule)
  if (count !== undefined && !patch.recurrence)
    throw new CliError(
      "validation_error",
      `the series repeats COUNT=${count} times, and only the provider knows how many come from this occurrence on; ` +
        `give the new part its own rule with ${context.names.repeat}, ending with UNTIL or its own COUNT`,
      { param: context.names.repeat, reason: "event.repeat-count" },
    )
  if (split.ended && options.id === undefined)
    throw new CliError(
      "validation_error",
      `the series of ${reference} already ends before it; if a split ended in outcome_unknown, repeat it with ` +
        `${context.names.id} and the id it named`,
      { param: context.names.id, reason: "event.repeat-split" },
    )
  const id = idOf(context, options.id)
  const draft: EventDraft = {
    title: patch.title ?? target.title ?? "",
    ...(patch.startsAt !== undefined || patch.startDate !== undefined
      ? { startsAt: patch.startsAt, endsAt: patch.endsAt, startDate: patch.startDate, endDate: patch.endDate }
      : target.allDay
        ? {
            startDate: new Date(split.at).toISOString().slice(0, 10),
            endDate: new Date(split.at + midnight(target.endDate as string) - midnight(target.startDate as string))
              .toISOString()
              .slice(0, 10),
          }
        : { startsAt: split.at, endsAt: split.at + (target.endsAt ?? 0) - (target.startsAt ?? 0) }),
    // A repeating event needs its zone at Google; the caller's stands in for a series stored without one.
    timezone: patch.timezone ?? target.timezone ?? context.zone,
    location: patch.location === undefined ? target.location : patch.location,
    description: patch.description === undefined ? target.description : patch.description,
    attendees:
      patch.attendees ??
      participants
        .filter(({ self }) => !self)
        .map(({ email, optional }) => ({ email, ...(optional ? { optional: true } : {}) })),
    recurrence: [
      patch.recurrence?.[0] ?? split.rule,
      ...splitDates(target.recurrence ?? [], split.at, split.zone).after,
    ],
  }
  for (const key of ["startsAt", "endsAt", "startDate", "endDate"] as const)
    if (draft[key] === undefined) delete draft[key]
  const notify = notifyOf(context, options.notify, hasOthers(participants) || (patch.attendees?.length ?? 0) > 0)
  const guard = writeGuard(context, [
    ...new Set([...keysFor(context, "create", notify), ...keysFor(context, "update", notify)]),
  ])
  const made = await retryable(context, id, () =>
    guardedWrite(
      guard,
      { chatId: null, kind: "edit", key: COMMAND_KEY.update, operationId: id, sendId: id, notify },
      () => context.writes.writer.create(calendar, draft, { id, notify }),
    ),
  )
  const written: EntryInput[] = [made]
  if (!split.ended)
    written.push(
      await afterCreate(context, id, () =>
        guardedWrite(
          guard,
          { chatId: null, kind: "edit", key: COMMAND_KEY.update, operationId: newOperationId(), notify },
          () =>
            context.writes.writer.update(
              calendar,
              target.externalId,
              { recurrence: endedRecurrence(target, split) },
              { scope: "series", etag: target.etag as string, notify },
            ),
        ),
      ),
    )
  const [saved, ended] = await savedAfterCreate(context, id, () =>
    context.store.saveEntries(calendar.id, written, context.now),
  )
  return {
    operation_id: id,
    event: entry.eventId === null ? null : `event:${entry.eventId}`,
    scope: "following",
    entry: saved ? entryItem(saved) : null,
    ended: ended ? entryItem(ended) : null,
    hint: "sync to store the occurrences of both series",
  }
}

/**
 * The series ends before the occurrence. The earlier ones stay, so it takes the key of a deletion that asks, not the
 * series'.
 */
const deleteFollowing = async (context: WriteContext, reference: string, options: ScopeChoice): Promise<object> => {
  const found = await targetOf(context, reference, { ...options, scope: "following" })
  const { calendar, entry, target, participants } = found
  const split = splitOf(context, reference, found)
  if (split.first) {
    const { following: _following, ...rest } = options
    return deleteEvent(context, reference, { ...rest, series: true })
  }
  if (split.ended)
    throw new CliError("validation_error", `the series of ${reference} already ends before it; sync to see it`, {
      reason: "event.repeat-split",
    })
  const notify = notifyOf(context, options.notify, hasOthers(participants))
  const operationId = newOperationId()
  const recurrence = endedRecurrence(target, split)
  const written = await guardedWrite(
    writeGuard(context, keysFor(context, "update", notify)),
    { chatId: null, kind: "edit", key: COMMAND_KEY.delete, operationId, notify },
    () =>
      context.writes.writer.update(
        calendar,
        target.externalId,
        { recurrence },
        { scope: "series", etag: target.etag as string, notify },
      ),
  )
  const { ended, removed } = await savedAfterChange(reference, operationId, async () => {
    const [ended] = await context.store.saveEntries(calendar.id, [written], context.now)
    return { ended, removed: await context.store.removeEntries(calendar.id, [entry.externalId], context.now) }
  })
  return {
    operation_id: operationId,
    event: entry.eventId === null ? null : `event:${entry.eventId}`,
    scope: "following",
    removed,
    ended: ended ? entryItem(ended) : null,
    ...(ruleCount(split.rule) === undefined ? {} : { converted: `COUNT became ${recurrence[0]?.slice(6)}` }),
    hint: "sync to cancel the later occurrences stored",
  }
}

const WRITABLE = new Set(["owner", "writer"])

/**
 * The event, under the same id, to another calendar of the same account. A repeating event moves whole: an
 * occurrence alone cannot change calendar at Google, and moving one copy of a series apart would split it.
 */
export const moveEvent = async (
  context: WriteContext,
  reference: string,
  toCalendar: string,
  options: { calendar?: string; series?: boolean; notify?: boolean } = {},
) => {
  const move = context.writes.writer.move?.bind(context.writes.writer)
  if (!move) throw new CliError("configuration_error", `${context.writes.writer.provider} cannot move events`)
  const { calendar, target, participants } = await targetOf(context, reference, {
    ...options,
    scope: options.series ? "series" : "this",
  })
  if (target.kind === "occurrence")
    throw new CliError(
      "validation_error",
      `${reference} is one occurrence of a repeating event, which moves whole: add ${context.names.series}`,
      { param: context.names.series },
    )
  const destination = await calendarIn(context.store, context.accountId, toCalendar)
  if (destination.id === calendar.id)
    throw new CliError("validation_error", `${reference} is on calendar ${calendar.id} already`)
  if (!WRITABLE.has(destination.accessRole ?? ""))
    throw new CliError("permission_error", `calendar ${destination.id} takes no new events from this account`, {
      reason: "calendar.read-only",
    })
  if (target.eventType && target.eventType !== "default")
    // https://developers.google.com/workspace/calendar/api/v3/reference/events/move: only default events move.
    throw new CliError("validation_error", `a ${target.eventType} event stays on its calendar`, {
      reason: "event.unmovable",
    })
  const notify = notifyOf(context, options.notify, hasOthers(participants))
  const operationId = newOperationId()
  const moved = await guardedWrite(
    writeGuard(context, keysFor(context, "move", notify)),
    { chatId: null, kind: "edit", key: COMMAND_KEY.move, operationId, notify },
    () => move(calendar, target.externalId, destination, { etag: target.etag as string, notify }),
  )
  // The shared UID joins the new copy to the same event as the cancelled one; a provider may leave it out of a move.
  const entry = { ...moved, icalUid: moved.icalUid ?? target.icalUid }
  const saved = await savedAfterChange(reference, operationId, () =>
    context.store.moveEntry(calendar.id, target.externalId, { calendarId: destination.id, entry }, context.now),
  )
  return {
    ...answerOf(operationId, saved, target.kind === "series"),
    from_calendar: String(calendar.id),
    calendar: String(destination.id),
    // Stored once here, the copy would stay as it is now: no sync reads a calendar that does not sync.
    ...(destination.synced
      ? {}
      : { hint: `calendar ${destination.id} does not sync: calendars sync ${destination.id} keeps the event current` }),
  }
}
