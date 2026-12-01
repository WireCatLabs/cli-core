import { strToU8, zipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { exportFixture } from "../../testing/export-fixtures.js"
import { detectExport } from "./detect.js"
import { envelopeOfWhatsapp, isWhatsappChat } from "./whatsapp.js"

const fixture = exportFixture

const OPTIONS = { provider: "import", account: "whatsapp", batchId: "b-1", timeZone: "Europe/Madrid" }
const MARCO = "WhatsApp Chat with Marco Silva.txt"

const chat = (text: string, options = {}) =>
  envelopeOfWhatsapp([{ name: "chat.txt", text }], { ...OPTIONS, ...options })
const messagesOf = (name: string, text: string) =>
  envelopeOfWhatsapp([{ name, text }], OPTIONS).envelope.records.filter(({ type }) => type === "message")
const messages = (text: string, options = {}) =>
  chat(text, options).envelope.records.filter(({ type }) => type === "message")

describe("envelopeOfWhatsapp", () => {
  it("reads an Android export: continuation lines, media, a number as a name, the owner's messages outgoing", () => {
    const { envelope, issues } = envelopeOfWhatsapp([{ name: MARCO, text: fixture(MARCO) }], {
      ...OPTIONS,
      me: "Lena Ortiz",
      region: "es",
    })
    const people = envelope.records.filter(({ type }) => type === "person")
    expect(people.map(({ external_id, fields }) => [external_id, fields])).toEqual([
      ["whatsapp:Marco Silva", { name: "Marco Silva", handle: "Marco Silva" }],
      ["whatsapp:+34 612 34 56 78", { name: "+34 612 34 56 78", handle: "+34 612 34 56 78", phone: "+34612345678" }],
    ])
    const sent = envelope.records.filter(({ type }) => type === "message")
    expect(sent.map(({ fields }) => [fields?.direction, fields?.sent_at, fields?.body])).toEqual([
      ["out", "2026-11-20T08:01:00.000Z", "Morning! Did the breakwater survey come back?"],
      [
        "in",
        "2026-11-20T08:03:00.000Z",
        "Yes, it's in the shared folder.\nThe north section needs another pass\nbefore the winter storms.",
      ],
      ["in", "2026-11-20T08:03:00.000Z", "<Media omitted>"],
      ["out", "2026-11-20T08:05:00.000Z", "Thanks, I'll read it on the ferry"],
      ["out", "2026-11-20T08:05:00.000Z", "Thanks, I'll read it on the ferry"],
      ["in", "2026-11-20T08:07:00.000Z", "This is the pontoon supplier, new number"],
      ["in", "2026-11-21T17:30:00.000Z", "IMG-20261121-WA0003.jpg (file attached)\nQuay 3 at low tide"],
    ])
    expect(new Set(sent.map(({ external_id }) => external_id)).size).toBe(sent.length)
    expect(new Set(sent.map(({ fields }) => fields?.thread))).toEqual(new Set([expect.stringMatching(/^whatsapp:/)]))
    expect(sent[0]?.fields?.name).toBe("Marco Silva")
    expect(sent[2]?.fields).toMatchObject({ media_omitted: true })
    expect(sent[6]?.fields).toMatchObject({ attachment: "IMG-20261121-WA0003.jpg" })
    expect(sent[0]?.relations?.map(({ role, external_id }) => [role, external_id])).toEqual([
      ["recipients", "whatsapp:Marco Silva"],
      ["recipients", "whatsapp:+34 612 34 56 78"],
    ])
    expect(sent[1]?.relations?.map(({ role, external_id }) => [role, external_id])).toEqual([
      ["sender", "whatsapp:Marco Silva"],
      ["recipients", "whatsapp:+34 612 34 56 78"],
    ])
    expect(issues).toEqual([{ file: MARCO, line: 1, message: expect.stringMatching(/^a notice, not a message/) }])
  })

  it("reads an iOS zip by the zip's name: 12-hour times, notices left out, the attached file kept by name", () => {
    const zip = zipSync({
      "_chat.txt": strToU8(fixture("_chat.txt")),
      "00000007-PHOTO-2026-12-03-09-18-00.jpg": new Uint8Array([0xff, 0xd8, 0xff]),
    })
    const files = [{ name: "WhatsApp Chat - Harbour crew.zip", bytes: zip }]
    expect(detectExport(files)).toBe("whatsapp")
    const { envelope, issues } = envelopeOfWhatsapp(files, { ...OPTIONS, me: "Lena Ortiz" })
    const sent = envelope.records.filter(({ type }) => type === "message")
    expect(sent.map(({ fields }) => [fields?.direction, fields?.sent_at, fields?.name])).toEqual([
      ["out", "2026-12-03T08:16:05.000Z", "Harbour crew"],
      ["in", "2026-12-03T08:17:31.000Z", "Harbour crew"],
      ["in", "2026-12-03T08:18:00.000Z", "Harbour crew"],
      ["out", "2026-12-03T12:02:44.000Z", "Harbour crew"],
      ["in", "2026-12-13T11:30:00.000Z", "Harbour crew"],
    ])
    expect(sent[2]?.fields).toMatchObject({ attachment: "00000007-PHOTO-2026-12-03-09-18-00.jpg" })
    expect(issues.map(({ line, message }) => [line, message.split(":")[0]])).toEqual([
      [undefined, "1 other file (media) not read"],
      [1, "a notice, not a message"],
      [2, "a notice, not a message"],
    ])
  })

  it("reads an unzipped export folder, its photos counted in one issue, never read as chats", () => {
    const photo = new Uint8Array([0xff, 0xd8, 0xff])
    const { envelope, issues } = envelopeOfWhatsapp(
      [
        { name: "Harbour crew/_chat.txt", bytes: new TextEncoder().encode(fixture("_chat.txt")) },
        { name: "Harbour crew/00000007-PHOTO-2026-12-03-09-18-00.jpg", bytes: photo },
        { name: "Harbour crew/00000008-PHOTO-2026-12-03-09-19-00.jpg", bytes: photo },
      ],
      { ...OPTIONS, me: "Lena Ortiz" },
    )
    expect(envelope.records.filter(({ type }) => type === "message")).toHaveLength(5)
    expect(issues.filter(({ message }) => message.includes("media"))).toEqual([
      { file: "Harbour crew/00000007-PHOTO-2026-12-03-09-18-00.jpg", message: expect.stringMatching(/^2 other files/) },
    ])
  })

  it("keys messages by what they say: the same file twice is the same envelope, another zone moves no id", () => {
    const text = fixture(MARCO)
    const ids = (options = {}) => messages(text, options).map(({ external_id }) => external_id)
    expect(ids()).toEqual(ids())
    expect(ids({ timeZone: "America/New_York" })).toEqual(ids())
    expect(messages(text, { timeZone: "America/New_York" })[0]?.fields?.sent_at).toBe("2026-11-20T14:01:00.000Z")
  })

  it("reads the day or month order from the file, and refuses a file that cannot tell unless told", () => {
    const us = "11/20/26, 9:01 PM - Ravi Menon: Survey is done\n"
    expect(messages(us)[0]?.fields?.sent_at).toBe("2026-11-20T20:01:00.000Z")
    const unclear = "[05/11/2026, 12:05:00 AM] Ravi Menon: Midnight tide\n"
    const refused = chat(unclear)
    expect(refused.envelope.records).toEqual([])
    expect(refused.issues.map(({ message }) => message)).toContainEqual(expect.stringContaining('dateOrder "dmy"'))
    expect(messages(unclear, { dateOrder: "dmy" })[0]?.fields?.sent_at).toBe("2026-11-04T23:05:00.000Z")
    expect(messages(unclear, { dateOrder: "mdy" })[0]?.fields?.sent_at).toBe("2026-05-10T22:05:00.000Z")
    expect(chat(us, { dateOrder: "dmy" }).issues.map(({ message }) => message)).toEqual([
      expect.stringContaining("dateOrder is dmy but the file's dates are mdy"),
    ])
  })

  it("reads dots and dashes between date parts, a year first, and a narrow space before PM", () => {
    for (const line of [
      "20.11.26, 21:01 - Ravi Menon: Survey is done",
      "20-11-2026 21:01 - Ravi Menon: Survey is done",
      "2026-11-20, 21:01 - Ravi Menon: Survey is done",
      "\u200e[20/11/2026, 9:01:00\u202fPM] Ravi Menon: Survey is done",
    ]) {
      expect(isWhatsappChat(line)).toBe(true)
      expect(messages(line)[0]?.fields?.sent_at).toBe("2026-11-20T20:01:00.000Z")
    }
  })

  it("says what it read differently: no me, a me who never wrote, text before the first message, a bad date", () => {
    const text = "Exported from a phone\n31/02/26, 10:00 - Ravi Menon: Not a day\n20/11/26, 10:00 - Ravi Menon: Hello\n"
    expect(chat(text).issues.map(({ line, message }) => [line, message])).toEqual([
      [1, "before the first message: left out"],
      [2, "31/02/26 10:00 is not a date and time: left out"],
      [undefined, "no me was given: every message is read as incoming, the owner's too"],
    ])
    expect(chat(text, { me: "Lena" }).issues.map(({ message }) => message)).toContain(
      "no message is from Lena: every message is read as incoming",
    )
    expect(chat("not a chat").issues).toEqual([
      { file: "chat.txt", message: expect.stringContaining("not a WhatsApp") },
    ])
  })

  it("names a chat by the file or the folder that holds _chat.txt, wherever the caller found it", () => {
    const text = fixture(MARCO)
    const threads = (name: string) => [...new Set(messagesOf(name, text).map(({ fields }) => fields?.thread))]
    expect(threads(`Downloads/${MARCO}`)).toEqual(threads(MARCO))
    expect(threads("Downloads/Harbour crew/_chat.txt")).toEqual(threads("Harbour crew/_chat.txt"))
    expect(threads("Harbour crew/_chat.txt")).not.toEqual(threads("Pontoon/_chat.txt"))
    expect(messagesOf("x/WhatsApp Chat - Harbour crew/_chat.txt", text)[0]?.fields?.name).toBe("Harbour crew")
  })

  it("keeps an iOS message with a link though it starts like a notice, and leaves out a time with 75 seconds", () => {
    const text = [
      "[20/11/2026, 21:01:00] Marco Silva: \u200eLocation: https://maps.acme-test.org/?q=36.1,-5.3",
      "[20/11/2026, 21:01:75] Marco Silva: Too many seconds",
    ].join("\n")
    const { envelope, issues } = chat(text, { me: "Lena Ortiz" })
    expect(envelope.records.filter(({ type }) => type === "message").map(({ fields }) => fields?.body)).toEqual([
      "Location: https://maps.acme-test.org/?q=36.1,-5.3",
    ])
    expect(issues.map(({ line, message }) => [line, message])).toContainEqual([
      2,
      "20/11/2026 21:01 is not a date and time: left out",
    ])
  })
})
