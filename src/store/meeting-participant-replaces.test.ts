import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import { pull, type SourceParticipant } from "../meetings/index.js"
import { fakeMeetingSource } from "../meetings/testing/index.js"
import { type MessageStore, openStore } from "./store.js"

const CALLS = { provider: "pbx-example", account: "office", scope: "work" as const }
const RAW = "number:79161234567"
const E164 = "phone:+79161234567"

const opened: MessageStore[] = []
afterEach(async () => {
  for (const store of opened.splice(0)) await store.close()
})

const participant = (role: string, fields: Partial<SourceParticipant>): SourceParticipant => ({
  identityExternalId: null,
  email: null,
  displayName: null,
  externalId: null,
  role,
  joinedAt: null,
  leftAt: null,
  durationMs: null,
  sessions: null,
  metadata: null,
  ...fields,
})

const manager = participant("manager", { identityExternalId: "abonent:olga", displayName: "Olga Example" })

const copy = async (store: MessageStore, accountId: number, client: SourceParticipant, now: number) =>
  pull(
    fakeMeetingSource({
      provider: CALLS.provider,
      meetings: async () => [
        {
          series: null,
          occurrence: {
            id: "call-1",
            seriesId: "call-1",
            title: "Incoming call",
            startedAt: "2026-11-13T10:00:00.000Z",
            endedAt: "2026-11-13T10:05:00.000Z",
          },
          call: { direction: "in", clientPhone: null },
        },
      ],
      participants: async () => [client, manager],
      transcript: async () =>
        client.identityExternalId === RAW
          ? [{ startMs: 0, endMs: 1000, speaker: "Caller Example", text: "Synthetic hello" }]
          : null,
      chat: async () =>
        client.identityExternalId === RAW
          ? [{ sentAt: "2026-11-13T10:01:00.000Z", sender: "Caller Example", text: "Synthetic note" }]
          : null,
    }),
    { ...store.meetings, linkCallers: undefined },
    { accountId, now },
  )

const fixture = async () => {
  const store = await openStore({ path: join(mkdtempSync(join(tmpdir(), "participant-replaces-")), "store.db") })
  opened.push(store)
  const accountId = await store.accounts.saveAccount(CALLS, { name: null })
  await copy(store, accountId, participant("client", { identityExternalId: RAW, displayName: "Caller Example" }), 1)
  const [meeting] = await store.meetings.meetings({ accountId })
  const details = async () => {
    const found = await store.meetings.meeting(Number(meeting?.id))
    if (!found) throw new Error("the call is gone")
    return found
  }
  return { store, accountId, details }
}

const e164Client = (fields: Partial<SourceParticipant> = {}) =>
  participant("client", { identityExternalId: E164, phone: "+79161234567", displayName: "Caller Example", ...fields })

it("moves the client copied under the raw number to its E.164 identity on the next copy", async () => {
  const { store, accountId, details } = await fixture()
  const before = (await details()).participants.find(({ role }) => role === "client")

  await copy(store, accountId, e164Client({ replaces: RAW }), 2)

  const { participants } = await details()
  expect(participants).toHaveLength(2)
  const client = participants.find(({ role }) => role === "client")
  expect(client?.id).toBe(before?.id)
  const now = await store.people.personOf({ provider: CALLS.provider, id: E164 })
  expect(now).not.toBeNull()
  expect(client?.person?.uid).toBe(now?.uid)
})

it("merges a client already stored twice into the E.164 row, keeping its transcript lines", async () => {
  const { store, accountId, details } = await fixture()
  await copy(store, accountId, e164Client(), 2)
  expect((await details()).participants).toHaveLength(3)

  await copy(store, accountId, e164Client({ replaces: RAW }), 3)

  const { participants, transcripts, chat } = await details()
  expect(participants.map(({ role }) => role).sort()).toEqual(["client", "manager"])
  const client = participants.find(({ role }) => role === "client")
  expect(transcripts.flatMap(({ rows }) => rows.map(({ speakerParticipantId }) => speakerParticipantId))).toEqual([
    client?.id,
  ])
  expect(chat.map(({ senderParticipantId }) => senderParticipantId)).toEqual([client?.id])
})

it("leaves the participants alone when the replaced identity is not on the call", async () => {
  const { store, accountId, details } = await fixture()
  await copy(store, accountId, e164Client({ replaces: "number:70000000000" }), 2)
  expect((await details()).participants).toHaveLength(3)
})
