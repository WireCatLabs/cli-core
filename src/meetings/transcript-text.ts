import type { TranscriptLine } from "./model.js"

export class TranscriptTextError extends Error {
  override name = "TranscriptTextError"
}

/** What the header of a text transcript says, as written; the caller reads the date in its zone. */
export interface TranscriptTextHeader {
  title: string | null
  date: string | null
  meetingId: string | null
  speakers: string[]
}

type Field = keyof TranscriptTextHeader | "count"

/** Labels as zoom-searcher wrote them in Russian, and their English counterparts; matched in any letter case. */
const LABELS = new Map<string, Field>([
  ["встреча", "title"],
  ["тема", "title"],
  ["meeting", "title"],
  ["topic", "title"],
  ["title", "title"],
  ["subject", "title"],
  ["дата", "date"],
  ["date", "date"],
  ["zoom id", "meetingId"],
  ["meeting id", "meetingId"],
  ["говорят", "speakers"],
  ["участники", "speakers"],
  ["speakers", "speakers"],
  ["participants", "speakers"],
  ["реплик", "count"],
  ["lines", "count"],
  ["utterances", "count"],
])
const FIELD = /^([^[\]:\n]{1,40}):[ \t]*(.*)$/
const MEETING_ID = /^\d(?:[\s-]?\d){8,11}$/
const COUNT = /^\d{1,6}$/
const LINE = /^\[(\d{2,}):([0-5]\d):([0-5]\d)\]\s*(?:([^:\n]{1,60}):\s*)?([\s\S]*)$/
// Early files had no blank line after the rule, so the first line of speech is glued to it.
const RULE = /^[—–-]{10,}[^\n]*(?:\n|$)/
const EMPTY = new Set(["", "—", "-"])

const namesOf = (value: string) =>
  value
    .split(",")
    .map((name) => name.trim())
    .filter((name) => !EMPTY.has(name))

/**
 * A field whose label is not known, by its value: a Zoom meeting id is 9 to 12 digits, a date reads as one, a list
 * naming someone who speaks is the speakers, a bare number is a count, and the first other one is the title.
 */
const guessed = (value: string, speakers: ReadonlySet<string>, header: TranscriptTextHeader): Field | undefined => {
  if (header.meetingId === null && MEETING_ID.test(value)) return "meetingId"
  if (COUNT.test(value)) return "count"
  if (header.date === null && /\d{4}/.test(value) && !Number.isNaN(Date.parse(value))) return "date"
  if (header.speakers.length === 0 && namesOf(value).some((name) => speakers.has(name))) return "speakers"
  if (header.title === null) return "title"
  return undefined
}

/**
 * A transcript in the text form zoom-searcher wrote: a header of `Label: value` lines, a rule, then
 * `[hh:mm:ss] Speaker: text` blocks apart by a blank line. A block may run over several lines. The header is read in
 * any language: known labels (`Meeting:`/`Встреча:`, `Date:`/`Дата:`, `Zoom ID:`, `Speakers:`/`Говорят:`) first, then
 * the rest by what the value looks like. A line ends where the next begins: the file keeps start times only.
 */
export const parseTranscriptText = (input: string): { header: TranscriptTextHeader; lines: TranscriptLine[] } => {
  const text = input.replace(/^﻿/, "").replace(/\r\n?/g, "\n")
  const found: { startMs: number; speaker: string | null; text: string }[] = []
  for (const block of text.split(/\n\s*\n/)) {
    const match = LINE.exec(block.trim().replace(RULE, ""))
    if (!match) continue
    const [, hours = "0", minutes = "0", seconds = "0", speaker, said = ""] = match
    found.push({
      startMs: ((Number(hours) * 60 + Number(minutes)) * 60 + Number(seconds)) * 1000,
      speaker: speaker?.trim() || null,
      text: said.trim(),
    })
  }
  const fields: { label: string; value: string }[] = []
  for (const line of text.split("\n")) {
    if (!line.trim() || RULE.test(line)) break
    const field = FIELD.exec(line)
    if (field) fields.push({ label: (field[1] as string).trim().toLowerCase(), value: (field[2] as string).trim() })
  }
  if (!fields.length)
    throw new TranscriptTextError(
      'a text transcript starts with a header of "Label: value" lines, such as "Meeting: …"',
    )
  const header: TranscriptTextHeader = { title: null, date: null, meetingId: null, speakers: [] }
  const set = (key: Field, value: string) => {
    if (key === "count") return
    if (key === "speakers") header.speakers = namesOf(value)
    else header[key] = EMPTY.has(value) ? null : value
  }
  const unknown = fields.filter(({ label, value }) => {
    const key = LABELS.get(label)
    if (key) set(key, value)
    return !key
  })
  const speakers = new Set(found.flatMap(({ speaker }) => (speaker ? [speaker] : [])))
  for (const { value } of unknown) {
    if (EMPTY.has(value)) continue
    const key = guessed(value, speakers, header)
    if (key) set(key, value)
  }
  const lines = found.map((line, at) => ({
    ...line,
    endMs: Math.max(line.startMs, found[at + 1]?.startMs ?? line.startMs),
  }))
  return { header, lines }
}
