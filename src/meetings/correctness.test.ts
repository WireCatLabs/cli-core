import * as v from "valibot"
import { expect, it } from "vitest"
import { linkEvent } from "./events.js"
import { callMeetingTool } from "./mcp/index.js"
import type { SourceMeeting } from "./model.js"
import { type PullOptions, pull } from "./pull.js"
import { meetingsList, meetingsSearch } from "./reads.js"
import { MEETING_RESULT_ENTITIES } from "./result-items.js"
import { fakeMeetingSource, memoryMeetingStore, sampleEvent, sampleMeeting } from "./testing/index.js"

it("does not expose arbitrary store exception text through MCP", async () => {
  const store = memoryMeetingStore()
  store.meetings = async () => {
    throw new Error("Invented confidential meeting text")
  }
  const result = await callMeetingTool(store, "meetings_list", {}, { limit: 100 })
  expect(result.structuredContent).toEqual({
    error: {
      code: "internal_error",
      reason: "command.crashed",
      message: "the command failed; this is a bug",
      retry: { safe: false },
    },
  })
  expect(JSON.stringify(result)).not.toContain("confidential")
})

it("rejects invalid read filters and unsafe page arithmetic before calling a store", async () => {
  const store = memoryMeetingStore()
  store.meetings = async () => {
    throw new Error("Store must not be called")
  }
  store.search = store.meetings as never
  for (const filter of [
    { since: Number.NaN },
    { until: Infinity },
    { since: 2, until: 1 },
    { accountId: 0 },
    { offset: -1 },
  ]) {
    await expect(meetingsList(store, filter)).rejects.toMatchObject({ code: "validation_error" })
    await expect(meetingsSearch(store, "example", filter)).rejects.toMatchObject({ code: "validation_error" })
  }
  await expect(meetingsList(store, { limit: Number.MAX_SAFE_INTEGER })).rejects.toMatchObject({
    code: "validation_error",
  })
  await expect(meetingsList(store, { limit: 3, offset: Number.MAX_SAFE_INTEGER })).rejects.toMatchObject({
    code: "validation_error",
  })
})

it("returns the stored owner link when automatic linking loses a race", async () => {
  const store = memoryMeetingStore()
  const details = await store.saveMeeting(sampleMeeting())
  const owner = await store.createEvent({ ...sampleEvent(), origin: "owner" }, 1)
  const link = store.linkMeeting.bind(store)
  store.linkMeeting = async (id, eventId, now) => {
    await link(id, owner.id, now, "owner")
    await link(id, eventId, now)
  }
  expect((await linkEvent(store, details, 2))?.id).toBe(owner.id)
  const count = (await store.events()).length
  expect((await linkEvent(store, details, 3))?.id).toBe(owner.id)
  expect((await store.events()).length).toBe(count)
})

it("explicit lookback revisits recently discovered meetings for late transcripts", async () => {
  const store = memoryMeetingStore()
  let available = false
  const source = fakeMeetingSource({
    async meetings(since) {
      return Date.parse(since) <= 1000 ? await fakeMeetingSource().meetings(since) : []
    },
    async transcript() {
      return available ? [{ startMs: 0, endMs: 1, speaker: null, text: "Late example" }] : null
    },
  })
  await pull(source, store, { accountId: 1, since: "1970-01-01T00:00:00Z", now: 2000 })
  available = true
  expect((await pull(source, store, { accountId: 1, now: 3000 })).meetings).toBe(0)
  expect((await pull(source, store, { accountId: 1, now: 4000, lookbackMs: 3000 })).transcriptRows).toBe(1)
  const meeting = (await store.meetings())[0]
  expect((await store.meeting(meeting?.id ?? 0))?.transcripts[0]?.rows[0]?.text).toBe("Late example")
  for (const lookbackMs of [-1, 0.5, Infinity, 31 * 86400000 + 1])
    await expect(pull(source, store, { accountId: 1, now: 5000, lookbackMs })).rejects.toThrow(/lookback/)
})

it("a pull stopped by its budget keeps what it saved, oldest first, and the next goes on from the first not reached", async () => {
  const store = memoryMeetingStore()
  const occurrence = (id: string, second: number): SourceMeeting => ({
    series: null,
    occurrence: {
      id,
      seriesId: id,
      title: `Example ${id}`,
      startedAt: new Date(second * 1000).toISOString(),
      endedAt: new Date(second * 1000 + 500).toISOString(),
    },
  })
  const asked: string[] = []
  const source = fakeMeetingSource({
    async meetings(since) {
      asked.push(since)
      return [occurrence("c", 30), occurrence("a", 10), occurrence("b", 20)].filter(
        ({ occurrence: { startedAt } }) => startedAt >= since,
      )
    },
  })
  let left = 2
  const budget = { take: () => (left-- > 0 ? null : ("deadline" as const)) }
  const first = await pull(source, store, { accountId: 1, since: "1970-01-01T00:00:00.000Z", now: 40_000, budget })
  expect(first).toMatchObject({ meetings: 2, stopped: "deadline", remaining: 1 })
  expect((await store.meetings()).map(({ title }) => title).sort()).toEqual(["Example a", "Example b"])
  expect(await store.cursor(1)).toBe("1970-01-01T00:00:30.000Z")

  const second = await pull(source, store, { accountId: 1, now: 50_000 })
  expect(second).toMatchObject({ meetings: 1 })
  expect(second.stopped).toBeUndefined()
  expect(await store.cursor(1)).toBe("1970-01-01T00:00:50.000Z")

  await pull(source, store, { accountId: 1, now: 60_000, rescan: true })
  expect(asked.at(-1)).toBe(new Date(60_000 - 30 * 86400000).toISOString())
})

it("a pull that starts after the cursor leaves it, so the next plain one still reads the gap", async () => {
  const day = 86400000
  const cursor = new Date(100 * day).toISOString()
  const asked: string[] = []
  const source = fakeMeetingSource({
    async meetings(since) {
      asked.push(since)
      return []
    },
  })
  const starts: PullOptions[] = [
    { accountId: 1, since: new Date(120 * day).toISOString(), now: 140 * day },
    { accountId: 1, rescan: true, now: 140 * day },
  ]
  for (const options of starts) {
    const store = memoryMeetingStore()
    await store.setCursor(1, cursor, 100 * day)
    await pull(source, store, options)
    expect(await store.cursor(1)).toBe(cursor)
    await pull(source, store, { accountId: 1, now: 141 * day })
    expect(asked.at(-1)).toBe(cursor)
    expect(await store.cursor(1)).toBe(new Date(141 * day).toISOString())
  }
  const covered = memoryMeetingStore()
  await covered.setCursor(1, cursor, 100 * day)
  await pull(source, covered, { ...(starts[0] as PullOptions), lookbackMs: 20 * day })
  expect(await covered.cursor(1)).toBe(new Date(140 * day).toISOString())
})

it("a first pull with a failure leaves a cursor the next one retries it from", async () => {
  const store = memoryMeetingStore()
  let broken = true
  const base = fakeMeetingSource()
  const source = fakeMeetingSource({
    async meetings(since) {
      return (await base.meetings(since)).filter(({ occurrence }) => occurrence.startedAt >= since)
    },
    async summary(id) {
      if (broken) throw new Error("Unavailable example summary")
      return base.summary(id)
    },
  })
  const now = 90 * 86400000
  const first = await pull(source, store, { accountId: 1, since: "1970-01-01T00:00:00.000Z", now })
  expect(first.warnings).toHaveLength(1)
  broken = false
  expect(await pull(source, store, { accountId: 1, now })).toMatchObject({ meetings: 1, warnings: [] })
  expect(await store.cursor(1)).toBe(new Date(now).toISOString())
})

it("a first pull keeps its retry cursor inside the range it was asked for", async () => {
  const store = memoryMeetingStore()
  const base = fakeMeetingSource()
  const [meeting] = await base.meetings("1970-01-01T00:00:00.000Z")
  const since = new Date(Date.parse(meeting?.occurrence.startedAt ?? "") + 3600000).toISOString()
  const source = fakeMeetingSource({
    summary: async () => {
      throw new Error("Unavailable example summary")
    },
  })
  await pull(source, store, { accountId: 1, since, lookbackMs: 86400000, now: Date.parse(since) + 86400000 })
  expect(await store.cursor(1)).toBe(since)
})

it("pulls that each stop at their budget get through more meetings than one budget holds, inside the overlap too", async () => {
  const store = memoryMeetingStore()
  const day = 86400000
  const times = Array.from({ length: 6 }, (_, index) => new Date(100 * day + index * 3600000).toISOString())
  const source = fakeMeetingSource({
    overlapMs: 2 * day,
    async meetings(since) {
      return times
        .filter((startedAt) => startedAt >= since)
        .map((startedAt) => ({
          series: null,
          occurrence: { id: startedAt, seriesId: startedAt, title: "Example", startedAt, endedAt: null },
        }))
    },
  })
  await store.setCursor(1, new Date(100 * day).toISOString(), 0)
  for (let runs = 0; runs < 3; runs++) {
    let left = 2
    await pull(source, store, {
      accountId: 1,
      now: 110 * day,
      budget: { take: () => (left-- > 0 ? null : "deadline") },
    })
  }
  expect((await store.meetings()).map(({ externalId }) => externalId).sort()).toEqual(times)
})

it("a source's overlap widens every pull's look-back, and a bad one is refused", async () => {
  const store = memoryMeetingStore()
  await store.setCursor(1, "1970-01-01T00:00:10.000Z", 10_000)
  const asked: string[] = []
  const meetings = async (since: string) => {
    asked.push(since)
    return []
  }
  await pull(fakeMeetingSource({ meetings, overlapMs: 4000 }), store, { accountId: 1, now: 20_000 })
  expect(asked).toEqual(["1970-01-01T00:00:06.000Z"])
  await expect(pull(fakeMeetingSource({ overlapMs: -1 }), store, { accountId: 1, now: 20_000 })).rejects.toThrow(
    /overlapMs/,
  )
})

it("returns no event for a meeting removed before linking", async () => {
  const store = memoryMeetingStore()
  const details = await store.saveMeeting(sampleMeeting())
  store.meeting = async () => null
  expect(await linkEvent(store, details)).toBeNull()
  expect(await store.events()).toEqual([])
})

it("late lookback does not advance the cursor when one revisited part fails", async () => {
  const store = memoryMeetingStore()
  await store.setCursor(1, "1970-01-01T00:00:02Z", 2000)
  const source = fakeMeetingSource({
    async summary() {
      throw new Error("Unavailable example summary")
    },
  })
  expect((await pull(source, store, { accountId: 1, now: 3000, lookbackMs: 1000 })).warnings).toHaveLength(1)
  expect(await store.cursor(1)).toBe("1970-01-01T00:00:02Z")
})

it("keeps the stored participant count when the participants read fails", async () => {
  const store = memoryMeetingStore()
  let broken = false
  const source = fakeMeetingSource({
    async participants() {
      if (broken) throw new Error("Unavailable example participants")
      const person = { email: null, externalId: null, role: null, joinedAt: null, leftAt: null, durationMs: null }
      return [
        { ...person, identityExternalId: "alice", displayName: "Alice Example", sessions: null, metadata: null },
        { ...person, identityExternalId: "bob", displayName: "Bob Sample", sessions: null, metadata: null },
      ]
    },
  })
  await pull(source, store, { accountId: 1, since: "1970-01-01T00:00:00Z", now: 2000 })
  expect((await store.meetings())[0]?.participantsCount).toBe(2)
  broken = true
  const report = await pull(source, store, { accountId: 1, since: "1970-01-01T00:00:00Z", now: 3000 })
  expect(report.warnings).toHaveLength(1)
  expect((await store.meetings())[0]?.participantsCount).toBe(2)
})

it("counts the meetings that failed apart from the notes, and saves the rest of a page with an unreadable record", async () => {
  const store = memoryMeetingStore()
  const [good] = await fakeMeetingSource().meetings("")
  const other = (id: string): SourceMeeting => ({
    ...(good as SourceMeeting),
    occurrence: { ...(good as SourceMeeting).occurrence, id },
  })
  const source = fakeMeetingSource({
    async meetings() {
      return [good as SourceMeeting, { ...other("odd"), unreadable: "unknown shape: direction" }, other("part")]
    },
    async summary(id) {
      if (id === "part") throw new Error("Unavailable example summary")
      return null
    },
    async files(id) {
      if (id === "part") throw new Error("Unavailable example files")
      return null
    },
  })
  const report = await pull(source, store, { accountId: 1, since: "1970-01-01T00:00:00Z", now: 5000 })
  expect(report).toMatchObject({ meetings: 2, failed: 2 })
  expect(report.warnings).toContainEqual({ externalId: "odd", message: "unknown shape: direction" })
  expect((await store.meetings()).map(({ externalId }) => externalId).sort()).toEqual(["example-occurrence", "part"])
  expect(await store.cursor(1)).toBe("1970-01-01T00:00:01.000Z")
  const answered = {
    meetings: 2,
    participants: 0,
    transcript_rows: 0,
    summaries: 0,
    warnings: [],
    failed: report.failed,
  }
  expect(v.parse(MEETING_RESULT_ENTITIES.meeting_ingestion, answered)).toEqual(answered)
  expect((await pull(fakeMeetingSource(), store, { accountId: 1, now: 6000 })).failed).toBeUndefined()
})
