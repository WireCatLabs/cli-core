import { mkdirSync, mkdtempSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { Embedder } from "../embeddings/embed.js"
import { type TextModel, vectorModelKey } from "../embeddings/models.js"
import { sampleMeeting } from "../meetings/testing/index.js"
import { type AccountKey, type MessageStore, openStore } from "../store/store.js"
import { refreshMeetingIndex } from "./meeting-hit-search.js"
import { type SearchAllRequest, searchAll } from "./search-all.js"
import type { MeetingSearchItem } from "./search-all-meetings.js"

const tiny: TextModel = {
  id: "e5-small",
  title: "the tiny fixture under the previous default's name",
  languages: "test",
  licence: "none",
  dims: 4,
  maxTokens: 64,
  chunksPerSecond: 1,
  pooling: "mean",
  prefix: { query: "", passage: "" },
  onnx: "onnx/model.onnx",
  files: [{ name: "onnx/model.onnx", url: "", sha256: "", bytes: 318 }],
}

vi.mock("../embeddings/models.js", async (original) => {
  const real = await original<typeof import("../embeddings/models.js")>()
  return { ...real, textModel: (id: string) => (id === "e5-small" ? tiny : real.textModel(id)), meaningFloor: () => 0 }
})
vi.mock("../embeddings/embed.js", async (original) => {
  const real = await original<typeof import("../embeddings/embed.js")>()
  return { ...real, runEmbedders: () => ({ get: shared, close: async () => {} }) }
})

const NEAR = Float32Array.from([1, 0, 0, 0])
const FAR = Float32Array.from([-1, 0, 0, 0])
// Every query reads as NEAR; a passage about the budget is stored NEAR, every other one FAR.
const embedder: Embedder = { model: tiny, embed: async (texts) => texts.map(() => NEAR), close: async () => {} }
const shared = vi.fn(async () => embedder)

const alice = { provider: "zoom", account: "zm-profile:alice" }
const bob = { provider: "zoom", account: "zm-profile:bob" }
const caller = { provider: "example", account: "caller" }
const stores: MessageStore[] = []
let env: NodeJS.ProcessEnv = {}

beforeEach(() => {
  shared.mockClear()
  const state = mkdtempSync(join(tmpdir(), "models-"))
  env = { WIRECAT_STATE_DIR: state }
  mkdirSync(join(state, "models", "text"), { recursive: true })
  symlinkSync(
    fileURLToPath(new URL("../embeddings/fixtures/tiny", import.meta.url)),
    join(state, "models", "text", "e5-small"),
  )
})
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close()
})

const fixture = async () => {
  const path = join(mkdtempSync(join(tmpdir(), "search-all-meetings-meaning-")), "wirecat.db")
  const store = await openStore({ path, env: { MESSAGING_STORE: path } })
  stores.push(store)
  await store.accounts.saveAccount(caller, { name: "Caller" })
  const save = async (account: AccountKey, externalId: string, lines: string[], startedAt = 1000) => {
    const accountId = await store.accounts.saveAccount(account, { name: "Invented" })
    const sample = sampleMeeting()
    const saved = await store.meetings.saveMeeting({
      meeting: { ...sample.meeting, accountId, externalId, startedAt, title: "Invented call" },
      transcripts: [
        {
          ...sample.transcripts[0],
          contentHash: JSON.stringify(lines),
          rows: lines.map((text, position) => ({
            ...sample.transcripts[0].rows[0],
            position,
            speakerParticipantPosition: null,
            text,
          })),
        },
      ],
      now: 3000,
    })
    await refreshMeetingIndex(store.meetings, accountId)
    return { meetingId: saved.meeting.id, accountId }
  }
  const embed = async (accountId: number) => {
    await store.meetingVectors.rebuild({ accountId })
    const key = vectorModelKey(tiny)
    const { items } = await store.meetingVectors.chunksToEmbed(key, { accountId, limit: 100 })
    await store.meetingVectors.saveCurrent(
      key,
      4,
      items.map(({ hash, text }) => ({ hash, vector: text.includes("budget") ? NEAR : FAR })),
      { accountId },
    )
  }
  return { store, save, embed }
}

const ask = (text: string, extra: Partial<SearchAllRequest> = {}): SearchAllRequest => ({
  text,
  limit: 20,
  only: ["meetings"],
  meetingsAsked: true,
  env,
  ...extra,
})
const meetingHits = (items: { kind: string }[]) => items as MeetingSearchItem[]

it("finds a meeting passage by meaning when none of its words are typed, in each account with vectors", async () => {
  const { store, save, embed } = await fixture()
  const pricing = await save(alice, "pricing", ["we agreed the budget for next year"])
  await save(alice, "garden", ["the roses need water"])
  const other = await save(bob, "bob", ["the budget moved to march"])
  await embed(pricing.accountId)
  const found = await searchAll(store, caller, ask("costs"))
  expect(meetingHits(found.items)).toMatchObject([
    {
      meetingId: pricing.meetingId,
      scope: "transcript",
      foundBy: ["meaning"],
      text: expect.stringContaining("we agreed the budget"),
    },
  ])
  expect(meetingHits(found.items)[0]?.cueRef).toMatch(/\/0$/)
  expect(found.meetings).toEqual([
    expect.objectContaining({ account: alice.account, by: "words and meaning" }),
    expect.objectContaining({
      account: bob.account,
      by: "words",
      meaningSkipped: "no meeting has vectors of e5-small yet, so only words were matched",
    }),
  ])
  expect(found.items.map((item) => (item as MeetingSearchItem).meetingId)).not.toContain(other.meetingId)
  expect(shared).toHaveBeenCalledTimes(1)
})

it("joins a line found by words to the passage meaning found", async () => {
  const { store, save, embed } = await fixture()
  const pricing = await save(alice, "pricing", ["we agreed the budget for next year"])
  await embed(pricing.accountId)
  const found = await searchAll(store, caller, ask("budget"))
  expect(meetingHits(found.items)).toMatchObject([{ meetingId: pricing.meetingId, foundBy: ["words", "meaning"] }])
})

it("never reads vectors or loads the model with --quick or --exact", async () => {
  const { store, save, embed } = await fixture()
  const pricing = await save(alice, "pricing", ["we agreed the budget for next year"])
  await embed(pricing.accountId)
  for (const [extra, reason] of [
    [{ quick: true }, "--quick searches words only"],
    [{ exact: true }, "--exact searches words as written"],
  ] as const) {
    const found = await searchAll(store, caller, ask("costs", extra))
    expect(found.items).toEqual([])
    expect(found.meetings).toEqual([expect.objectContaining({ by: "words", meaningSkipped: reason })])
  }
  expect(shared).not.toHaveBeenCalled()
})
