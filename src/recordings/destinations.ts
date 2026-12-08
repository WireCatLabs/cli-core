import { existsSync, linkSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { timezoneOf } from "@wirecat/cli-base/query"
import { errorLineOf } from "../background/deliver.js"
import { findProgram } from "../background/schedules.js"
import { type ServerSystem, TIMED_OUT } from "../background/system.js"
import { wallClock } from "../cli/local-times.js"
import type { CrmCandidate } from "../crm/index.js"
import type { MeetingCrmRecord, Metadata } from "../meetings/index.js"
import { withoutProfileOf } from "../ports/wirecat-tools.js"
import type { RecordingOutcome, StoredRecording } from "../store/sqlite/recording-outcomes.js"
import type { MessageStore } from "../store/store.js"
import type { AccountKey } from "../store/types.js"
import { recordingRef } from "./failures.js"
import { type Subject, transcriptOf } from "./recording-view.js"
import { destinationName, type RuleBody, type RuleDestination } from "./rule.js"
import type { StepOutput } from "./steps.js"

/**
 * One write to one place, as plain data: the run log keeps it, so the owner reads what is sent before it goes.
 * `edited`: the owner changed the proposed text before confirming it.
 */
export type Write = { what: string; text: string; edited?: true } & (
  | {
      to: "crm"
      tool: string
      profile: string
      kind: "comment" | "task"
      subject: string
      /** Which rule chose the record, its level and the records it could have gone on, for the run log. */
      by?: string
      level?: RecordLevel
      others?: Candidate[]
      title?: string
      due?: string
    }
  | { to: "notion"; profile: string; place: ["--parent" | "--into", string]; title: string }
  | { to: "folder"; folder: string; name: string; replaces?: string }
)

export interface Skip {
  why: string
  fix: string
  /** The CRM could not be asked now (a timeout, a lost sign-in): the run reports it, not only the log. */
  failed?: true
}

/** What a write ended in. `unknown`: it may have happened, so it is never repeated by itself. */
export type Written =
  | { status: "done"; ref: string | null }
  | { status: "failed" | "outcome_unknown"; why: string; fix: string }

const bullets = (lines: string[]) => lines.map((line) => `- ${line}`).join("\n")

/** An output as Markdown, which every place shows readably. */
export const textOf = (output: StepOutput): string => {
  if (output.shape === "text") return output.text
  if (output.shape === "tasks")
    return bullets(output.tasks.map(({ title, due, assignee }) => [title, assignee, due].filter(Boolean).join(" · ")))
  return [output.overview, bullets(output.next_steps)].filter(Boolean).join("\n\n")
}

const stepsOf = (destination: { steps?: string[] | undefined }, body: RuleBody) =>
  destination.steps ?? body.steps.map((step) => step.id)

const pageOf = (destination: { steps?: string[] | undefined }, body: RuleBody, outputs: Record<string, StepOutput>) => {
  const picked = stepsOf(destination, body).filter((id) => outputs[id])
  return picked
    .map((id) => `${picked.length > 1 ? `## ${id}\n\n` : ""}${textOf(outputs[id] as StepOutput)}`)
    .join("\n\n")
}

const dayOf = ({ recording }: Subject) =>
  wallClock(timezoneOf()).date(new Date(recording.startedAt ?? recording.createdAt).toISOString())

const titleOf = (subject: Subject) =>
  `${dayOf(subject)} ${subject.client?.name ?? subject.recording.title ?? subject.client?.phone ?? subject.source.tool}`

/** The order a note's record is chosen in: the first level with any record wins (owner's rule, 2026-12-08). */
export const RECORD_LEVELS = ["open deal", "open lead", "contact", "closed deal", "closed lead"] as const
export type RecordLevel = (typeof RECORD_LEVELS)[number]

/** A record the note could have gone on, as the run log lists it beside the chosen one. */
export interface Candidate {
  kind: CrmCandidate["kind"]
  id: string
  level: RecordLevel
}

/** What a CRM's `records lookup` answered for one number: its records, or that the installed CLI has no such command. */
export type Looked = { found: CrmCandidate[] } | { missing: true } | { failed: Skip }

/** Asks a CRM's CLI for the records under a phone number; the runner asks once a run for each number. */
export type CrmLookup = (tool: string, profile: string, phone: string, bound?: string) => Promise<Looked>

/**
 * The record a note goes on, which rule chose it and its level, and the other records it could have gone on: the run
 * log shows them, so the owner or an agent can send the note elsewhere.
 */
export interface Chosen {
  subject: string
  by: string
  level?: RecordLevel
  others?: Candidate[]
}

/** A lead made later than this after the call is another enquiry, not the one the call was about. */
const LEAD_AFTER_CALL_MS = 3_600_000

/** An open deal unchanged this long before the call is abandoned, not closed in the CRM (owner's rule, 2026-12-08). */
const STALE_DEAL_MS = 90 * 86_400_000

const subjectOfRecord = (kind: "lead" | "deal" | "person" | "organization", id: string) => `${kind}:crm:${id}`

const levelOf = (one: CrmCandidate, startedAt: number, bound: boolean): RecordLevel | undefined => {
  if (one.kind === "person") return "contact"
  // A bound record the CRM did not answer for has no status, and counts as open: the CRM bound the call to it.
  const open = one.status !== "closed"
  if (one.kind === "deal") {
    const stale = one.updatedAt != null && one.updatedAt < startedAt - STALE_DEAL_MS
    return open && !stale ? "open deal" : "closed deal"
  }
  if (one.kind !== "lead") return undefined
  if (!open) return "closed lead"
  const early = one.createdAt === null || one.createdAt <= startedAt + LEAD_AFTER_CALL_MS
  return bound || early ? "open lead" : undefined
}

/**
 * The record a note goes on (owner's rule, 2026-12-08): the first of `RECORD_LEVELS` with any record; inside a level
 * the call's own binding, else the newest. Undefined only when there is no record at all.
 */
export const chosenRecord = (
  found: readonly CrmCandidate[],
  startedAt: number,
  bound?: MeetingCrmRecord & { by: string },
): Chosen | undefined => {
  const isBound = (one: CrmCandidate) => one.kind === bound?.kind && one.externalId === bound.externalId
  const all =
    bound && !found.some(isBound)
      ? [...found, { kind: bound.kind, externalId: bound.externalId, createdAt: null, status: null }]
      : found
  const ranked = all
    .flatMap((one) => {
      const level = levelOf(one, startedAt, isBound(one))
      return level ? [{ one, level }] : []
    })
    .sort(
      (a, b) =>
        RECORD_LEVELS.indexOf(a.level) - RECORD_LEVELS.indexOf(b.level) ||
        Number(isBound(b.one)) - Number(isBound(a.one)) ||
        (b.one.createdAt ?? 0) - (a.one.createdAt ?? 0),
    )
  const [first, ...rest] = ranked
  if (!first) return undefined
  return {
    subject: subjectOfRecord(first.one.kind, first.one.externalId),
    by: bound && isBound(first.one) ? bound.by : `the newest ${first.level} under the call's number`,
    level: first.level,
    others: rest.map(({ one, level }) => ({ kind: one.kind, id: one.externalId, level })),
  }
}

/** The record the call's own source bound it to, as `SourceMeeting.crmRecord` saved it in the metadata. */
export const crmRecordOf = (metadata: Metadata): MeetingCrmRecord | undefined => {
  const found = metadata?.crmRecord as { kind?: unknown; externalId?: unknown } | null | undefined
  if (!found || typeof found.externalId !== "string" || !found.externalId) return undefined
  return found.kind === "lead" || found.kind === "deal" || found.kind === "person"
    ? { kind: found.kind, externalId: found.externalId }
    : undefined
}

/** The client's one contact in WireCat's copy: what an older CRM CLI without `records lookup` leaves to go on. */
const copiedContact = async (
  store: MessageStore,
  account: AccountKey,
  { tool, profile }: { tool: string; profile: string },
  { client }: Subject,
): Promise<Chosen | Skip> => {
  const people = `${tool} ${profile} people list`
  const missing = `the installed ${tool} does not find records by phone, so only the client's one contact in WireCat's copy was looked for`
  if (!client) return { why: `${missing}, and WireCat does not know who the client is`, fix: people }
  if (client.personId === null)
    return { why: `${missing}, and the client is not linked to a person in ${tool}`, fix: people }
  const contacts = await store.crm.externalIdsOf(account, `person:${client.personId}`)
  const [contact] = contacts
  if (!contact || contacts.length > 1)
    return {
      why: contact
        ? `${missing}, and the client has ${contacts.length} contacts in ${tool} ${profile}`
        : `${missing}, and the client has no contact in ${tool} ${profile}`,
      fix: contact ? people : `${tool} ${profile} sync`,
    }
  return {
    subject: subjectOfRecord("person", contact),
    by: `the client's one contact in WireCat's copy; ${missing}`,
    level: "contact",
  }
}

/**
 * The CRM record a recording goes on, chosen among the call's own binding and the records under the client's number
 * (`chosenRecord`).
 */
export const recordOf = async (
  store: MessageStore,
  destination: Extract<RuleDestination, { to: "crm" }>,
  subject: Subject,
  lookup: CrmLookup,
): Promise<(Chosen & { deal?: string }) | Skip> => {
  const { tool, profile } = destination
  const profiles = await store.accounts.profiles()
  const account = profiles[tool]?.[profile]
  if (!account)
    return { why: `${tool} has no profile "${profile}" in WireCat any more`, fix: `${tool} ${profile} session start` }
  const { source, recording, details, client } = subject
  const from = profiles[source.tool]?.[source.profile]
  // A binding names a record of the source's own CRM, so it holds only when the note goes to that same account.
  const binding =
    from?.provider === account.provider && from.account === account.account
      ? crmRecordOf(details.meeting.metadata)
      : undefined
  const bound = binding && { ...binding, by: `the call's own binding in ${source.tool} ${source.profile}` }
  const startedAt = recording.startedAt ?? recording.createdAt
  const phone = recording.clientPhone ?? client?.phone ?? null
  const none = {
    why: phone
      ? `no CRM record: ${tool} ${profile} has no lead, deal or contact under the call's number (an open lead made over an hour after the call does not count), and the call is bound to none`
      : "no CRM record: the call has no client number to look one up by, and is bound to none",
    fix: `add the client to ${tool}, or bind the call to a record there`,
  }
  const target = binding && subjectOfRecord(binding.kind, binding.externalId)
  const looked: Looked = phone ? await lookup(tool, profile, phone, target) : { found: [] }
  if ("failed" in looked && !bound) return looked.failed
  // The binding alone is an answer, so a failed lookup only costs the other candidates.
  const told = bound && "failed" in looked ? { ...bound, by: `${bound.by}; ${looked.failed.why}` } : bound
  const chosen =
    "missing" in looked && !bound
      ? await copiedContact(store, account, destination, subject)
      : chosenRecord("found" in looked ? looked.found : [], startedAt, told)
  return chosen ? withDeal(store, account, destination, subject, chosen) : none
}

/** With `on: contact+deal`, a contact's one open deal in WireCat's copy gets the note too; a lead has no deal. */
const withDeal = async (
  store: MessageStore,
  account: AccountKey,
  destination: Extract<RuleDestination, { to: "crm" }>,
  { client }: Subject,
  chosen: Chosen | Skip,
): Promise<(Chosen & { deal?: string }) | Skip> => {
  if (!("subject" in chosen) || destination.on !== "contact+deal" || !chosen.subject.startsWith("person:crm:"))
    return chosen
  if (client?.personId == null) return chosen
  const person = `person:${client.personId}`
  const contacts = await store.crm.externalIdsOf(account, person)
  if (!contacts.includes(chosen.subject.slice("person:crm:".length))) return chosen
  const { items } = await store.deals.list({ account, person, status: "open", limit: 2 })
  return items.length === 1 && items[0] ? { ...chosen, deal: items[0].ref } : chosen
}

/** How a time reads in a note's first line: `7 декабря, 14:05 МСК` or `December 7, 14:05 MSK`. */
const OFFSET = /^GMT(?:([+-])(\d{1,2})(?::?(\d{2}))?)?$/

const offsetMinutes = (zone: string, at: number): number => {
  const name = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longOffset" })
    .formatToParts(at)
    .find((part) => part.type === "timeZoneName")?.value
  const [, sign, hours = "0", minutes = "0"] = OFFSET.exec(name ?? "GMT") ?? []
  return (sign === "-" ? -1 : 1) * (Number(hours) * 60 + Number(minutes))
}

const usableZone = (zone: string | null | undefined): string | undefined => {
  if (!zone) return undefined
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone })
    return zone
  } catch {
    return undefined
  }
}

/** Moscow time has its own name in Russian business: a client's portal in Russia reads `МСК`, not `UTC+3`. */
const zoneLabel = (minutes: number, russian: boolean) => {
  if (minutes === 180) return russian ? "МСК" : "MSK"
  if (minutes === 0) return "UTC"
  const hours = Math.trunc(Math.abs(minutes) / 60)
  const rest = Math.abs(minutes) % 60
  return `UTC${minutes < 0 ? "-" : "+"}${hours}${rest ? `:${String(rest).padStart(2, "0")}` : ""}`
}

/**
 * A CRM note's first line, so a manager who opens the record sees which call it is about: when it was, in the
 * call's own zone (the portal's for Bitrix24) or else this computer's, and who took it.
 */
export const noteHeader = (subject: Subject, language: string): string => {
  const { recording, details } = subject
  const russian = language === "ru"
  const at = recording.startedAt ?? recording.createdAt
  const zone = usableZone(details.meeting.timezone) ?? timezoneOf()
  const minutes = offsetMinutes(zone, at)
  const wall = new Date(at + minutes * 60_000)
  const day = new Intl.DateTimeFormat(russian ? "ru" : "en", { day: "numeric", month: "long", timeZone: "UTC" }).format(
    wall,
  )
  const time = `${String(wall.getUTCHours()).padStart(2, "0")}:${String(wall.getUTCMinutes()).padStart(2, "0")}`
  const manager =
    details.meeting.manager?.name ?? details.participants.find((one) => one.role === "manager")?.displayName
  const by = manager ? ` (${manager})` : ""
  const call = recording.direction !== null || recording.clientPhone !== null
  return russian
    ? `Заметка по ${call ? "звонку" : "встрече"} ${day}, ${time} ${zoneLabel(minutes, true)}${by}, WireCat:`
    : `Note on the ${call ? "call" : "meeting"} of ${day}, ${time} ${zoneLabel(minutes, false)}${by}, WireCat:`
}

const noteLanguage = (body: RuleBody, subject: Subject) => {
  const wanted = body.language ?? "call"
  return wanted === "call" ? (transcriptOf(subject).language ?? "en").slice(0, 2) : wanted
}

/** Every write one destination needs, or why it gets none. Writes nothing itself. */
export const planned = async (
  store: MessageStore,
  rule: { name: string; body: RuleBody },
  destination: RuleDestination,
  subject: Subject,
  outputs: Record<string, StepOutput>,
  lookup: CrmLookup,
): Promise<Write[] | Skip> => {
  const name = destinationName(destination)
  if (destination.to === "wirecat") return []
  if (destination.to === "notion") {
    const place: ["--parent" | "--into", string] = destination.parent
      ? ["--parent", destination.parent]
      : ["--into", destination.into ?? ""]
    const text = pageOf(destination, rule.body, outputs)
    return [{ to: "notion", what: name, profile: destination.profile, place, title: titleOf(subject), text }]
  }
  if (destination.to === "folder")
    return [
      {
        to: "folder",
        what: name,
        folder: destination.path,
        name: fileName(titleOf(subject)),
        text: fileText(destination, rule, subject, outputs),
      },
    ]
  const { tool, profile } = destination
  const comment = destination.comment === undefined ? undefined : outputs[destination.comment]
  const tasks = destination.tasks === undefined ? undefined : outputs[destination.tasks]
  // Nothing to send costs the CRM no request.
  if (!comment && tasks?.shape !== "tasks") return []
  const record = await recordOf(store, destination, subject, lookup)
  if (!("subject" in record)) return record
  const subjects = [record.subject, ...(record.deal ? [record.deal] : [])]
  const on = subjects.at(-1) as string
  const { by, level, others } = record
  const choice = { by, ...(level ? { level } : {}), ...(others ? { others } : {}) }
  const header = comment ? noteHeader(subject, noteLanguage(rule.body, subject)) : ""
  return [
    // One write for each record: amoCRM and Attio take a single subject.
    ...(comment
      ? subjects.map((one, index) => ({
          to: "crm" as const,
          what: `${name}:comment:${index === 0 ? "contact" : "deal"}`,
          tool,
          profile,
          kind: "comment" as const,
          subject: one,
          ...(index === 0 ? choice : { by: "the contact's one open deal in WireCat's copy" }),
          text: `${header}\n\n${textOf(comment)}`,
        }))
      : []),
    ...(tasks?.shape === "tasks"
      ? tasks.tasks.map((task, index) => ({
          to: "crm" as const,
          what: `${name}:task:${index + 1}`,
          tool,
          profile,
          kind: "task" as const,
          subject: on,
          ...(subjects.length > 1 ? { by: "the contact's one open deal in WireCat's copy" } : choice),
          title: task.title,
          text: "",
          ...(task.due && /^\d{4}-\d{2}-\d{2}$/.test(task.due) ? { due: task.due } : {}),
        }))
      : []),
  ]
}

/** A name every file system takes: no separators or control characters, and never hidden. */
const fileName = (title: string) =>
  title
    .normalize("NFC")
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it takes out
    .replace(/[\\/:*?"<>|#^[\]\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[. ]+|[. ]+$/g, "")
    .slice(0, 100) || "recording"

const fileText = (
  destination: Extract<RuleDestination, { to: "folder" }>,
  rule: { name: string; body: RuleBody },
  subject: Subject,
  outputs: Record<string, StepOutput>,
) => {
  const { recording, source, client, deal, details } = subject
  const people = details.participants.map((one) => one.person?.name ?? one.displayName ?? one.email).filter(Boolean)
  const linked = (name: string) => (destination.format === "obsidian" ? `[[${fileName(name)}]]` : name)
  const front = {
    date: new Date(recording.startedAt ?? recording.createdAt).toISOString(),
    source: `${source.tool} ${source.profile}`,
    recording: `meeting:${recording.accountId}/${recording.meetingId}`,
    rule: rule.name,
    people: people.map((name) => linked(name as string)),
    ...(client?.name ? { client: linked(client.name) } : {}),
    ...(deal ? { deal: deal.title } : {}),
  }
  // A JSON value is a YAML value, so names other people chose cannot add a field.
  const lines = Object.entries(front).map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
  return `---\n${lines.join("\n")}\n---\n\n${pageOf(destination, rule.body, outputs)}\n`
}

const TIMEOUT_MS = 120_000

const argvOf = (write: Exclude<Write, { to: "folder" }>): string[] => {
  if (write.to === "notion")
    return [
      "notion",
      write.profile,
      "documents",
      "create",
      ...write.place,
      "--title",
      write.title,
      "--file",
      "-",
      "--json",
    ]
  // The text goes on stdin: a command line is seen by every program on the computer and has a length limit.
  return [
    write.tool,
    write.profile,
    "activities",
    "create",
    write.kind,
    `--subject=${write.subject}`,
    ...(write.title ? [`--title=${write.title}`] : []),
    ...(write.text ? ["--text-file", "-"] : []),
    ...(write.due ? [`--due=${write.due}`] : []),
    "--json",
  ]
}

const PROBE_TIMEOUT_MS = 20_000

/** What the installed CLI's `activities create` takes: `comment`, `task` or both, and the text on stdin. */
export interface ActivityCreate {
  kinds: readonly string[]
  textFile: boolean
}

/**
 * What the installed CLI's `activities create` takes, from its own command contract. `undefined` when it is not
 * installed or does not answer, so the send says why later instead of a guess now.
 */
export const activityCreateOf = async (
  system: ServerSystem,
  env: NodeJS.ProcessEnv,
  tool: string,
): Promise<ActivityCreate | undefined> => {
  const program = findProgram(tool, env, system.platform)
  if (!program) return undefined
  const childEnv = withoutProfileOf(env, tool)
  try {
    const ran = await system.run([program, "commands", "info", "activities", "create", "--json"], childEnv, {
      timeoutMs: PROBE_TIMEOUT_MS,
    })
    // An older CLI without the command creates neither.
    if (ran.code !== 0)
      return errorLineOf(ran.stderr)?.message.startsWith("unknown command path")
        ? { kinds: [], textFile: false }
        : undefined
    const contract = JSON.parse(ran.stdout) as {
      inputSchema?: {
        properties?: {
          arguments?: { properties?: { kind?: { enum?: unknown } } }
          options?: { properties?: Record<string, unknown> }
        }
      }
    }
    const kinds = contract.inputSchema?.properties?.arguments?.properties?.kind?.enum
    if (!Array.isArray(kinds)) return undefined
    return {
      kinds: kinds.filter((one): one is string => typeof one === "string"),
      textFile: contract.inputSchema?.properties?.options?.properties?.["text-file"] !== undefined,
    }
  } catch {
    return undefined
  }
}

const LOOKUP_TIMEOUT_MS = 60_000
const KINDS = new Set(["lead", "deal", "person", "organization"])

const candidatesIn = (stdout: string): CrmCandidate[] | undefined => {
  try {
    const { items } = JSON.parse(stdout) as { items?: unknown }
    if (!Array.isArray(items)) return undefined
    const epochOf = (value: unknown) => {
      const ms = typeof value === "string" ? Date.parse(value) : Number.NaN
      return Number.isNaN(ms) ? null : ms
    }
    return items.flatMap(
      (one: { kind?: unknown; id?: unknown; status?: unknown; created_at?: unknown; updated_at?: unknown }) => {
        if (typeof one?.kind !== "string" || !KINDS.has(one.kind) || typeof one.id !== "string") return []
        return [
          {
            kind: one.kind as CrmCandidate["kind"],
            externalId: one.id,
            createdAt: epochOf(one.created_at),
            updatedAt: epochOf(one.updated_at),
            // 0.36.9 of bitrix24-cli still says junk or converted for a closed lead.
            status: one.status === "open" ? "open" : typeof one.status === "string" ? "closed" : null,
          },
        ]
      },
    )
  } catch {
    return undefined
  }
}

/**
 * Asks the CRM's CLI for the records under a number with `records lookup`, the number on stdin; each number once for
 * the lookup's life, since a CRM limits its requests a day. `bound`, the call's own record as `deal:crm:<id>`, is
 * answered too: a number need not lead to it, and its level needs its status. An older CLI without the command, or
 * without `--target`, answers `missing`.
 */
export const crmLookupOf = (system: ServerSystem, env: NodeJS.ProcessEnv): CrmLookup => {
  const asked = new Map<string, Promise<Looked>>()
  const ask = async (tool: string, profile: string, phone: string, bound?: string): Promise<Looked> => {
    const program = findProgram(tool, env, system.platform)
    if (!program)
      return {
        failed: {
          why: `${tool} is not installed, or not on PATH`,
          fix: `install ${tool}, then run the rule again`,
          failed: true,
        },
      }
    const ran = await system.run(
      [program, profile, "records", "lookup", "--file", "-", ...(bound ? ["--target", bound] : []), "--json"],
      withoutProfileOf(env, tool),
      {
        timeoutMs: LOOKUP_TIMEOUT_MS,
        input: phone,
      },
    )
    if (ran.code === 0) {
      const found = candidatesIn(ran.stdout)
      if (found) return { found }
    }
    const error = errorLineOf(ran.stderr)
    if (/^unknown (command '(records|lookup)'|option '--target')/.test(error?.message ?? "")) return { missing: true }
    return {
      failed: {
        why: `${tool} ${profile} could not look up the call's number: ${
          ran.code === TIMED_OUT ? "no answer in a minute" : error?.message || `it ended with code ${ran.code}`
        }`,
        fix: `${tool} ${profile} session status --check`,
        failed: true,
      },
    }
  }
  return (tool, profile, phone, bound) => {
    const key = JSON.stringify([tool, profile, phone, bound])
    let found = asked.get(key)
    if (!found) {
      found = ask(tool, profile, phone, bound)
      asked.set(key, found)
    }
    return found
  }
}

const refIn = (stdout: string): string | null => {
  try {
    const { item } = JSON.parse(stdout) as {
      item?: { activity?: { external_id?: string }; page?: { id?: string; url?: string }; url?: string; id?: string }
    }
    return item?.activity?.external_id ?? item?.page?.url ?? item?.page?.id ?? item?.url ?? item?.id ?? null
  } catch {
    return null
  }
}

/** Sends one write. `earlier` is the file it made before, which it replaces. */
export const send = async (system: ServerSystem, env: NodeJS.ProcessEnv, write: Write): Promise<Written> => {
  if (write.to === "folder") return writeFile(write)
  const [tool, ...args] = argvOf(write) as [string, ...string[]]
  const program = findProgram(tool, env, system.platform)
  if (!program)
    return {
      status: "failed",
      why: `${tool} is not installed, or not on PATH`,
      fix: `install ${tool}, then run the command under Next`,
    }
  const ran = await system.run([program, ...args], withoutProfileOf(env, tool), {
    timeoutMs: TIMEOUT_MS,
    ...(write.text ? { input: write.text } : {}),
  })
  if (ran.code === 0) return { status: "done", ref: refIn(ran.stdout) }
  const error = errorLineOf(ran.stderr)
  if (error?.message.includes("unknown option '--text-file'"))
    return {
      status: "failed",
      why: `the installed ${tool} is too old to read the text from stdin, and WireCat does not put it on the command line, where other programs see it`,
      fix: `${tool} upgrade`,
    }
  const look = `look in ${tool} ${write.profile} whether it is there`
  if (ran.code === TIMED_OUT)
    return { status: "outcome_unknown", why: `${tool} did not answer in 2 minutes`, fix: look }
  // No error from the CLI itself: it was stopped from outside, perhaps after the write arrived.
  if (!error)
    return { status: "outcome_unknown", why: `${tool} ended with code ${ran.code} and said why not`, fix: look }
  const why = error.message || `${tool} ended with code ${ran.code}`
  if (error.code === "outcome_unknown") return { status: "outcome_unknown", why, fix: look }
  const asks = /^(\S+) asks before it acts/.exec(error.message)?.[1]
  return {
    status: "failed",
    why: asks ? `${tool} ${write.profile} asks before ${asks}, and nobody can answer in the background` : why,
    fix: asks
      ? `${tool} ${write.profile} config set permissions.${asks} allow, or set ask_first in the rule`
      : `${tool} ${write.profile} session status --check`,
  }
}

/**
 * Sends the write a ledger row holds. The row says `outcome_unknown` while the CLI works, so a run killed then never
 * sends it twice by itself.
 */
export const sendRow = async (
  store: MessageStore,
  system: ServerSystem,
  env: NodeJS.ProcessEnv,
  row: RecordingOutcome,
  write: Write,
): Promise<{ row: RecordingOutcome; written: Written }> => {
  const outcomes = store.recordingOutcomes
  outcomes.change(row.id, { status: "outcome_unknown", output: write, error: null })
  const written = await send(system, env, write)
  if (written.status === "done")
    return { row: outcomes.change(row.id, { status: "done", ref: written.ref, error: null }), written }
  const error = { message: `${write.what} did not take the outputs`, why: written.why, fix: written.fix }
  return { row: outcomes.change(row.id, { status: written.status, error }), written }
}

/** A write that did not end done, as the run reports it: what to check, and the command that sends it again. */
export const deliveryFailure = ({
  command,
  recording,
  what,
  written,
}: {
  command: string
  recording: StoredRecording
  what: string
  written: Extract<Written, { why: string }>
}) => {
  const retry = `${command} recordings retry ${recordingRef(recording)} ${what}`
  return {
    reason: "recordings.delivery-failed",
    message: `${what} did not take the outputs`,
    why: written.why,
    fix: written.fix,
    next:
      written.status === "failed"
        ? `then send it again: ${retry}; the other places got theirs`
        : `it is not sent again by itself, as it may be there: if it is not, ${retry}`,
  }
}

const writeFile = (write: Extract<Write, { to: "folder" }>): Written => {
  const part = join(write.folder, `.${process.pid}.wirecat-part`)
  try {
    mkdirSync(write.folder, { recursive: true })
    writeFileSync(part, write.text)
    if (write.replaces && existsSync(write.replaces)) {
      renameSync(part, write.replaces)
      return { status: "done", ref: write.replaces }
    }
    return { status: "done", ref: linkFree(part, write.folder, write.name) }
  } catch (error) {
    rmSync(part, { force: true })
    // Not the message: it holds the file's name, which may hold the meeting's title.
    const { code } = error as NodeJS.ErrnoException
    return {
      status: "failed",
      why:
        code === "EACCES" || code === "EPERM"
          ? `WireCat may not write to ${write.folder}`
          : `the file could not be written in ${write.folder} (${code ?? "unknown error"})`,
      fix: `make ${write.folder} a folder you can write to, or change the rule's path`,
    }
  }
}

/** Gives the written file a name no file has, so two calls with one client on one day get two files. */
const linkFree = (part: string, folder: string, name: string): string => {
  for (let copy = 1; ; copy += 1) {
    const path = join(folder, `${name}${copy === 1 ? "" : ` ${copy}`}.md`)
    try {
      linkSync(part, path)
      rmSync(part)
      return path
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    }
  }
}
