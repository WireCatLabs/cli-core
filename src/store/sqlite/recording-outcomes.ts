import type { StoreContext } from "./open.js"
import { write } from "./transaction.js"

type Row = Record<string, unknown>

/** `recording` marks a recording a rule took; `step` is one step, `delivery` one place it went. */
export type OutcomeKind = "recording" | "step" | "delivery"

/** `pending` is a recording a later run goes on with, or a step that waits for the owner's agent. */
export type OutcomeStatus = "pending" | "done" | "proposed" | "rejected" | "skipped" | "failed" | "outcome_unknown"

/** @experimental */
export interface RecordingOutcome {
  id: number
  ruleId: number
  /** `<provider>:<account>/<the provider's id>`: it survives a re-sync, which the meeting's store id does not. */
  recordingKey: string
  meetingId: number | null
  kind: OutcomeKind
  what: string
  attempt: number
  status: OutcomeStatus
  ref: string | null
  error: Record<string, unknown> | null
  output: unknown
  promptVersion: string | null
  model: string | null
  tokens: number | null
  cost: number | null
  createdAt: number
  updatedAt: number
}

export type NewOutcome = Pick<RecordingOutcome, "ruleId" | "recordingKey" | "kind" | "what" | "status"> &
  Partial<
    Pick<RecordingOutcome, "meetingId" | "ref" | "error" | "output" | "promptVersion" | "model" | "tokens" | "cost">
  >

/** A stored call or meeting as a rule sees it. @experimental */
export interface StoredRecording {
  key: string
  meetingId: number
  accountId: number
  provider: string
  account: string
  externalId: string
  title: string | null
  startedAt: number | null
  durationMs: number | null
  direction: string | null
  clientPhone: string | null
  outcome: string | null
  createdAt: number
  hasTranscript: boolean
}

/** Whom a recording was with: the participant a phone source marks `client`. @experimental */
export interface RecordingClient {
  identityId: number
  personId: number | null
  name: string | null
  phone: string | null
  email: string | null
  organization: string | null
  tags: string[]
}

export interface StoredOutput {
  overview: string | null
  content: string | null
  nextSteps: string[]
  sections: { label: string; text: string }[]
  metadata: Record<string, unknown>
}

/** @experimental */
export interface RecordingOutcomesStore {
  add(outcome: NewOutcome): RecordingOutcome
  change(id: number, change: Partial<Omit<NewOutcome, "ruleId" | "recordingKey" | "kind" | "what">>): RecordingOutcome
  /** The newest attempt of everything one rule did to one recording. */
  latest(ruleId: number, recordingKey: string): RecordingOutcome[]
  /** Everything every rule did to one recording, oldest first: its run log. */
  history(recordingKey: string): RecordingOutcome[]
  outcome(id: number): RecordingOutcome | undefined
  /** Drops the text of proposals the owner rejected before a time; the row stays, so it is not proposed again. */
  forgetRejected(before: number): number
  /** Tokens the rule's steps used since a time. */
  tokensSince(ruleId: number, since: number): number
  /** The accounts a source's recordings are stored under. */
  accountIds(providers: readonly string[], account: string): number[]
  /** Oldest first; without those the rule is finished with, unless `finished`. One that waits is always new. */
  recordings(query: {
    ruleId: number
    accountIds: readonly number[]
    since: number
    finished?: boolean
  }): StoredRecording[]
  /** Every recording a rule took, the last one worked on first. */
  taken(): { ruleId: number; recordingKey: string; meetingId: number | null }[]
  /** Steps that wait for the owner's agent, oldest first: of enabled rules, on recordings still stored. */
  pendingSteps(): RecordingOutcome[]
  recording(by: { meetingId: number } | { key: string }): StoredRecording | undefined
  client(meetingId: number): RecordingClient | undefined
  /** The rule's last outputs for the same client, newest first. */
  previous(
    ruleId: number,
    client: RecordingClient,
    beforeMeeting: number,
    limit: number,
  ): { at: number; text: string }[]
  saveOutput(meetingId: number, source: string, output: StoredOutput): void
}

const json = (value: unknown) => (value === undefined || value === null ? null : JSON.stringify(value))
const parsed = (value: unknown) =>
  value === null || value === undefined ? null : (JSON.parse(String(value)) as unknown)
const num = (value: unknown) => (value === null || value === undefined ? null : Number(value))
const str = (value: unknown) => (value === null || value === undefined ? null : String(value))

const outcomeOf = (row: Row): RecordingOutcome => ({
  id: Number(row.id),
  ruleId: Number(row.rule_id),
  recordingKey: String(row.recording_key),
  meetingId: num(row.meeting_id),
  kind: String(row.kind) as OutcomeKind,
  what: String(row.what),
  attempt: Number(row.attempt),
  status: String(row.status) as OutcomeStatus,
  ref: str(row.ref),
  error: parsed(row.error) as Record<string, unknown> | null,
  output: parsed(row.output),
  promptVersion: str(row.prompt_version),
  model: str(row.model),
  tokens: num(row.tokens),
  cost: num(row.cost),
  createdAt: Number(row.created_at),
  updatedAt: Number(row.updated_at),
})

const recordingOf = (row: Row): StoredRecording => ({
  key: String(row.key),
  meetingId: Number(row.id),
  accountId: Number(row.account_id),
  provider: String(row.provider),
  account: String(row.account),
  externalId: String(row.external_id),
  title: str(row.title),
  startedAt: num(row.started_at),
  durationMs: num(row.duration_ms),
  direction: str(row.direction),
  clientPhone: str(row.client_phone),
  outcome: str(row.outcome),
  createdAt: Number(row.created_at),
  hasTranscript: Number(row.transcribed) === 1,
})

const KEY = "a.provider || ':' || a.external_id || '/' || m.external_id"
const LIVE_TRANSCRIPT = "t.meeting_id = m.id AND t.deleted_at IS NULL AND t.superseded_at IS NULL"
const RECORDING = `SELECT ${KEY} AS key, m.id, m.account_id, a.provider, a.external_id AS account, m.external_id,
  m.title, m.started_at, m.duration_ms, m.direction, m.client_phone, m.created_at,
  json_extract(m.metadata, '$.outcome') AS outcome,
  EXISTS (SELECT 1 FROM meeting_transcripts t JOIN meeting_transcript_rows r ON r.meeting_transcript_id = t.id
    WHERE ${LIVE_TRANSCRIPT}) AS transcribed
  FROM meetings m JOIN accounts a ON a.id = m.account_id WHERE m.deleted_at IS NULL`

const COLUMNS = {
  meetingId: "meeting_id",
  status: "status",
  ref: "ref",
  error: "error",
  output: "output",
  promptVersion: "prompt_version",
  model: "model",
  tokens: "tokens",
  cost: "cost",
} as const
type Column = keyof typeof COLUMNS

const columnValue = (column: Column, value: unknown) =>
  column === "error" || column === "output" ? json(value) : ((value ?? null) as string | number | null)

export const recordingOutcomesOver = ({ database, now }: StoreContext): RecordingOutcomesStore => ({
  add: (outcome) =>
    write(database, () => {
      const key = [outcome.ruleId, outcome.recordingKey, outcome.kind, outcome.what]
      const columns = Object.keys(COLUMNS) as Column[]
      return outcomeOf(
        database
          .prepare(
            `INSERT INTO recording_outcomes (rule_id, recording_key, kind, what, attempt, created_at, updated_at,
               ${columns.map((one) => COLUMNS[one]).join(", ")})
             VALUES (?, ?, ?, ?, (SELECT coalesce(max(attempt), 0) + 1 FROM recording_outcomes
               WHERE rule_id = ? AND recording_key = ? AND kind = ? AND what = ?), ?, ?,
               ${columns.map(() => "?").join(", ")}) RETURNING *`,
          )
          .get(...key, ...key, now(), now(), ...columns.map((one) => columnValue(one, outcome[one]))) as Row,
      )
    }),
  change: (id, change) => {
    const columns = (Object.keys(COLUMNS) as Column[]).filter((one) => one in change)
    return outcomeOf(
      database
        .prepare(
          `UPDATE recording_outcomes SET ${columns.map((one) => `${COLUMNS[one]} = ?, `).join("")}updated_at = ?
           WHERE id = ? RETURNING *`,
        )
        .get(...columns.map((one) => columnValue(one, change[one])), now(), id) as Row,
    )
  },
  latest: (ruleId, recordingKey) =>
    database
      .prepare(
        `SELECT o.* FROM recording_outcomes o WHERE o.rule_id = ? AND o.recording_key = ?
           AND o.attempt = (SELECT max(attempt) FROM recording_outcomes i WHERE i.rule_id = o.rule_id
             AND i.recording_key = o.recording_key AND i.kind = o.kind AND i.what = o.what) ORDER BY o.id`,
      )
      .all(ruleId, recordingKey)
      .map(outcomeOf),
  history: (recordingKey) =>
    database
      .prepare("SELECT * FROM recording_outcomes WHERE recording_key = ? ORDER BY id")
      .all(recordingKey)
      .map(outcomeOf),
  outcome: (id) => {
    const row = database.prepare("SELECT * FROM recording_outcomes WHERE id = ?").get(id) as Row | undefined
    return row ? outcomeOf(row) : undefined
  },
  forgetRejected: (before) =>
    write(
      database,
      () =>
        database
          .prepare(
            `UPDATE recording_outcomes SET output = NULL, updated_at = ?
             WHERE status = 'rejected' AND output IS NOT NULL AND updated_at < ?`,
          )
          .run(now(), before).changes,
    ),
  tokensSince: (ruleId, since) =>
    Number(
      database
        .prepare(
          "SELECT coalesce(sum(tokens), 0) AS n FROM recording_outcomes WHERE rule_id = ? AND kind = 'step' AND created_at >= ?",
        )
        .get(ruleId, since)?.n,
    ),
  accountIds: (providers, account) =>
    database
      .prepare(
        "SELECT id FROM accounts WHERE provider IN (SELECT value FROM json_each(?)) AND lower(external_id) = lower(?)",
      )
      .all(JSON.stringify(providers), account)
      .map((row) => Number(row.id)),
  recordings: ({ ruleId, accountIds, since, finished = false }) =>
    database
      .prepare(
        `${RECORDING} AND m.account_id IN (SELECT value FROM json_each(?))
           AND (coalesce(m.started_at, m.created_at) >= ? OR EXISTS (SELECT 1 FROM recording_outcomes o
             WHERE o.rule_id = ? AND o.recording_key = ${KEY} AND o.kind = 'recording' AND o.status = 'pending'))
           AND (? OR NOT EXISTS (SELECT 1 FROM recording_outcomes o
             WHERE o.rule_id = ? AND o.recording_key = ${KEY} AND o.kind = 'recording' AND o.status <> 'pending'))
         ORDER BY coalesce(m.started_at, m.created_at), m.id`,
      )
      .all(JSON.stringify(accountIds), since, ruleId, finished ? 1 : 0, ruleId)
      .map(recordingOf),
  taken: () =>
    database
      .prepare(
        `SELECT rule_id, recording_key, max(meeting_id) AS meeting_id FROM recording_outcomes
         GROUP BY rule_id, recording_key ORDER BY max(updated_at) DESC, max(id) DESC`,
      )
      .all()
      .map((row) => ({
        ruleId: Number(row.rule_id),
        recordingKey: String(row.recording_key),
        meetingId: num(row.meeting_id),
      })),
  pendingSteps: () =>
    database
      .prepare(
        `SELECT o.* FROM recording_outcomes o JOIN recording_rules r ON r.id = o.rule_id AND r.enabled = 1
         WHERE o.kind = 'step' AND o.status = 'pending'
           AND o.attempt = (SELECT max(attempt) FROM recording_outcomes i WHERE i.rule_id = o.rule_id
             AND i.recording_key = o.recording_key AND i.kind = o.kind AND i.what = o.what)
           AND (EXISTS (SELECT 1 FROM meetings m WHERE m.id = o.meeting_id AND m.deleted_at IS NULL)
             OR (o.meeting_id IS NULL AND EXISTS (SELECT 1 FROM meetings m JOIN accounts a ON a.id = m.account_id
               WHERE m.deleted_at IS NULL AND ${KEY} = o.recording_key)))
         ORDER BY o.id`,
      )
      .all()
      .map(outcomeOf),
  recording: (by) => {
    const row =
      "key" in by
        ? database.prepare(`${RECORDING} AND ${KEY} = ?`).get(by.key)
        : database.prepare(`${RECORDING} AND m.id = ?`).get(by.meetingId)
    return row ? recordingOf(row) : undefined
  },
  client: (meetingId) => {
    const row = database
      .prepare(
        `SELECT p.identity_id, coalesce(h.name, p.display_name, i.name) AS name, coalesce(i.phone, m.client_phone) AS phone,
           coalesce(p.email, i.email) AS email, l.person_id,
           (SELECT o.name FROM links k JOIN organizations o ON o.id = k.to_id
             WHERE k.from_type = 'person' AND k.from_id = l.person_id AND k.to_type = 'organization'
               AND k.kind = 'member-of' AND k.confirmed = 1 AND k.deleted_at IS NULL ORDER BY k.id LIMIT 1) AS organization
         FROM meeting_participants p JOIN meetings m ON m.id = p.meeting_id JOIN identities i ON i.id = p.identity_id
         LEFT JOIN identity_links l ON l.identity_id = p.identity_id LEFT JOIN persons h ON h.id = l.person_id
         WHERE p.meeting_id = ? AND p.role = 'client' ORDER BY p.id LIMIT 1`,
      )
      .get(meetingId)
    if (!row) return undefined
    const tags = database
      .prepare(
        `SELECT t.name FROM taggings g JOIN canonical_tags t ON t.id = g.tag_id
         WHERE g.taggable_type = 'person' AND g.taggable_id = ? ORDER BY t.name`,
      )
      .all(num(row.person_id))
    return {
      identityId: Number(row.identity_id),
      personId: num(row.person_id),
      name: str(row.name),
      phone: str(row.phone),
      email: str(row.email),
      organization: str(row.organization),
      tags: tags.map((one) => String(one.name)),
    }
  },
  previous: (ruleId, client, beforeMeeting, limit) =>
    database
      .prepare(
        `SELECT coalesce(m.started_at, m.created_at) AS at, coalesce(s.overview, s.content) AS text
         FROM meeting_summaries s JOIN meetings m ON m.id = s.meeting_id
         JOIN meeting_participants p ON p.meeting_id = m.id AND p.role = 'client'
         LEFT JOIN identity_links l ON l.identity_id = p.identity_id
         WHERE substr(s.source, 1, ?) = ? AND m.id <> ? AND (p.identity_id = ? OR l.person_id = ?)
           AND coalesce(s.overview, s.content) IS NOT NULL AND m.deleted_at IS NULL
           AND coalesce(m.started_at, m.created_at) <=
             (SELECT coalesce(started_at, created_at) FROM meetings WHERE id = ?)
         ORDER BY at DESC, s.id DESC LIMIT ?`,
      )
      .all(
        `rule:${ruleId}/`.length,
        `rule:${ruleId}/`,
        beforeMeeting,
        client.identityId,
        client.personId,
        beforeMeeting,
        limit,
      )
      .map((row) => ({ at: Number(row.at), text: String(row.text) })),
  saveOutput: (meetingId, source, output) => {
    const at = now()
    database
      .prepare(
        `INSERT INTO meeting_summaries (meeting_id, source, overview, content, next_steps, sections, metadata,
           created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (meeting_id, source) DO UPDATE SET overview = excluded.overview, content = excluded.content,
           next_steps = excluded.next_steps, sections = excluded.sections, metadata = excluded.metadata,
           updated_at = excluded.updated_at`,
      )
      .run(
        meetingId,
        source,
        output.overview,
        output.content,
        json(output.nextSteps),
        json(output.sections),
        json(output.metadata),
        at,
        at,
      )
  },
})
