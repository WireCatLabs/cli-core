import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, expect, it, vi } from "vitest"
import { deadlineMargin } from "../background/budget.js"
import { sampleMeeting } from "../meetings/testing/index.js"
import { type MessageStore, openStore } from "../store/store.js"
import { MEETING_BATCH, meetingMeaning } from "./meeting-meaning.js"
import type { MeetingEmbedder } from "./meeting-model.js"

const handles: { close(): unknown }[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const handle of handles.splice(0)) await handle.close()
})

const MEETINGS = MEETING_BATCH * 2 + 6
const STEP_MS = 10_000

// Each embed call moves the clock on, as a local model that blocks the event loop for seconds does.
let clock = Date.UTC(2026, 11, 5)
const slow = (onEmbed: (call: number) => void = () => {}): MeetingEmbedder => {
  let calls = 0
  return {
    key: "local:slow:2",
    model: "slow",
    dims: 2,
    kind: "local",
    embed: async (texts) => {
      calls += 1
      clock += STEP_MS
      onEmbed(calls)
      return texts.map(() => Float32Array.from([1, 0]))
    },
    close: async () => {},
  }
}

const seed = async () => {
  const path = join(mkdtempSync(join(tmpdir(), "meeting-meaning-batches-")), "store.db")
  const store: MessageStore = await openStore({ path })
  handles.push(store)
  const accountId = await store.accounts.saveAccount(
    { provider: "zoom", account: "zm-profile:invented" },
    { name: "Z" },
  )
  for (let index = 0; index < MEETINGS; index++) {
    const input = sampleMeeting()
    delete input.meeting.series
    input.meeting = { ...input.meeting, accountId, externalId: `call-${index}`, title: `Call ${index}` }
    input.transcripts[0].contentHash = `hash-${index}`
    input.transcripts[0].rows = [
      {
        ...input.transcripts[0].rows[0],
        position: 0,
        startMs: 0,
        endMs: 1000,
        text: `Invented topic number ${index}.`,
      },
    ] as (typeof input.transcripts)[0]["rows"]
    input.chat = [] as unknown as typeof input.chat
    input.summaries = []
    await store.meetings.saveMeeting(input)
  }
  const database = new DatabaseSync(path)
  handles.push(database)
  const counts = () =>
    database
      .prepare(
        `SELECT count(DISTINCT k.content_hash) AS chunks,
          count(DISTINCT CASE WHEN e.content_hash IS NOT NULL THEN k.content_hash END) AS embedded
        FROM chunks k LEFT JOIN embeddings e ON e.content_hash = k.content_hash
        WHERE k.chunkable_type = 'meeting_transcript'`,
      )
      .get()
  return { store, accountId, counts }
}

const meaning = (store: MessageStore, accountId: number, embedder: MeetingEmbedder) =>
  meetingMeaning(store, accountId, {
    load: async () => {
      const [model, combined, semantic] = await Promise.all([
        import("./meeting-model.js"),
        import("./meeting-combined.js"),
        import("./meeting-semantic.js"),
      ])
      return {
        ...model,
        ...combined,
        ...semantic,
        meetingEmbeddingModel: () => ({ key: embedder.key, model: embedder.model, dims: 2, kind: "local" as const }),
        openMeetingEmbedder: async () => embedder,
      }
    },
  })

it("stops between batches before the deadline, keeps the batches done, and the next run finishes", async () => {
  vi.spyOn(Date, "now").mockImplementation(() => clock)
  const { store, accountId, counts } = await seed()
  const deadline = { endsAt: 0, ms: 60_000 }
  // Room for one batch: after it, one as slow again would end past the margin.
  deadline.endsAt = clock + deadlineMargin(deadline) + STEP_MS + STEP_MS / 2

  const first = await meaning(store, accountId, slow()).generate({ model: "slow", yes: true, limit: 1000, deadline })
  expect(first).toMatchObject({ saved: MEETING_BATCH, hasMore: true, stopped: "deadline", applied: true })
  expect(counts()).toEqual({ chunks: MEETINGS, embedded: MEETING_BATCH })

  const second = await meaning(store, accountId, slow()).generate({ model: "slow", yes: true, limit: 1000 })
  expect(second).toMatchObject({ saved: MEETINGS - MEETING_BATCH, hasMore: false, applied: true })
  expect(second).not.toHaveProperty("stopped")
  expect(counts()).toEqual({ chunks: MEETINGS, embedded: MEETINGS })
})

it("keeps the batches saved before a timeout cut the run inside a batch, and a rerun continues", async () => {
  const { store, accountId, counts } = await seed()
  const controller = new AbortController()
  // The timer fires while the model holds the event loop, so the run learns of it only after the second batch.
  const cut = slow((call) => {
    if (call === 2) controller.abort(Object.assign(new Error("late timer"), { name: "TimeoutError" }))
  })

  await expect(
    meaning(store, accountId, cut).generate({ model: "slow", yes: true, limit: 1000, signal: controller.signal }),
  ).rejects.toMatchObject({ code: "cancelled" })
  expect(counts()).toEqual({ chunks: MEETINGS, embedded: MEETING_BATCH })

  const rerun = await meaning(store, accountId, slow()).generate({ model: "slow", yes: true, limit: 1000 })
  expect(rerun).toMatchObject({ saved: MEETINGS - MEETING_BATCH, hasMore: false })
  expect(counts()).toEqual({ chunks: MEETINGS, embedded: MEETINGS })
})

it("embeds no more than --limit passages in one run, in batches", async () => {
  const { store, accountId, counts } = await seed()
  const limit = MEETING_BATCH + 3
  const run = await meaning(store, accountId, slow()).generate({ model: "slow", yes: true, limit })
  expect(run).toMatchObject({ saved: limit, hasMore: true })
  expect(counts()).toEqual({ chunks: MEETINGS, embedded: limit })
})
