import { timezoneOf } from "@wirecat/cli-base/query"
import { wallClock } from "../cli/local-times.js"
import { MEETING_NOTES_PROVIDERS } from "../mail/meeting-notes.js"
import type { MeetingDetails } from "../meetings/index.js"
import type { RecordingClient, StoredRecording } from "../store/sqlite/recording-outcomes.js"
import type { MessageStore } from "../store/store.js"
import type { RuleBody } from "./rule.js"
import { cutTranscript } from "./steps.js"

/** Meet's meetings are stored under their own provider, and Telemost's under the mailbox's address. */
const MEETING_PROVIDERS: Record<string, readonly string[]> = {
  gcal: ["google-meet"],
  mail: MEETING_NOTES_PROVIDERS,
}

export interface Source {
  tool: string
  profile: string
  /** Whether WireCat still knows the profile. */
  known: boolean
  accountIds: number[]
}

/** Where each of the rule's sources keeps its recordings; an unknown profile has no accounts. */
export const sourcesOf = async (store: MessageStore, body: RuleBody): Promise<Source[]> => {
  const profiles = await store.accounts.profiles()
  return body.sources.map(({ tool, profile }) => {
    const key = profiles[tool]?.[profile]
    return {
      tool,
      profile,
      known: key !== undefined,
      accountIds: key ? store.recordingOutcomes.accountIds(MEETING_PROVIDERS[tool] ?? [key.provider], key.account) : [],
    }
  })
}

/** One recording with everything a rule's filter and prompts read. */
export interface Subject {
  recording: StoredRecording
  source: Source
  details: MeetingDetails
  client: RecordingClient | undefined
  deal: { ref: string; title: string; stage: string; amount: string | null } | undefined
}

export const subjectOf = async (store: MessageStore, recording: StoredRecording, source: Source): Promise<Subject> => {
  const details = await store.meetings.meeting(recording.meetingId)
  if (!details) throw new Error(`meeting ${recording.meetingId} is gone`)
  const client = store.recordingOutcomes.client(recording.meetingId)
  const open =
    client?.personId == null
      ? []
      : (await store.deals.list({ person: `person:${client.personId}`, status: "open", limit: 2 })).items
  const [deal] = open
  return {
    recording,
    source,
    details,
    client,
    deal:
      deal && open.length === 1
        ? { ref: deal.ref, title: deal.title, stage: deal.stage, amount: deal.amount }
        : undefined,
  }
}

const isCall = (recording: StoredRecording) => recording.direction !== null || recording.clientPhone !== null

const has = (text: string | null | undefined, part: string) =>
  text?.toLocaleLowerCase().includes(part.toLocaleLowerCase()) === true

/** Why the rule's `match` leaves a recording out, by what needs no more reading; undefined when it may fit. */
export const leftOutBy = (match: NonNullable<RuleBody["match"]>, recording: StoredRecording): string | undefined => {
  const kind = isCall(recording) ? "call" : "meeting"
  if (match.kind && match.kind !== "any" && match.kind !== kind) return "kind"
  if (match.direction && match.direction !== "any" && match.direction !== recording.direction) return "direction"
  if (match.min_seconds !== undefined && (recording.durationMs ?? 0) < match.min_seconds * 1000) return "min_seconds"
  if (match.outcome && match.outcome !== recording.outcome) return "outcome"
  if (match.title_contains && !has(recording.title, match.title_contains)) return "title_contains"
  return undefined
}

/** Why the rule's `match` leaves a recording out, by who was on it. */
export const leftOutByPeople = (
  match: NonNullable<RuleBody["match"]>,
  { recording, details, client, deal }: Subject,
): string | undefined => {
  const wanted = match.client
  const phone = client?.phone ?? recording.clientPhone
  if (wanted?.has_phone !== undefined && wanted.has_phone !== Boolean(phone)) return "client.has_phone"
  if (
    wanted?.tags?.length &&
    !wanted.tags.some((tag) => client?.tags.some((one) => one.toLowerCase() === tag.trim().toLowerCase()))
  )
    return "client.tags"
  if (wanted?.deal_stage && wanted.deal_stage.toLowerCase() !== deal?.stage.toLowerCase()) return "client.deal_stage"
  if (
    match.participants?.length &&
    !match.participants.some((name) =>
      details.participants.some(
        (one) => has(one.displayName, name) || has(one.email, name) || has(one.person?.name, name),
      ),
    )
  )
    return "participants"
  return undefined
}

/** The newest transcript as turns with speakers; empty when there is none. */
export const transcriptOf = ({ details }: Subject): { text: string; language: string | null } => {
  const live = details.transcripts.filter(
    ({ transcript, rows }) => transcript.deletedAt === null && transcript.supersededAt === null && rows.length > 0,
  )
  const newest = live.at(-1)
  const speakers = new Map(details.participants.map((one) => [one.id, one.displayName ?? one.role]))
  return {
    text: (newest?.rows ?? [])
      .map((row) => {
        const speaker = row.speakerName ?? speakers.get(row.speakerParticipantId ?? -1)
        return speaker ? `${speaker}: ${row.text}` : row.text
      })
      .join("\n"),
    language: newest?.transcript.language ?? null,
  }
}

/** The provider's own summary (Zoom's, Telemost's), never a rule's. */
export const providerSummaryOf = ({ details }: Subject) =>
  details.summaries.find((one) => !one.source.startsWith("rule:") && (one.overview || one.content))

/** What a prompt's variables hold; the names are `PROMPT_VARIABLES`. */
export const promptView = (
  store: MessageStore,
  ruleId: number,
  subject: Subject,
  steps: Record<string, unknown>,
  maxChars?: number,
): Record<string, unknown> => {
  const { recording, source, details, client, deal } = subject
  const transcript = transcriptOf(subject)
  const at = recording.startedAt ?? recording.createdAt
  const clock = wallClock(timezoneOf())
  return {
    transcript: cutTranscript(transcript.text, maxChars),
    recording: {
      source: source.tool,
      kind: isCall(recording) ? "call" : "meeting",
      title: recording.title ?? recording.clientPhone ?? "",
      started_at: clock.time(new Date(at).toISOString()),
      minutes: Math.round((recording.durationMs ?? 0) / 60_000),
      direction: recording.direction,
      language: transcript.language,
    },
    participants: details.participants.map((one) => ({
      name: one.person?.name ?? one.displayName ?? one.email ?? one.role ?? "",
      role: one.role,
      email: one.email,
      phone: one.role === "client" ? (client?.phone ?? null) : null,
    })),
    // Null, never undefined: a prompt's render refuses an undefined variable.
    client: client
      ? {
          name: client.name ?? client.phone,
          organization: client.organization,
          tags: client.tags,
          crm: client.personId === null ? null : `person:${client.personId}`,
        }
      : null,
    deal: deal ? { title: deal.title, stage: deal.stage, amount: deal.amount } : null,
    previous: client
      ? store.recordingOutcomes
          .previous(ruleId, client, recording.meetingId, 3)
          .map((one) => ({ at: clock.date(new Date(one.at).toISOString()), text: one.text }))
      : [],
    steps,
  }
}
