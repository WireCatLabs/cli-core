import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"

// How long the people kinds pass holds the write lock on a store sized like a real one: tens of thousands of people,
// their chats, messages and mail, then a share of them made stale as an import leaves them. Synthetic rows only, in a
// fresh temp store. The first argument is a cli-core checkout with `dist` built; this folder's own checkout when absent.
const dist = join(resolve(process.argv[2] ?? join(import.meta.dirname, "..", "..")), "dist")
const { openStore } = await import(join(dist, "store/store.js"))
const { watchWrites } = await import(join(dist, "store/sqlite/transaction.js"))
const CHAT_PEOPLE = Number(process.env.KINDS_BENCH_CHAT_PEOPLE ?? 40_000)
const MAIL_PEOPLE = Number(process.env.KINDS_BENCH_MAIL_PEOPLE ?? 20_000)
const GROUPS = 200
const MESSAGES = Number(process.env.KINDS_BENCH_MESSAGES ?? 120_000)
const EMAILS = Number(process.env.KINDS_BENCH_EMAILS ?? 200_000)
const STALE = (process.env.KINDS_BENCH_STALE ?? "4900,30000,60000").split(",").map(Number)
const PAGE = 1_000

const folder = mkdtempSync(join(tmpdir(), "kinds-lock-"))
const path = join(folder, "wirecat.db")
const at = Date.UTC(2026, 10, 1)
const TG = { provider: "telegram", account: "1" }
const MAIL = { provider: "email", account: "me@example.test" }

const store = await openStore({ path, now: () => at })
const began = performance.now()
const stamp = (what: string) => process.stderr.write(`${Math.round((performance.now() - began) / 1000)} s: ${what}\n`)
await store.accounts.saveAccount(TG, { name: "Synthetic" })
await store.accounts.saveAccount(MAIL, { name: "Synthetic mail" })
await store.people.savePeople(TG, [{ id: "1", name: "Me" }])
await store.people.linkToOwner({ provider: "telegram", id: "1" })
for (let from = 0; from < CHAT_PEOPLE; from += PAGE)
  await store.people.savePeople(
    TG,
    Array.from({ length: Math.min(PAGE, CHAT_PEOPLE - from) }, (_, n) => ({
      id: String(100 + from + n),
      name: `Synthetic Person ${from + n}`,
    })),
  )
for (let from = 0; from < MAIL_PEOPLE; from += PAGE)
  await store.people.savePeople(
    MAIL,
    Array.from({ length: Math.min(PAGE, MAIL_PEOPLE - from) }, (_, n) => ({
      // A reserved test domain would make every sender test data, which the kinds pass skips.
      id: `sender${from + n}@synthetic-company${(from + n) % 700}.com`,
      name: `Mail Sender ${from + n}`,
    })),
  )
stamp("people saved")

const sql = new DatabaseSync(path)
sql.exec("PRAGMA busy_timeout = 5000")
const id = (query: string, ...params: (string | number)[]) => Number(sql.prepare(query).get(...params)?.id)
const tg = id("SELECT id FROM accounts WHERE provider = 'telegram'")
const mail = id("SELECT id FROM accounts WHERE provider = 'email'")
const firstTg = id("SELECT min(id) AS id FROM identities WHERE provider = 'telegram' AND external_id <> '1'")
const owner = id("SELECT id FROM identities WHERE provider = 'telegram' AND external_id = '1'")
const firstMail = id("SELECT min(id) AS id FROM identities WHERE provider = 'email'")
sql.exec("BEGIN")
const chat = sql.prepare(
  "INSERT INTO chats (account_id, external_id, title, kind, participants_count, created_at, updated_at) " +
    "VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id",
)
const groups = Array.from({ length: GROUPS }, (_, n) =>
  Number(chat.get(tg, `g${n}`, `Group ${n}`, "group", 300, at, at)?.id),
)
const dialogs = Array.from({ length: 2_000 }, (_, n) =>
  Number(chat.get(tg, `d${n}`, `Dialog ${n}`, "dialog", 2, at, at)?.id),
)
const member = sql.prepare("INSERT OR IGNORE INTO chat_members (chat_id, identity_id, created_at) VALUES (?, ?, ?)")
for (let n = 0; n < CHAT_PEOPLE; n++) member.run(groups[n % GROUPS] as number, firstTg + n, at)
const message = sql.prepare(
  "INSERT INTO messages (chat_id, account_id, external_id, sender_identity_id, outgoing, sent_at, text, created_at, " +
    "updated_at, source) VALUES (?, ?, ?, ?, ?, ?, 'hi', ?, ?, 'sync')",
)
for (let n = 0; n < MESSAGES; n++)
  message.run(groups[n % GROUPS] as number, tg, `m${n}`, firstTg + ((n * 7) % CHAT_PEOPLE), 0, at + n, at, at)
dialogs.forEach((dialog, n) => {
  message.run(dialog, tg, `di${n}`, firstTg + n, 0, at + n, at, at)
  message.run(dialog, tg, `do${n}`, owner, 1, at + n + 1, at, at)
})
const thread = id(
  "INSERT INTO email_threads (account_id, external_id, created_at, updated_at) VALUES (?, 't', ?, ?) RETURNING id",
  mail,
  at,
  at,
)
const email = sql.prepare(
  "INSERT INTO emails (account_id, email_thread_id, external_id, from_identity_id, outgoing, sent_at, headers, " +
    "created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?)",
)
for (let n = 0; n < EMAILS; n++)
  email.run(
    mail,
    thread,
    `e${n}`,
    firstMail + (n % MAIL_PEOPLE),
    at + n,
    (n % MAIL_PEOPLE) % 3 === 0 ? '{"list-unsubscribe":true}' : "{}",
    at,
    at,
  )
// The search upkeep types every mail; moving a sender onto a bot clears the type of each of its mails.
sql.exec("UPDATE emails SET mail_type = 'newsletter'")
sql.exec("COMMIT")
stamp("chats, messages and mail saved")

// The kinds pass runs the same from `people list`, the people matcher and the search upkeep: the list is the cheapest.
const rounds: Record<string, unknown>[] = []
const measured = async (label: string) => {
  const seen: { rows: number; heldMs: number; caller: string }[] = []
  const unwatch = watchWrites((one: (typeof seen)[number]) => seen.push(one))
  const start = performance.now()
  try {
    await store.people.list({ limit: 10, kind: "all" })
  } finally {
    unwatch()
  }
  const took = performance.now() - start
  const left = Number(sql.prepare("SELECT count(*) AS n FROM persons WHERE kind IS NULL").get()?.n)
  const kinds = seen.filter((one) => one.caller.includes("storeKinds"))
  const longest = kinds.reduce((top, one) => (one.heldMs > top.heldMs ? one : top), { rows: 0, heldMs: 0, caller: "" })
  rounds.push({
    round: label,
    staleLeft: left,
    passSeconds: Math.round(took / 100) / 10,
    kindWrites: kinds.length,
    kindHeldMsTotal: Math.round(kinds.reduce((sum, one) => sum + one.heldMs, 0)),
    longestKindWriteMs: Math.round(longest.heldMs),
    longestKindWriteRows: longest.rows,
  })
  stamp(`${label} done`)
}

await measured("first pass over everyone")
const persons = Number(sql.prepare("SELECT count(*) AS n FROM persons").get()?.n)
const bots = sql
  .prepare(
    "SELECT s.identity_id AS id FROM sender_bot_identities s JOIN sender_bots b ON b.id = s.bot_id " +
      "WHERE b.reason = 'newsletter-only'",
  )
  .all()
  .map((row) => Number(row.id))

await measured("nothing changed")

let sent = 0
const newMail = (from: number[], each: number) => {
  sql.exec("BEGIN")
  for (const sender of from)
    for (let n = 0; n < each; n++)
      email.run(mail, thread, `new${sent++}`, sender, at + EMAILS + sent, '{"list-unsubscribe":true}', at, at)
  sql.exec("UPDATE emails SET mail_type = 'newsletter' WHERE mail_type IS NULL")
  sql.exec("COMMIT")
}
newMail(bots.slice(0, 100), 1)
await measured("new mail from 100 newsletter bots")

// What an import of a new mailbox leaves: new senders, each with a run of list mail.
const IMPORTED = Number(process.env.KINDS_BENCH_IMPORTED ?? 5_000)
for (let from = 0; from < IMPORTED; from += PAGE)
  await store.people.savePeople(
    MAIL,
    Array.from({ length: Math.min(PAGE, IMPORTED - from) }, (_, n) => ({
      id: `list${from + n}@synthetic-list${(from + n) % 300}.com`,
      name: `List Sender ${from + n}`,
    })),
  )
const imported = sql
  .prepare("SELECT id FROM identities WHERE provider = 'email' AND external_id LIKE 'list%'")
  .all()
  .map((row) => Number(row.id))
newMail(imported, 20)
await measured(`import of ${IMPORTED} new list senders, 20 mails each`)

for (const count of STALE) {
  sql
    .prepare("UPDATE persons SET kind = NULL WHERE id IN (SELECT id FROM persons ORDER BY random() LIMIT ?)")
    .run(count)
  await measured(`${count} people stale`)
}
sql.close()
await store.close()
process.stdout.write(
  `${JSON.stringify({ persons, newsletterBots: bots.length, messages: MESSAGES, emails: EMAILS, rounds }, null, 2)}\n`,
)
