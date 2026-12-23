import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import type { Attachment, Message } from "../domain/models.js"
import { openCache } from "./open.js"
import { type AccountKey, openStore } from "./store.js"

const OWNER: AccountKey = { provider: "chat", account: "1" }
const EDITED = "2026-09-30T11:00:00.000Z"
const LATER = "2026-09-30T12:00:00.000Z"

const message = (over: Partial<Message> = {}): Message => ({
  id: "42",
  chatId: "-1",
  senderId: "7",
  senderName: "Ana",
  timestamp: "2026-09-30T10:00:00.000Z",
  editedAt: null,
  text: "see the files",
  outgoing: false,
  attachments: [],
  replyTo: null,
  forwardedFrom: null,
  reactions: null,
  ...over,
})

const A: Attachment = { kind: "file", name: "a.pdf", size: 10, mime: "application/pdf" }
const B: Attachment = { kind: "file", name: "b.pdf", size: 20 }
const NEW: Attachment = { kind: "file", name: "new.pdf", size: 30 }

/** The message saved with a.pdf and b.pdf, both downloaded and a.pdf read, then each copy in turn. */
const holding = async (copies: { copy: Message; via?: string; seenAt?: number }[], first: Partial<Message> = {}) => {
  const path = join(mkdtempSync(join(tmpdir(), "edited-")), "m.db")
  const store = await openStore({ path })
  const database = await openCache(path)
  try {
    await store.messages.saveMessages(OWNER, "-1", [message({ attachments: [A, B], ...first })], { via: "history" })
    database.exec(`UPDATE attachments SET local_path = '/saved/' || name;
      UPDATE attachments SET text = 'old words', extraction = '{}', extractor = 'x', content_sha256 = 'aa', extracted_at = 1
        WHERE id = 1;
      INSERT INTO chunks (chunkable_type, chunkable_id, position, start_offset, end_offset, content_hash, account_id,
        created_at, updated_at) VALUES ('image', 1, 0, 0, 9, 'picture', 1, 0, 0)`)
    for (const { copy, via = "update", seenAt } of copies)
      await store.messages.saveMessages(OWNER, "-1", [copy], { via, ...(seenAt === undefined ? {} : { seenAt }) })
    return {
      files: database
        .prepare(
          "SELECT name, size, local_path AS path, text, content_sha256 AS sha FROM attachments ORDER BY position",
        )
        .all()
        .map((row) => ({ ...row })),
      pictures: Number(database.prepare("SELECT count(*) AS n FROM chunks WHERE chunkable_type = 'image'").get()?.n),
      message: await store.messages.message(OWNER, "42", { chatId: "-1" }),
    }
  } finally {
    database.close()
    await store.close()
  }
}

const HELD = [
  { name: "a.pdf", size: 10, path: "/saved/a.pdf", text: "old words", sha: "aa" },
  { name: "b.pdf", size: 20, path: "/saved/b.pdf", text: null, sha: null },
]
const REPLACED = [{ name: "new.pdf", size: 30, path: null, text: null, sha: null }]
const swapped = message({ editedAt: EDITED, text: "see this", attachments: [NEW] })

describe("an edit that replaces a message's files", () => {
  it("**the new file has nothing of the old one**, and a file no longer listed goes", async () => {
    const { files, pictures } = await holding([{ copy: swapped }])

    expect(files).toEqual(REPLACED)
    expect(pictures).toBe(0)
  })

  it("**an older copy read late puts no old file, mention or metadata back**", async () => {
    const old = message({ attachments: [A, B], mentions: ["9"], providerMetadata: { topic: "old", views: 5 } })
    const { files, message: held } = await holding([
      { copy: { ...swapped, mentions: ["8"], providerMetadata: { topic: "new", views: 3 } } },
      { copy: old, via: "history", seenAt: Date.parse("2026-09-30T10:30:00.000Z") },
      { copy: { ...old, editedAt: "2026-09-30T10:30:00.000Z" }, via: "history" },
    ])

    expect(files).toEqual(REPLACED)
    expect(held?.mentions).toEqual(["8"])
    expect(held?.providerMetadata).toEqual({ topic: "new", views: 5 })
  })

  it("a text-only edit event keeps the files, and the page after it brings the new one", async () => {
    const event = message({ editedAt: EDITED, text: "see this" })

    expect((await holding([{ copy: event }])).files).toEqual(HELD)
    expect((await holding([{ copy: event }, { copy: swapped, via: "history" }])).files).toEqual(REPLACED)
  })

  it("a copy that knows less of the same file blanks nothing", async () => {
    const less = message({ attachments: [{ kind: "file", name: "a.pdf" }, { kind: "file" }] })

    expect((await holding([{ copy: less }])).files).toEqual(HELD)
    expect((await holding([{ copy: { ...less, editedAt: EDITED, text: "a new caption" } }])).files).toEqual(HELD)
  })

  it("a photo measured differently by two copies of one edit stays the same photo, and another one does not", async () => {
    const photo = (size: number): Attachment => ({ kind: "photo", size, width: size, height: size })
    const edit = message({ editedAt: EDITED, attachments: [photo(10)] })
    const first = { attachments: [photo(10)], editedAt: EDITED }
    const files = async (copy: Message) => (await holding([{ copy, via: "history" }], first)).files

    expect((await files({ ...edit, attachments: [photo(12)] }))[0]?.sha).toBe("aa")
    expect((await files({ ...edit, editedAt: LATER, attachments: [photo(12)] }))[0]?.sha).toBeNull()
  })

  it("a search hit with one file does not drop the others", async () => {
    const hit = message({ editedAt: EDITED, attachments: [A] })

    expect((await holding([{ copy: hit, via: "search" }])).files).toEqual(HELD)
  })

  it("the people the old text named go with it, unless the text is the same", async () => {
    const first = { mentions: ["9"] }
    const rewritten = message({ editedAt: LATER, text: "nobody here" })

    expect((await holding([{ copy: rewritten }], first)).message?.mentions).toBeUndefined()
    expect((await holding([{ copy: message({ editedAt: LATER }) }], first)).message?.mentions).toEqual(["9"])
  })
})
