import { zipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { exportFixture, exportFolder } from "../../testing/export-fixtures.js"
import { csvRows } from "../records-table.js"
import { detectExport } from "./detect.js"
import { textOfFile } from "./files.js"
import { envelopeOfLinkedin, instantOf, isLinkedinArchive, linkedinSnapshotFiles } from "./linkedin.js"

const SOURCE = { provider: "import", account: "linkedin", batchId: "b-1" }

const page = (slug: string) => `https://linkedin.com/in/${slug}-acme`

describe("envelopeOfLinkedin", () => {
  it("reads connections, messages, invitations and the other tables of an archive", () => {
    const { envelope, issues } = envelopeOfLinkedin(exportFolder("linkedin"), SOURCE)
    const of = (type: string) => envelope.records.filter((record) => record.type === type)
    expect(of("organization").map(({ external_id, fields }) => [external_id, fields?.name])).toEqual([
      ["org:harbour works, ltd.", "Harbour Works, Ltd."],
      ["org:quayside labs", "Quayside Labs"],
    ])
    expect(of("person").map(({ external_id }) => external_id)).toEqual(
      ["mira-kovac", "tomas-reyes", "ines-farah", "oskar-lund", "lena-ortiz"].map(page),
    )
    expect(of("person")[0]).toMatchObject({
      fields: {
        name: "Mira Kovac",
        profile_url: page("mira-kovac"),
        email: "mira@acme-test.org",
        organization: "Harbour Works, Ltd.",
        position: "Senior Engineer",
        connected_on: "2026-12-01",
      },
      relations: [{ role: "member-of", type: "organization", external_id: "org:harbour works, ltd." }],
    })
    expect(of("person")[2]?.fields).toEqual({
      name: "Ines Farah",
      profile_url: page("ines-farah"),
      connected_on: "2025-03-03",
    })
    expect(of("person")[3]?.fields).toEqual({ name: "Oskar Lund", profile_url: page("oskar-lund") })

    const messages = of("message").map(({ fields, relations }) => ({
      direction: fields?.direction,
      thread: fields?.thread,
      sent_at: fields?.sent_at,
      relations: relations?.map(({ role, external_id }) => `${role} ${external_id}`),
    }))
    expect(messages).toEqual([
      {
        direction: "in",
        thread: "2-YWJj",
        sent_at: "2026-11-20T09:00:00Z",
        relations: [`sender ${page("mira-kovac")}`],
      },
      {
        direction: "out",
        thread: "2-YWJj",
        sent_at: "2026-11-20T10:15:00Z",
        relations: [`recipients ${page("mira-kovac")}`],
      },
      {
        direction: "in",
        thread: "2-Z3Jw",
        sent_at: "2026-11-21T08:00:00Z",
        relations: [`sender ${page("oskar-lund")}`, `recipients ${page("tomas-reyes")}`],
      },
      { direction: "in", thread: "2-c3Bu", sent_at: "2026-11-22T07:00:00Z", relations: [] },
      {
        direction: "out",
        thread: `invitation:${page("lena-ortiz")}`,
        sent_at: "2026-11-28T16:05:00Z",
        relations: [`recipients ${page("lena-ortiz")}`],
      },
    ])
    expect(of("message")[1]?.fields?.body).toBe("Friday works, I will bring the tide tables.\nAnd the old survey too.")
    expect(of("message")[3]?.fields).toMatchObject({ from: "LinkedIn Member", subject: "Sponsored" })
    expect(of("document").map(({ external_id }) => external_id)).toEqual(["file:Positions.csv", "file:Profile.csv"])

    expect(issues).toEqual([
      {
        file: "Connections.csv",
        line: 8,
        message: `${page("mira-kovac")} is a connection twice: the first row is kept`,
      },
      { file: "messages.csv", line: 6, message: "the DATE yesterday is not a time: left out", unread: true },
      { file: "messages.csv", line: 7, message: "LinkedIn Member has no profile page: kept without a sender" },
      { file: "Invitations.csv", line: 3, message: "an invitation with no message: no record" },
      { file: "Rich Media", message: "not a table: not read" },
    ])
  })

  it("gives the same records for the zip and for the folder, with ids that do not change", () => {
    const folder = exportFolder("linkedin")
    const zip = zipSync(Object.fromEntries(folder.map(({ name, bytes }) => [name, bytes as Uint8Array])))
    const fromZip = envelopeOfLinkedin([{ name: "Basic_LinkedInDataExport_12-01-2026.zip", bytes: zip }], SOURCE)
    expect(fromZip.envelope.records).toEqual(envelopeOfLinkedin(folder, SOURCE).envelope.records)
    const inTopFolder = zipSync(
      Object.fromEntries(
        folder.map(({ name, bytes }) => [`Basic_LinkedInDataExport_12-01-2026/${name}`, bytes as Uint8Array]),
      ),
    )
    expect(envelopeOfLinkedin([{ name: "export.zip", bytes: inTopFolder }], SOURCE).envelope.records).toEqual(
      fromZip.envelope.records,
    )
  })

  it("reads the connections export after 2026-12-20, without address, company or position", () => {
    const { envelope, issues } = envelopeOfLinkedin(exportFolder("linkedin-2026-12-20"), SOURCE)
    expect(issues).toEqual([
      {
        file: "Connections.csv",
        message:
          "no Email Address, Company or Position (LinkedIn's form from 2026-12-20): imported into the account of an " +
          "earlier export, these people lose their company there",
      },
    ])
    expect(envelope.records.map(({ type, external_id, fields }) => [type, external_id, fields])).toEqual([
      [
        "person",
        page("mira-kovac"),
        { name: "Mira Kovac", profile_url: page("mira-kovac"), connected_on: "2026-12-01" },
      ],
      [
        "person",
        page("tomas-reyes"),
        { name: "Tomas Reyes", profile_url: page("tomas-reyes"), connected_on: "2026-11-15" },
      ],
      [
        "person",
        page("ines-farah"),
        { name: "Ines Farah", profile_url: page("ines-farah"), connected_on: "2025-03-03" },
      ],
    ])
  })

  it("reads every message as incoming, and says so, when the owner cannot be found", () => {
    const files = exportFolder("linkedin").filter(({ name }) => !/^(Profile|Invitations)\.csv$/.test(name))
    const { envelope, issues } = envelopeOfLinkedin(files, SOURCE)
    expect(envelope.records.filter(({ type }) => type === "message").map(({ fields }) => fields?.direction)).toEqual([
      "in",
      "in",
      "in",
      "in",
    ])
    expect(issues.map(({ message }) => message)).toContainEqual(
      expect.stringContaining("owner's profile page was not found"),
    )
  })
})

const connection = (first: string, slug: string) => `${first},Lee,https://www.linkedin.com/in/${slug},,,,01 Dec 2026`
const CONNECTIONS = "First Name,Last Name,URL,Email Address,Company,Position,Connected On"
const MESSAGES = "CONVERSATION ID,FROM,SENDER PROFILE URL,TO,RECIPIENT PROFILE URLS,DATE,CONTENT,IS MESSAGE DRAFT"

describe("envelopeOfLinkedin, edge cases", () => {
  const directions = (files: { name: string; text: string }[]) =>
    envelopeOfLinkedin(files, SOURCE)
      .envelope.records.filter(({ type }) => type === "message")
      .map(({ fields, relations }) => [fields?.direction, relations?.map(({ role }) => role)])

  it("never takes a connection who shares the owner's name for the owner", () => {
    const files = [
      { name: "Connections.csv", text: `${CONNECTIONS}\n${connection("Ann", "ann-lee-other")}\n` },
      { name: "Profile.csv", text: "First Name,Last Name\nAnn,Lee\n" },
      {
        name: "messages.csv",
        text:
          `${MESSAGES}\n` +
          "c-1,Ann Lee,https://linkedin.com/in/ann-lee-other,Ann Lee,https://linkedin.com/in/ann-lee,2026-11-20 09:00:00 UTC,Hi,\n" +
          "c-1,Ann Lee,https://linkedin.com/in/ann-lee,Ann Lee,https://linkedin.com/in/ann-lee-other,2026-11-20 09:05:00 UTC,Hello,\n" +
          "c-1,Ann Lee,https://linkedin.com/in/ann-lee,Ann Lee,https://linkedin.com/in/ann-lee-other,2026-11-20 09:06:00 UTC,Draft,Yes\n",
      },
    ]
    expect(directions(files)).toEqual([
      ["in", ["sender"]],
      ["out", ["recipients"]],
    ])
    const { envelope, issues } = envelopeOfLinkedin(files, SOURCE)
    expect(envelope.records.filter(({ type }) => type === "person").map(({ external_id }) => external_id)).toEqual([
      "https://linkedin.com/in/ann-lee-other",
    ])
    expect(issues).toEqual([{ file: "messages.csv", line: 4, message: "a draft, never sent: left out" }])
  })

  it("reads an incoming invitation with a message as from its inviter", () => {
    const files = [
      { name: "Connections.csv", text: `${CONNECTIONS}\n` },
      {
        name: "Invitations.csv",
        text:
          "From,To,Sent At,Message,Direction,inviterProfileUrl,inviteeProfileUrl\n" +
          'Ravi Menon,Ann Lee,"11/29/26, 9:12 AM",Glad to connect,INCOMING,https://linkedin.com/in/ravi,https://linkedin.com/in/ann\n',
      },
    ]
    expect(directions(files)).toEqual([["in", ["sender"]]])
  })

  it("keeps two byte-identical message rows as two messages, with the same ids on every read", () => {
    const row =
      "c-7,Vera Holm,https://linkedin.com/in/vera-holm-acme,Ann Lee,https://linkedin.com/in/ann-lee-acme,2026-11-21 08:00:00 UTC,ok,\n"
    const files = [{ name: "messages.csv", text: `${MESSAGES}\n${row}${row}` }]
    const ids = () =>
      envelopeOfLinkedin(files, SOURCE)
        .envelope.records.filter(({ type }) => type === "message")
        .map(({ external_id }) => external_id)
    const first = ids()
    expect(first).toHaveLength(2)
    expect(new Set(first).size).toBe(2)
    expect(ids()).toEqual(first)
  })

  it("cuts a table too large for a document, counting the bytes its JSON takes", () => {
    const row = '"Комментарий, с ""кавычками""",ещё\n'
    const text = `Date,Message\n${row.repeat(Math.ceil(1_100_000 / row.length))}`
    const { envelope, issues } = envelopeOfLinkedin(
      [
        { name: "Connections.csv", text: `${CONNECTIONS}\n` },
        { name: "Comments.csv", text },
      ],
      SOURCE,
    )
    const [document] = envelope.records
    expect(new TextEncoder().encode(JSON.stringify(document?.fields)).length).toBeLessThan(1_048_576)
    expect(String(document?.fields?.text).endsWith("ещё")).toBe(true)
    expect(issues).toEqual([
      { file: "Comments.csv", message: "larger than a document takes: the rest is not searchable" },
    ])
  })

  it("cuts a plain ASCII table to the characters a document's text takes, at a line", () => {
    // Long lines, so the JSON's bytes stay under the byte limit while the characters pass the store's.
    const row = `2026-11-20 09:00:00 UTC,203.0.113.7,${"x".repeat(950)} Mozilla/5.0\n`
    const text = `Login Date,IP Address,User Agent\n${row.repeat(Math.ceil(1_030_000 / row.length))}`
    const { envelope, issues } = envelopeOfLinkedin(
      [
        { name: "Connections.csv", text: `${CONNECTIONS}\n` },
        { name: "login.csv", text },
      ],
      SOURCE,
    )
    const [document] = envelope.records
    const kept = String(document?.fields?.text)
    expect(kept.length).toBeLessThanOrEqual(1_000_000)
    expect(kept.endsWith("Mozilla/5.0")).toBe(true)
    expect(issues).toEqual([{ file: "login.csv", message: "larger than a document takes: the rest is not searchable" }])
  })

  it("reports a zip that cannot be read instead of throwing", () => {
    const broken = [{ name: "export.zip", bytes: new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]) }]
    expect(detectExport(broken)).toBeUndefined()
    expect(envelopeOfLinkedin(broken, SOURCE).issues).toEqual([
      expect.objectContaining({ file: "export.zip", message: expect.stringContaining("nothing read") }),
    ])
  })
})

describe("detectExport", () => {
  it("tells a LinkedIn archive by its Connections.csv header, in a folder or a zip, with or without the preamble", () => {
    const folder = exportFolder("linkedin")
    expect(detectExport(folder)).toBe("linkedin")
    expect(isLinkedinArchive(exportFolder("linkedin-2026-12-20"))).toBe(true)
    const zip = zipSync(Object.fromEntries(folder.map(({ name, bytes }) => [`export/${name}`, bytes as Uint8Array])))
    expect(detectExport([{ name: "data.zip", bytes: zip }])).toBe("linkedin")
    expect(
      detectExport([
        {
          name: "Connections.csv",
          text: "First Name,Last Name,URL,Connected On\nA,B,https://linkedin.com/in/a,01 Dec 2026\n",
        },
      ]),
    ).toBe("linkedin")
    expect(detectExport([{ name: "Connections.csv", text: "name,email\n" }])).toBeUndefined()
  })

  it("tells Google Contacts and vCard by their shape", () => {
    for (const name of ["google-contacts.csv", "google-contacts-old.csv"])
      expect(detectExport([{ name, text: exportFixture(name) }])).toBe("google-contacts")
    expect(detectExport([{ name: "a.vcf", text: "BEGIN:VCARD\r\nFN:Ann\r\nEND:VCARD\r\n" }])).toBe("vcard")
    expect(detectExport([{ name: "notes.txt", text: "hello" }])).toBeUndefined()
  })
})

it("reads LinkedIn's times as UTC and refuses a day past the month's end", () => {
  expect(instantOf("2026-11-20 09:00:00 UTC")).toBe("2026-11-20T09:00:00Z")
  expect(instantOf("11/28/26, 12:05 AM")).toBe("2026-11-28T00:05:00Z")
  expect(instantOf("11/28/2026, 12:05 PM")).toBe("2026-11-28T12:05:00Z")
  expect(instantOf("02/30/26, 9:00 AM")).toBeUndefined()
  expect(instantOf("soon")).toBeUndefined()
})

describe("linkedinSnapshotFiles", () => {
  const rowsOf = (text: string) => {
    const all = csvRows(text, ",")
    // Connections.csv opens with a one-cell `Notes:` preamble the snapshot does not have.
    const at = all.findIndex(({ cells }) => cells.length > 1)
    const header = all[at]?.cells ?? []
    return all
      .slice(at + 1)
      .map(({ cells }) => Object.fromEntries(header.map((key, index) => [key, cells[index] ?? ""])))
  }

  it("quotes a quote, a comma and a line break, and keeps a leading = + - @ as written", () => {
    const row = {
      "CONVERSATION ID": 'say "hi"',
      FROM: "Lee, Ada",
      CONTENT: "line one\nline two\r\nline three",
      SUBJECT: "=SUM(A1)",
      TO: "+34 600",
      FOLDER: "-INBOX",
      ATTACHMENTS: "@mention",
    }
    const [file] = linkedinSnapshotFiles([{ snapshotDomain: "INBOX", snapshotData: [row] }])
    expect(file?.text).toBe(
      "CONVERSATION ID,FROM,CONTENT,SUBJECT,TO,FOLDER,ATTACHMENTS\r\n" +
        '"say ""hi""","Lee, Ada","line one\nline two\r\nline three",=SUM(A1),+34 600,-INBOX,@mention\r\n',
    )
    expect(csvRows(file?.text ?? "", ",")[1]?.cells).toEqual(Object.values(row))
  })

  it("merges a domain's pages in order under the union of their keys, and names each domain's file", () => {
    const files = linkedinSnapshotFiles([
      { snapshotDomain: "INBOX", snapshotData: [{ A: "1", B: "2" }] },
      { snapshotDomain: "CONNECTIONS", snapshotData: [{ URL: "u" }] },
      { snapshotDomain: "INBOX", snapshotData: [{ C: "3", A: "4" }, { B: "5" }] },
      { snapshotDomain: "PROFILE", snapshotData: [{ X: "p" }] },
      { snapshotDomain: "INVITATIONS", snapshotData: [{ X: "i" }] },
      { snapshotDomain: "ARTICLES", snapshotData: [{ X: "a" }] },
      { snapshotDomain: "constructor", snapshotData: [{ X: "c" }] },
      { snapshotDomain: "login", snapshotData: [{ X: "l" }] },
      { snapshotDomain: "messages", snapshotData: [{ X: "m" }] },
      { snapshotDomain: "connections", snapshotData: [{ X: "n" }] },
      { snapshotDomain: "../../x", snapshotData: [{ X: "x" }] },
      { snapshotDomain: "A\\Connections", snapshotData: [{ X: "y" }] },
      { snapshotDomain: "EMPTY", snapshotData: [] },
    ])
    expect(files.map(({ name }) => name)).toEqual([
      "messages.csv",
      "Connections.csv",
      "Profile.csv",
      "Invitations.csv",
      "ARTICLES.csv",
      "constructor.csv",
      "login.csv",
      "snapshot-messages.csv",
      "snapshot-connections.csv",
      ".._.._x.csv",
      "A_Connections.csv",
    ])
    expect(files[0]?.text).toBe("A,B,C\r\n1,2,\r\n4,,3\r\n,5,\r\n")
  })

  it("leaves a cell empty for a key the row lacks, even one every object inherits", () => {
    const [file] = linkedinSnapshotFiles([
      { snapshotDomain: "ARTICLES", snapshotData: [{ constructor: "c", toString: "t" }, { A: "a" }] },
    ])
    expect(file?.text).toBe("constructor,toString,A\r\nc,t,\r\n,,a\r\n")
  })

  it("gives envelopeOfLinkedin the same people, organizations and messages as the archive", () => {
    const formula =
      "\r\n2-Zm9y,,Mira Kovac,https://www.linkedin.com/in/mira-kovac-acme,Noor Haddad," +
      'https://www.linkedin.com/in/noor-haddad-acme,2026-11-23 09:00:00 UTC,,"=1+1, as agreed",INBOX,\r\n'
    const archive = exportFolder("linkedin").map((file) =>
      file.name === "messages.csv" ? { name: file.name, text: textOfFile(file).trimEnd() + formula } : file,
    )
    const text = (name: string) => textOfFile(archive.find((file) => file.name === name) ?? { name })
    const inbox = rowsOf(text("messages.csv"))
    const pages = [
      { snapshotDomain: "PROFILE", snapshotData: rowsOf(text("Profile.csv")) },
      { snapshotDomain: "INBOX", snapshotData: inbox.slice(0, 2) },
      { snapshotDomain: "CONNECTIONS", snapshotData: rowsOf(text("Connections.csv")) },
      { snapshotDomain: "INVITATIONS", snapshotData: rowsOf(text("Invitations.csv")) },
      { snapshotDomain: "INBOX", snapshotData: inbox.slice(2) },
    ]
    const mapped = (files: typeof archive) =>
      envelopeOfLinkedin(files, SOURCE).envelope.records.filter(({ type }) => type !== "document")
    const fromSnapshot = mapped(linkedinSnapshotFiles(pages))
    expect(fromSnapshot).toEqual(mapped(archive))
    expect(fromSnapshot.find(({ fields }) => fields?.thread === "2-Zm9y")?.fields?.body).toBe("=1+1, as agreed")
  })
})
