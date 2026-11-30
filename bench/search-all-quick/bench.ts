// p50 and p95 of `search all` while a user types (Desktop's Ctrl+K), on a seeded synthetic store.
//
//   pnpm bench:search-all-quick [-- --reps 20 --wcat none --mode 'quick:{"quick":true}:--quick']
//
// Two layers: cli-core's `searchAll` from this checkout's dist/, called the way wcat calls it, and the wcat program
// as Desktop runs it (one process per query). Three store states: read-only on a store with 1,000 rows written after
// the last index upkeep, writable on a fresh copy of that store, and writable once the queue is drained. Cold runs push
// the store out of the OS file cache first with posix_fadvise(DONTNEED) through `dd iflag=nocache`, which needs no
// root; the code and Node stay cached. Everything lives under $SEARCH_BENCH_DIR (default $TMPDIR/search-all-quick):
// a throwaway HOME, an empty state folder (so no meaning model), D-Bus off. No real account or store is opened.
import { execFileSync, spawn, spawnSync } from "node:child_process"
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { cpus, tmpdir, totalmem } from "node:os"
import { join, relative, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { createInterface } from "node:readline"
import { parseArgs } from "node:util"

const DATA_VERSION = 1
const SEED = 42
const BASE_SIZES = {
  chats: 100,
  messages: 100_000,
  mail: 20_000,
  notes: 1_000,
  documents: 2_000,
  events: 3_000,
  meetings: 200,
  meetingRows: 30,
  issues: 1_000,
  deals: 500,
}
const PENDING = { messages: 400, mail: 300, documents: 200, events: 100 }
const LIMIT = 20
const WCAT_QUERIES = { start3: 10, infix3: 5, word: 5, len1: 2, len2: 3 }

const { values: args } = parseArgs({
  options: {
    reps: { type: "string", default: "20" },
    "wcat-reps": { type: "string", default: "5" },
    wcat: { type: "string" },
    "wcat-version": { type: "string", default: "3.2.0" },
    mode: { type: "string", multiple: true, default: [] },
    cold: { type: "boolean", default: true },
    rebuild: { type: "boolean", default: false },
    scale: { type: "string", default: "1" },
    out: { type: "string" },
  },
  allowNegative: true,
})
const SCALE = Number(args.scale)
const SIZES = Object.fromEntries(
  Object.entries(BASE_SIZES).map(([kind, n]) => [kind, kind === "chats" || kind === "meetingRows" ? n : Math.ceil(n * SCALE)]),
) as typeof BASE_SIZES

const ROOT = resolve(import.meta.dirname, "../..")
const DIST = join(ROOT, "dist")
const WORK = resolve(process.env.SEARCH_BENCH_DIR ?? join(process.env.TMPDIR ?? tmpdir(), "search-all-quick"))
const HOME = join(WORK, "home")
const TEMPLATE = join(WORK, `store-v${DATA_VERSION}-seed${SEED}${SCALE === 1 ? "" : `-scale${SCALE}`}.db`)
const WORK_COPY = join(WORK, "work.db")
const RO_FILE = join(WORK, "read-only-file.db")
const inside = (path: string) => !relative(WORK, path).startsWith("..")
for (const path of [TEMPLATE, WORK_COPY, RO_FILE]) if (!inside(path)) throw new Error(`refusing a store outside ${WORK}`)

const { PATH, TMPDIR } = process.env
const isolated = (store: string): NodeJS.ProcessEnv => ({
  PATH,
  TMPDIR,
  HOME,
  XDG_CONFIG_HOME: join(HOME, ".config"),
  XDG_DATA_HOME: join(HOME, ".local/share"),
  XDG_STATE_HOME: join(HOME, ".local/state"),
  XDG_CACHE_HOME: join(HOME, ".cache"),
  WIRECAT_STATE_DIR: join(WORK, "state"),
  MESSAGING_STORE: store,
  DBUS_SESSION_BUS_ADDRESS: "disabled:",
  NO_COLOR: "1",
})
mkdirSync(join(WORK, "state"), { recursive: true })
mkdirSync(HOME, { recursive: true })
for (const key of Object.keys(process.env)) delete process.env[key]
Object.assign(process.env, isolated(TEMPLATE))

const dist = (path: string) => import(join(DIST, path))
const { openStore } = await dist("store/store.js")
const { searchAll } = await dist("services/search-all.js")
const { searchStore } = await dist("services/messages-archive-search.js")
const { refreshMeetingIndex } = await dist("services/meeting-hit-search.js")
const { sampleMeeting } = await dist("meetings/testing/index.js")
const { syncTracker } = await dist("tracker/index.js")
const { exampleTrackerRows, fakeTrackerSource } = await dist("tracker/testing/index.js")

// --- data -----------------------------------------------------------------------------------------------------------

const mulberry32 = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
const rand = mulberry32(SEED)
const int = (n: number) => Math.floor(rand() * n)
const pick = <T>(list: readonly T[]): T => list[int(list.length)] as T
const words = (line: string) => line.split(" ")

const COMMON = {
  en: words(
    "invoice payment meeting flight hotel train budget report dinner coffee doctor holiday contract passport visa bank rent flat school office project release deploy server account market value power energy transfer order delivery customer support ticket design review planning summary update backup storage network router battery charger camera garden kitchen weather museum quarter payroll ledger",
  ),
  es: words(
    "factura pago reunión vuelo hotel tren presupuesto informe cena café médico vacaciones contrato pasaporte banco alquiler piso colegio oficina proyecto entrega cliente soporte diseño revisión resumen copia cocina jardín tiempo museo ayuntamiento empadronamiento extranjería solicitud",
  ),
  ru: words(
    "счёт оплата встреча перелёт гостиница поезд бюджет отчёт ужин кофе врач отпуск договор паспорт виза банк аренда квартира школа офис проект релиз сервер клиент поддержка заявка дизайн обзор план итоги сеть кухня погода музей ёлка справка доставка",
  ),
}
const NAMES = words(
  "Anastasia Valentina Sebastian Konstantin Margarita Alejandro Ekaterina Fernando Gabriela Maximilian Анастасия Валентина Константин Маргарита Екатерина Александр",
)
const PARTS = words(
  "Asic Miner Value Batch Report Cloud Sync Data Export Token Ledger Payroll Invoice Vector Index Quarter Budget Pixel Render Stream Vault Signal Market Harbor Falcon",
)
const SYLLABLES = {
  en: { c: words("b c d f g h k l m n p r s t v w th sh ch st"), v: words("a e i o u y ea oo"), end: words("n s r t l") },
  es: { c: words("b c d f g l m n p r s t v z ch ll ñ rr qu"), v: words("a e i o u á é í ó"), end: words("s n r l") },
  ru: { c: words("б в г д ж з к л м н п р с т ф х ц ч ш щ"), v: words("а е и о у ы я ю э ё"), end: words("й ть ся ов ами") },
}
const LANGS = ["en", "es", "ru"] as const
type Lang = (typeof LANGS)[number]
const syllableWord = (lang: Lang) => {
  const s = SYLLABLES[lang]
  let word = ""
  for (let i = 2 + int(3); i > 0; i--) word += pick(s.c) + pick(s.v)
  return word + (rand() < 0.4 ? pick(s.end) : "")
}
const RARE = Object.fromEntries(LANGS.map((lang) => [lang, Array.from({ length: 7_000 }, () => syllableWord(lang))]))
const camel = () => Array.from({ length: 2 + int(2) }, () => pick(PARTS)).join("")

const sentence = (lang: Lang, min: number, spread: number) =>
  Array.from({ length: min + int(spread) }, () => {
    const roll = rand()
    return roll < 0.6 ? pick(COMMON[lang]) : roll < 0.65 ? pick(NAMES) : pick(RARE[lang] as string[])
  }).join(" ")
const title = (lang: Lang) => (rand() < 0.3 ? `${camel()} ${pick(COMMON[lang])}` : sentence(lang, 3, 4))

const DAY = 86_400_000
const START = Date.UTC(2025, 0, 1)
const SPAN = 700 * DAY
const timeOf = (i: number, n: number) => START + Math.floor((i / n) * SPAN)
const MEMO = { provider: "notes", account: "internal" }
const TELEGRAM = { provider: "telegram", account: "100" }

const message = (chatId: string, id: number, at: number, lang: Lang) => ({
  id: String(id),
  chatId,
  senderId: String(700 + (id % 7)),
  senderName: pick(NAMES),
  timestamp: new Date(at).toISOString(),
  editedAt: null,
  text: sentence(lang, 6, 9),
  outgoing: id % 5 === 0,
  attachments: [],
  replyTo: null,
  forwardedFrom: null,
  reactions: null,
})

type Store = {
  close(): Promise<void>
  accounts: any
  chats: any
  messages: any
  mail: any
  notes: any
  calendar: any
  meetings: any
  deals: any
  searchIndex: any
}

const addMessages = async (store: Store, from: number, count: number, total: number) => {
  for (let chat = 0; chat < SIZES.chats; chat++) {
    const lang = LANGS[chat % 3] as Lang
    const batch = []
    for (let i = from + chat; i < from + count; i += SIZES.chats)
      batch.push(message(String(chat + 1), i + 1, timeOf(i, total), lang))
    if (batch.length) await store.messages.saveMessages(TELEGRAM, String(chat + 1), batch, { via: "history" })
  }
}

const addMail = async (store: Store, accountId: number, from: number, count: number, total: number) => {
  for (let i = from; i < from + count; i++) {
    const lang = LANGS[i % 3] as Lang
    const subject = i === 7 ? "AsicMinerValue export" : title(lang)
    await store.mail.saveThread({
      accountId,
      externalId: `thread-${i}`,
      subject,
      emails: [
        {
          externalId: `<m${i}@example.com>`,
          subject,
          from: { address: `sender${i % 50}@example.com`, name: pick(NAMES) },
          sentAt: timeOf(i, total),
          bodyText: sentence(lang, 20, 40),
        },
      ],
      now: timeOf(i, total),
    })
  }
}

const addDocuments = async (store: Store, folderId: string, from: number, count: number) => {
  for (let i = from; i < from + count; i++) {
    const lang = LANGS[i % 3] as Lang
    await store.notes.saveFileNote({
      folderId,
      path: `docs/${i}.md`,
      title: i === 3 ? "AsicMinerValue" : title(lang),
      text: sentence(lang, 40, 120),
    })
  }
}

const entry = (i: number, total: number) => ({
  externalId: `event-${i}`,
  kind: "single",
  status: "confirmed",
  title: title(LANGS[i % 3] as Lang),
  description: sentence(LANGS[i % 3] as Lang, 5, 15),
  startsAt: timeOf(i, total),
  endsAt: timeOf(i, total) + 3_600_000,
})

const meeting = (accountId: number, i: number) => {
  const lang = LANGS[i % 3] as Lang
  const sample = sampleMeeting()
  sample.meeting.accountId = accountId
  sample.meeting.externalId = `meeting-${i}`
  sample.meeting.title = title(lang)
  sample.meeting.startedAt = timeOf(i, SIZES.meetings)
  sample.meeting.endedAt = sample.meeting.startedAt + 3_600_000
  if (sample.meeting.series) sample.meeting.series.externalId = `series-${i % 40}`
  const [transcript] = sample.transcripts
  const [row] = transcript.rows
  transcript.contentHash = `hash-${i}`
  transcript.rows = Array.from({ length: SIZES.meetingRows }, (_, position) => ({
    ...row,
    position,
    startMs: position * 10_000,
    endMs: position * 10_000 + 9_000,
    text: sentence(lang, 8, 20),
  }))
  sample.chat[0].externalId = `chat-${i}`
  return sample
}

const issues = () => {
  const rows = exampleTrackerRows()
  const [one] = rows.issue
  rows.issue = Array.from({ length: SIZES.issues }, (_, i) => ({
    ...one,
    externalId: `issue-${i}`,
    key: `ENG-${i + 1}`,
    title: title(LANGS[i % 3] as Lang),
    description: sentence(LANGS[i % 3] as Lang, 10, 30),
    updatedAt: timeOf(i, SIZES.issues),
  }))
  rows.comment = []
  return rows
}

const build = async () => {
  const file = join(WORK, "build.db")
  rmSync(file, { force: true })
  rmSync(`${file}-wal`, { force: true })
  rmSync(`${file}-shm`, { force: true })
  const started = Date.now()
  const store: Store = await openStore({ path: file })
  await store.accounts.saveAccount(TELEGRAM, { name: "bench" })
  await store.chats.saveChats(
    TELEGRAM,
    Array.from({ length: SIZES.chats }, (_, i) => ({
      id: String(i + 1),
      title: `${pick(NAMES)} ${title(LANGS[i % 3] as Lang)}`,
      kind: i % 4 === 0 ? "private" : "group",
      unreadCount: 0,
      lastMessageAt: null,
      participantsCount: 3,
    })),
  )
  const total = { messages: SIZES.messages + PENDING.messages, mail: SIZES.mail + PENDING.mail }
  await addMessages(store, 0, SIZES.messages, total.messages)
  const mailId = await store.accounts.saveAccount({ provider: "email", account: "bench" }, { name: "bench mail" })
  await addMail(store, mailId, 0, SIZES.mail, total.mail)
  for (let i = 0; i < SIZES.notes; i++) await store.notes.addNote({ text: sentence(LANGS[i % 3] as Lang, 10, 40) })
  const folder = await store.notes.addFolder({ name: "bench folder" })
  await addDocuments(store, folder.id, 0, SIZES.documents)
  await store.accounts.registerProvider({ name: "google-calendar", kind: "events", aliases: [], command: "gcal" })
  const calendarAccount = await store.accounts.saveAccount(
    { provider: "google-calendar", account: "bench" },
    { name: null },
  )
  const [calendar] = await store.calendar.saveCalendars(
    calendarAccount,
    [{ externalId: "primary", title: "Work", timezone: "UTC", accessRole: "owner", primary: true, syncByDefault: true }],
    1,
  )
  const events = SIZES.events + PENDING.events
  await store.calendar.saveEntries(
    calendar.id,
    Array.from({ length: SIZES.events }, (_, i) => entry(i, events)),
    1,
  )
  const meetingAccount = await store.accounts.saveAccount({ provider: "zoom", account: "bench" }, { name: "bench" })
  for (let i = 0; i < SIZES.meetings; i++) await store.meetings.saveMeeting(meeting(meetingAccount, i))
  await refreshMeetingIndex(store.meetings, meetingAccount)
  await syncTracker(fakeTrackerSource({ rows: issues(), pageSize: 500 }), store, { provider: "linear", account: "bench" }, {
    now: START + SPAN,
  })
  await store.deals.addPipeline({ name: "Sales", stages: ["Lead", "Offer"], by: "owner" })
  for (let i = 0; i < SIZES.deals; i++)
    await store.deals.add({ by: "owner", title: title(LANGS[i % 3] as Lang), stage: i % 2 ? "Lead" : "Offer" })
  for (;;) {
    const filled = await store.searchIndex.fillSearchIndex({})
    if (!filled.normalized && !filled.indexed && !filled.terms) break
  }
  await store.searchIndex.fillStems({})
  await store.searchIndex.upkeep()
  await addMessages(store, SIZES.messages, PENDING.messages, total.messages)
  await addMail(store, mailId, SIZES.mail, PENDING.mail, total.mail)
  await addDocuments(store, folder.id, SIZES.documents, PENDING.documents)
  await store.calendar.saveEntries(
    calendar.id,
    Array.from({ length: PENDING.events }, (_, i) => entry(SIZES.events + i, events)),
    2,
  )
  // These rows stand for what a sync wrote past its upkeep budget, so the close must not index them as it would.
  Reflect.set(store.searchIndex, "upkeep", async () => ({ done: false }))
  await store.close()
  const db = new DatabaseSync(file)
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)")
  db.close()
  renameSync(file, TEMPLATE)
  rmSync(`${file}-wal`, { force: true })
  rmSync(`${file}-shm`, { force: true })
  console.error(`built ${TEMPLATE} in ${((Date.now() - started) / 1000).toFixed(0)} s`)
}

// --- queries --------------------------------------------------------------------------------------------------------

const lower = (word: string) => word.toLocaleLowerCase()
const shuffled = <T>(list: T[]) => {
  const out = [...list]
  for (let i = out.length - 1; i > 0; i--) {
    const j = int(i + 1)
    ;[out[i], out[j]] = [out[j] as T, out[i] as T]
  }
  return out
}
const unique = (list: string[]) => [...new Set(list)]
const named = [...NAMES, ...PARTS, ...LANGS.flatMap((lang) => COMMON[lang])].filter((word) => word.length >= 5)
const QUERIES = {
  start3: shuffled(unique(named.map((word) => lower(word).slice(0, 3)))).slice(0, 50),
  infix3: shuffled(unique([...PARTS, ...NAMES].filter((w) => w.length >= 5).map((w) => lower(w).slice(1, 4)))).slice(
    0,
    20,
  ),
  word: shuffled(unique(named.map(lower))).slice(0, 20),
  len1: words("a m s к в"),
  len2: words("an va se ma in ко до пр re co"),
}
type Group = keyof typeof QUERIES

// --- measuring ------------------------------------------------------------------------------------------------------

interface Mode {
  name: string
  request: Record<string, unknown>
  flags: string[]
}
const MODES: Mode[] = [
  { name: "default", request: {}, flags: [] },
  { name: "--exact", request: { exact: true }, flags: ["--exact"] },
  ...(args.mode as string[]).map((spec) => {
    // name:{request JSON}:flags — the JSON holds colons of its own, so the name ends at the first and the flags start
    // after the last.
    const name = spec.slice(0, spec.indexOf(":"))
    const flags = spec.slice(spec.lastIndexOf(":") + 1)
    const request = spec.slice(name.length + 1, spec.length - flags.length - 1)
    return { name, request: JSON.parse(request || "{}"), flags: flags.split(" ").filter(Boolean) }
  }),
]

const messenger = { app: { command: "tg" }, hintCommand: "wcat" }
async function search(store: Store, text: string, request: Record<string, unknown>) {
  return searchAll(
    store,
    MEMO,
    { text, limit: LIMIT, env: process.env, meetingScopes: ["personal", "work"], ...request },
    messenger,
    (query: unknown) => searchStore(store, MEMO, query, messenger),
  )
}

const evict = (file: string) => {
  for (const path of [file, `${file}-wal`, `${file}-shm`])
    if (existsSync(path)) execFileSync("dd", [`if=${path}`, "iflag=nocache", "count=0", "status=none"])
}
const cachedBytes = (file: string) => Number(execFileSync("fincore", ["-b", "-n", "-o", "RES", file]).toString().trim())
const freshCopy = (to: string) => {
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${to}${suffix}`, { force: true })
  copyFileSync(TEMPLATE, to)
  const fd = openSync(to, "r+")
  fsyncSync(fd)
  closeSync(fd)
}

type State = "read-only" | "writable, 1,000 pending" | "writable, drained"
interface Sample {
  open: number
  search: number
  total: number
  hits: number
  kinds?: Record<string, number>
  error?: string
}
type Key = { layer: string; group: Group; mode: string; state: State; cache: "warm" | "cold" }
const results = new Map<string, { key: Key; samples: Sample[]; firstNotes?: unknown }>()
const record = (key: Key, sample: Sample, notes?: unknown) => {
  const id = JSON.stringify(key)
  const row = results.get(id) ?? { key, samples: [] }
  row.samples.push(sample)
  if (row.firstNotes === undefined && notes !== undefined) row.firstNotes = notes
  results.set(id, row)
}

const kindsOf = (items: { kind: string }[]) =>
  items.reduce<Record<string, number>>((kinds, { kind }) => ({ ...kinds, [kind]: (kinds[kind] ?? 0) + 1 }), {})

const coreSample = async (file: string, readOnly: boolean, text: string, mode: Mode): Promise<[Sample, unknown]> => {
  const t0 = performance.now()
  const store: Store = await openStore({ path: file, readOnly })
  const t1 = performance.now()
  try {
    const found = await search(store, text, mode.request)
    const t2 = performance.now()
    return [
      { open: t1 - t0, search: t2 - t1, total: t2 - t0, hits: found.items.length, kinds: kindsOf(found.items) },
      { searched: found.searched, skipped: found.skipped, missing: found.missing },
    ]
  } catch (error) {
    const t2 = performance.now()
    const reason = (error as { code?: string; message?: string }).message ?? String(error)
    return [{ open: t1 - t0, search: t2 - t1, total: t2 - t0, hits: 0, error: reason.slice(0, 160) }, undefined]
  } finally {
    await store.close()
  }
}

const progress = (() => {
  let last = Date.now()
  let done = 0
  return (label: string) => {
    done++
    if (Date.now() - last > 10_000) {
      console.error(`${new Date().toISOString().slice(11, 19)} ${done} runs, at ${label}`)
      last = Date.now()
    }
  }
})()

const runCore = async (reps: number) => {
  const all = Object.entries(QUERIES) as [Group, string[]][]
  const each = async (state: State, cache: "warm" | "cold", times: number, prepare: () => string, readOnly: boolean) => {
    for (const mode of MODES)
      for (const [group, queries] of all)
        for (let round = 0; round < times; round++)
          for (const text of queries) {
            const file = prepare()
            if (cache === "cold") evict(file)
            const [sample, notes] = await coreSample(file, readOnly, text, mode)
            record({ layer: "cli-core", group, mode: mode.name, state, cache }, sample, notes)
            progress(`cli-core ${state} ${cache} ${mode.name} ${group}`)
          }
  }
  const template = () => TEMPLATE
  const copy = () => (freshCopy(WORK_COPY), WORK_COPY)
  for (const text of QUERIES.start3.slice(0, 5)) for (const mode of MODES) await coreSample(TEMPLATE, true, text, mode)
  await each("read-only", "warm", reps, template, true)
  if (args.cold) await each("read-only", "cold", 1, template, true)
  await each("writable, 1,000 pending", "warm", 1, copy, false)
  if (args.cold) await each("writable, 1,000 pending", "cold", 1, copy, false)
  freshCopy(WORK_COPY)
  const drained: Store = await openStore({ path: WORK_COPY })
  await drained.searchIndex.upkeep()
  await drained.close()
  for (const mode of MODES) for (const queries of Object.values(QUERIES)) for (const text of queries) await coreSample(WORK_COPY, false, text, mode)
  await each("writable, drained", "warm", reps, () => WORK_COPY, false)
  if (args.cold) await each("writable, drained", "cold", 1, () => WORK_COPY, false)
}

const wcatEntry = () => {
  if (args.wcat) return resolve(args.wcat)
  const dir = join(WORK, `wcat-${args["wcat-version"]}`)
  const entry = join(dir, "node_modules/@wirecat/wirecat/dist/bin/wcat-wirecat.js")
  if (!existsSync(entry)) {
    mkdirSync(dir, { recursive: true })
    const manifest = { name: "wcat-bench", private: true, dependencies: { "@wirecat/wirecat": args["wcat-version"] } }
    writeFileSync(join(dir, "package.json"), JSON.stringify(manifest))
    execFileSync("pnpm", ["install", "--ignore-scripts", "--silent"], { cwd: dir, stdio: "inherit" })
  }
  return entry
}

const versionOf = (entry: string, pkg: "wirecat" | "cli-core") => {
  const wirecat = realpathSync(resolve(entry, "../../.."))
  const root = pkg === "wirecat" ? wirecat : resolve(wirecat, "../cli-core")
  return JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version as string
}

const wcatSample = (entry: string, file: string, text: string, mode: Mode): [Sample, unknown] => {
  const t0 = performance.now()
  const run = spawnSync(
    process.execPath,
    [entry, "search", "all", "--limit", String(LIMIT), "--no-record", "--json", ...mode.flags, "--", text],
    { env: isolated(file), encoding: "utf8", maxBuffer: 64 * 2 ** 20 },
  )
  const total = performance.now() - t0
  try {
    const answer = JSON.parse(run.stdout || run.stderr.trim().split("\n")[0] || "")
    if (answer.error) return [{ open: 0, search: total, total, hits: 0, error: answer.error.reason ?? answer.error.code }, undefined]
    return [{ open: 0, search: total, total, hits: answer.items.length, kinds: kindsOf(answer.items) }, { missing: answer.missing }]
  } catch {
    return [{ open: 0, search: total, total, hits: 0, error: (run.stderr || "no JSON").slice(0, 160) }, undefined]
  }
}

const runWcat = (entry: string, reps: number) => {
  const all = (Object.entries(QUERIES) as [Group, string[]][]).map(([group, queries]) => [group, queries.slice(0, WCAT_QUERIES[group])] as const)
  const each = (state: State, cache: "warm" | "cold", times: number, prepare: () => string) => {
    for (const mode of MODES)
      for (const [group, queries] of all)
        for (let round = 0; round < times; round++)
          for (const text of queries) {
            const file = prepare()
            if (cache === "cold") evict(file)
            const [sample, notes] = wcatSample(entry, file, text, mode)
            record({ layer: "wcat", group, mode: mode.name, state, cache }, sample, notes)
            progress(`wcat ${state} ${cache} ${mode.name} ${group}`)
          }
  }
  // A file wcat may not write: wcat 3.3.0 and older refuse it with store.not-writable.
  rmSync(RO_FILE, { force: true })
  copyFileSync(TEMPLATE, RO_FILE)
  chmodSync(RO_FILE, 0o444)
  each("read-only", "warm", 1, () => RO_FILE)
  const copy = () => (freshCopy(WORK_COPY), WORK_COPY)
  each("writable, 1,000 pending", "warm", 1, copy)
  if (args.cold) each("writable, 1,000 pending", "cold", 1, copy)
  freshCopy(WORK_COPY)
  // A wcat whose search never writes builds the index with store migrate; an older one refuses it and its searches do.
  spawnSync(process.execPath, [entry, "store", "migrate", "--json"], { env: isolated(WORK_COPY), encoding: "utf8" })
  for (const mode of MODES) for (const [, queries] of all) for (const text of queries) wcatSample(entry, WORK_COPY, text, mode)
  each("writable, drained", "warm", reps, () => WORK_COPY)
  if (args.cold) each("writable, drained", "cold", 1, () => WORK_COPY)
}

/**
 * The same queries sent to one `wcat commands --serve` that stays running, as WireCat Desktop keeps two: no process
 * start and no module load per query, only the request line and the answer.
 */
const runServe = async (entry: string, reps: number) => {
  freshCopy(WORK_COPY)
  spawnSync(process.execPath, [entry, "store", "migrate", "--json"], { env: isolated(WORK_COPY), encoding: "utf8" })
  const child = spawn(process.execPath, [entry, "commands", "--serve"], {
    env: isolated(WORK_COPY),
    stdio: ["pipe", "pipe", "ignore"],
  })
  const answers = new Map<number, (answer: { code: number; stdout: string }) => void>()
  let ready: (() => void) | undefined
  const started = new Promise<void>((resolve) => {
    ready = resolve
  })
  createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line) as { ready?: boolean; id?: number; code: number; stdout: string }
    if (message.ready) ready?.()
    else if (message.id !== undefined) answers.get(message.id)?.(message)
  })
  await started
  let next = 0
  const ask = (argv: string[]) =>
    new Promise<{ code: number; stdout: string }>((resolve) => {
      const id = ++next
      answers.set(id, resolve)
      child.stdin.write(`${JSON.stringify({ id, argv })}\n`)
    })
  const all = (Object.entries(QUERIES) as [Group, string[]][]).map(([group, queries]) => [group, queries.slice(0, WCAT_QUERIES[group])] as const)
  for (const mode of MODES)
    for (const [group, queries] of all)
      for (let round = 0; round <= reps; round++)
        for (const text of queries) {
          const t0 = performance.now()
          const answer = await ask(["search", "all", "--limit", String(LIMIT), "--no-record", "--json", ...mode.flags, "--", text])
          const total = performance.now() - t0
          // The first round warms the process's caches for the query, as the first keystrokes do.
          if (round === 0) continue
          let sample: Sample
          try {
            const body = JSON.parse(answer.stdout)
            sample = body.error
              ? { open: 0, search: total, total, hits: 0, error: body.error.reason ?? body.error.code }
              : { open: 0, search: total, total, hits: body.items.length, kinds: kindsOf(body.items) }
          } catch {
            sample = { open: 0, search: total, total, hits: 0, error: `exit ${answer.code}, no JSON` }
          }
          record({ layer: "wcat serve", group, mode: mode.name, state: "writable, drained", cache: "warm" }, sample)
          progress(`wcat serve ${mode.name} ${group}`)
        }
  child.stdin.end()
  await new Promise((resolve) => child.on("exit", resolve))
}

// --- report ---------------------------------------------------------------------------------------------------------

const pct = (values: number[], p: number) => {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] ?? Number.NaN
}
const ms = (value: number) => (value >= 100 ? value.toFixed(0) : value.toFixed(1))

const counts = (file: string) => {
  const db = new DatabaseSync(file, { readOnly: true })
  const count = (table: string) => (db.prepare(`SELECT count(*) AS n FROM "${table}"`).get() as { n: number }).n
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map(
    ({ name }) => name,
  )
  const pending = Object.fromEntries(
    tables.filter((name) => /pending/.test(name)).map((name) => [name, count(name)]).filter(([, n]) => (n as number) > 0),
  )
  const rows = Object.fromEntries(
    ["messages", "chats", "email_threads", "emails", "notes", "documents", "calendar_entries", "meetings", "meeting_transcript_rows", "tracker_items", "deals"]
      .filter((name) => tables.includes(name))
      .map((name) => [name, count(name)]),
  )
  const sqlite = (db.prepare("SELECT sqlite_version() AS v").get() as { v: string }).v
  db.close()
  return { rows, pending, sqlite }
}

const git = (...command: string[]) => execFileSync("git", ["-C", ROOT, ...command]).toString().trim()

const report = (environment: Record<string, unknown>) => {
  const rows = [...results.values()]
  const states: State[] = ["read-only", "writable, 1,000 pending", "writable, drained"]
  const lines: string[] = []
  const columns = states.flatMap((state) => (["warm", "cold"] as const).map((cache) => ({ state, cache })))
  const titles: Record<string, string> = {
    "cli-core": "cli-core",
    wcat: "wcat, a cold spawn per query",
    "wcat serve": "wcat commands --serve, a warm process",
  }
  for (const layer of ["cli-core", "wcat", "wcat serve"]) {
    const mine = rows.filter(({ key }) => key.layer === layer)
    if (!mine.length) continue
    lines.push(`### ${titles[layer]}: total ms p50 / p95, (median hits of ${LIMIT})`, "")
    lines.push(`| queries | mode | ${columns.map(({ state, cache }) => `${state}, ${cache}`).join(" | ")} |`)
    lines.push(`| --- | --- | ${columns.map(() => "---").join(" | ")} |`)
    for (const mode of MODES)
      for (const group of Object.keys(QUERIES) as Group[]) {
        const cells = columns.map(({ state, cache }) => {
          const row = mine.find(({ key }) => key.group === group && key.mode === mode.name && key.state === state && key.cache === cache)
          if (!row) return "—"
          const failed = row.samples.filter(({ error }) => error)
          if (failed.length === row.samples.length) return `fails: ${failed[0]?.error}`
          const ok = row.samples.filter(({ error }) => !error)
          const totals = ok.map(({ total }) => total)
          const hits = pct(ok.map(({ hits }) => hits), 50)
          return `${ms(pct(totals, 50))} / ${ms(pct(totals, 95))} (${hits})${failed.length ? `, ${failed.length} failed` : ""}`
        })
        const count = layer === "cli-core" ? QUERIES[group].length : WCAT_QUERIES[group]
        lines.push(`| ${group} (${count}) | ${mode.name} | ${cells.join(" | ")} |`)
      }
    lines.push("")
  }
  const warm = rows.filter(({ key }) => key.layer === "cli-core" && key.state === "read-only" && key.cache === "warm")
  if (warm.length) {
    lines.push("### cli-core, read-only, warm: hits by kind, summed over one round of each group's queries", "")
    lines.push("| queries | mode | hits by kind |", "| --- | --- | --- |")
    for (const mode of MODES)
      for (const group of Object.keys(QUERIES) as Group[]) {
        const row = warm.find(({ key }) => key.group === group && key.mode === mode.name)
        const kinds: Record<string, number> = {}
        for (const sample of row?.samples.slice(0, QUERIES[group].length) ?? [])
          for (const [kind, n] of Object.entries(sample.kinds ?? {})) kinds[kind] = (kinds[kind] ?? 0) + n
        const text = Object.entries(kinds).sort(([, a], [, b]) => b - a).map(([kind, n]) => `${kind} ${n}`).join(", ")
        lines.push(`| ${group} (${QUERIES[group].length}) | ${mode.name} | ${text || "none"} |`)
      }
    lines.push("")
  }
  const core = rows.filter(({ key }) => key.layer === "cli-core")
  if (core.length) {
    lines.push("### cli-core: store open against search, ms p50 / p95, all queries", "")
    lines.push("| state, cache | open | search |", "| --- | --- | --- |")
    for (const { state, cache } of columns) {
      const samples = core.filter(({ key }) => key.state === state && key.cache === cache).flatMap(({ samples }) => samples)
      if (!samples.length) continue
      const open = samples.map((s) => s.open)
      const searched = samples.map((s) => s.search)
      lines.push(`| ${state}, ${cache} | ${ms(pct(open, 50))} / ${ms(pct(open, 95))} | ${ms(pct(searched, 50))} / ${ms(pct(searched, 95))} |`)
    }
    lines.push("")
  }
  const markdown = [
    `## search all quick bench, ${environment.date}`,
    "",
    "```json",
    JSON.stringify(environment, null, 2),
    "```",
    "",
    ...lines,
  ].join("\n")
  return { markdown, rows: rows.map(({ key, samples, firstNotes }) => ({ ...key, firstNotes, samples })) }
}

// --- main -----------------------------------------------------------------------------------------------------------

if (args.rebuild || !existsSync(TEMPLATE)) await build()
const store = counts(TEMPLATE)
const commit = git("rev-parse", "--short=9", "HEAD")
const dirty = git("status", "--porcelain", "--", "src").length > 0
evict(TEMPLATE)
const evicted = cachedBytes(TEMPLATE)
const environment: Record<string, unknown> = {
  date: new Date().toISOString(),
  cli_core: { commit, dirty_src: dirty, version: JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version },
  node: process.version,
  sqlite: store.sqlite,
  cpu: cpus()[0]?.model,
  cores: cpus().length,
  ram_gb: Math.round(totalmem() / 2 ** 30),
  store: {
    file: TEMPLATE,
    data_version: DATA_VERSION,
    seed: SEED,
    scale: SCALE,
    mb: Math.round(statSync(TEMPLATE).size / 2 ** 20),
    rows: store.rows,
    pending: store.pending,
  },
  cold: args.cold ? { method: "dd iflag=nocache count=0 (posix_fadvise DONTNEED) on the store file", cached_bytes_after: evicted } : "off",
  limit: LIMIT,
  reps: Number(args.reps),
  modes: MODES,
  queries: QUERIES,
}
const started = Date.now()
await runCore(Number(args.reps))
if (args.wcat !== "none") {
  const entry = wcatEntry()
  environment.wcat = {
    entry,
    version: versionOf(entry, "wirecat"),
    cli_core: versionOf(entry, "cli-core"),
    reps: Number(args["wcat-reps"]),
    queries: WCAT_QUERIES,
  }
  runWcat(entry, Number(args["wcat-reps"]))
  await runServe(entry, Number(args["wcat-reps"]))
}
environment.minutes = Math.round((Date.now() - started) / 60_000)
const out = resolve(args.out ?? join(WORK, "results", `${environment.date as string}`.slice(0, 19).replace(/:/g, "") + `-${commit}`))
mkdirSync(out, { recursive: true })
const { markdown, rows } = report(environment)
writeFileSync(join(out, "results.md"), `${markdown}\n`)
writeFileSync(join(out, "results.json"), `${JSON.stringify({ environment, rows }, null, 1)}\n`)
for (const file of [WORK_COPY, RO_FILE]) for (const suffix of ["", "-wal", "-shm"]) rmSync(`${file}${suffix}`, { force: true })
console.log(markdown)
console.error(`wrote ${out}`)
