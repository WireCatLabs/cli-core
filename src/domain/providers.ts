import { CliError } from "@wirecat/cli-base"
import type { Provider } from "./models.js"
import { REF_KINDS, type RefKindName } from "./references.js"

/** What a search reads; the same names `--only`, `searched` and `skipped` use. */
export const KINDS = ["messages", "mail", "notes", "documents", "meetings", "events", "crm", "tracker", "code"] as const
export type Kind = (typeof KINDS)[number]

export interface ProviderEntry {
  name: Provider
  /** The first of `kinds`: what a build that knows one kind per provider reads. */
  kind: Kind
  /**
   * Every kind its accounts hold, `kind` first: one phone account holds SMS and calls, so an account group naming it
   * once reaches both. Left out, `[kind]`.
   */
  kinds?: readonly Kind[]
  /**
   * Its accounts hold only what an import wrote: no messenger or calendar syncs them, so a records import may write
   * messages and events there. Fixed by the first entry of its name; a later one may not turn it on.
   */
  imported?: boolean
  aliases: readonly string[]
  /** The CLI that wrote the entry (`zm`, `drive`). One CLI may write several providers, so it is not an alias. */
  command?: string
  /** The read command, after `<command> <profile>`, that opens a ref of each kind: `{ chat: "messages list" }`. */
  opens?: Partial<Record<RefKindName, string>>
  /**
   * A tracker whose item ids name one item across every account of the provider, as Linear's do: two sign-ins'
   * copies of an id are one item, and `search all` shows it once.
   */
  globalItemIds?: boolean
}

const MESSENGER_OPENS = { chat: "messages list", message: "messages show", contact: "contacts show" } as const
/** What a CRM CLI's entry gives as `opens`: the read commands `addCrmCommands` mounts. @experimental */
export const CRM_OPENS = { deal: "deals show", lead: "leads show", pipeline: "pipelines show" } as const

/** A tracker's issue, or a comment's issue; a project's ref is refused as another kind. */
const TRACKER_OPENS = { tracker: "issues show" } as const

/** The seed: what cli-core knows before any CLI has written its entry into the store. @experimental */
export const PROVIDERS: readonly ProviderEntry[] = [
  { name: "telegram", kind: "messages", aliases: ["tg"], command: "tg", opens: MESSENGER_OPENS },
  { name: "telegram-bot", kind: "messages", aliases: ["tg-bot"] },
  { name: "max", kind: "messages", aliases: [], command: "max", opens: MESSENGER_OPENS },
  { name: "max-bot", kind: "messages", aliases: [] },
  { name: "whatsapp", kind: "messages", aliases: ["wa"], command: "wa", opens: MESSENGER_OPENS },
  { name: "whatsapp-bot", kind: "messages", aliases: ["wa-bot"] },
  // Seeded: slk writes its entry only when it signs in, so a store filled from a Slack export alone would skip it.
  { name: "slack", kind: "messages", aliases: ["slk"], command: "slk", opens: MESSENGER_OPENS },
  { name: "email", kind: "mail", aliases: [] },
  { name: "notes", kind: "notes", aliases: [] },
  { name: "local", kind: "notes", aliases: [] },
  { name: "obsidian", kind: "notes", aliases: [] },
  { name: "added", kind: "notes", aliases: [] },
  { name: "zoom", kind: "meetings", aliases: [] },
  // Google Meet has no tool of its own: its meetings are gcal's, since every meeting is on the calendar.
  { name: "google-meet", kind: "meetings", aliases: [], command: "gcal" },
  { name: "google-drive", kind: "documents", aliases: [] },
  // Seeded: linear-cli registers no entry, and without one its accounts would count as a messenger's. One sign-in holds
  // the issues and the documents, so the account is a tracker's and a documents account at once.
  {
    name: "linear",
    kind: "tracker",
    kinds: ["tracker", "documents"],
    aliases: [],
    command: "lnr",
    opens: TRACKER_OPENS,
    globalItemIds: true,
  },
  // Seeded as linear is: gthb's issues are the tracker's, its READMEs documents (one folder per repository), its pull
  // requests the code domain's. GitHub's node ids name one object across every account, so two sign-ins' copies of an
  // issue are one item.
  {
    name: "github",
    kind: "tracker",
    kinds: ["tracker", "documents", "code"],
    aliases: ["gthb"],
    command: "gthb",
    opens: { ...TRACKER_OPENS, code: "pulls show" },
    globalItemIds: true,
  },
  // Its meetings come from the notes Telemost mails (`keeper@telemost.yandex.ru`), read by a mail rule.
  { name: "telemost", kind: "meetings", aliases: [] },
  // A phone export's records: its SMS and its calls in the one account the import names.
  { name: "phone", kind: "messages", kinds: ["messages", "events"], aliases: [], imported: true },
  // LinkedIn has no live chat engine: every sync is a full snapshot of the member's data, written as an import is.
  { name: "linkedin", kind: "messages", aliases: [], imported: true },
  // Any other import: a folder of notes, a CRM's export, a script's records, under `import:<what it is>`.
  { name: "import", kind: "documents", kinds: ["documents", "messages", "events"], aliases: [], imported: true },
]

const LABELS: Readonly<Record<string, string>> = {
  telegram: "Telegram",
  "telegram-bot": "Telegram bot",
  max: "MAX",
  "max-bot": "MAX bot",
  whatsapp: "WhatsApp",
  "whatsapp-bot": "WhatsApp bot",
  slack: "Slack",
  "google-drive": "Google Drive",
  "google-meet": "Google Meet",
  added: "added by hand",
  email: "mail",
  telemost: "Telemost",
  linear: "Linear",
  github: "GitHub",
  linkedin: "LinkedIn",
}

/** How a text names a provider to a person: `MAX`, not `max`. */
export const providerLabel = (provider: Provider): string => LABELS[provider] ?? provider

/**
 * A notes folder is an `accounts` row of one of these providers; people call every one `notes`. `obsidian` is a vault,
 * `local` a plain folder (store version 32). `folder` is what they were before, and what Drive's stand-in folders and
 * profile keys saved before that still say.
 * @experimental
 */
export const FOLDER_PROVIDERS = ["local", "obsidian", "folder"] as const
export const isFolderProvider = (provider: string): boolean =>
  (FOLDER_PROVIDERS as readonly string[]).includes(provider)
/** The same test in SQL, over an `accounts` row's `provider` column. */
export const folderProviderSql = (column = "provider"): string =>
  `${column} IN (${FOLDER_PROVIDERS.map((name) => `'${name}'`).join(", ")})`
/** The provider a new folder of this format gets. */
export const folderProviderOf = (format: "obsidian" | "markdown"): "obsidian" | "local" =>
  format === "markdown" ? "local" : "obsidian"
/**
 * Providers whose account holds documents the way a notes folder does: one account per remote principal, its
 * files as `documents` rows. Any registry entry holding `documents` that a sync fills, as its first kind or beside
 * another (Linear's tracker); an import-only one (`import`) keeps its documents beside its other records instead.
 */
export const documentAccountProviders = (): string[] =>
  registry
    .filter((entry) => kindsOfEntry(entry).includes("documents") && entry.imported !== true)
    .map(({ name }) => name)
export const isDocumentAccountProvider = (provider: unknown): boolean =>
  typeof provider === "string" && documentAccountProviders().includes(provider)
/** The documents account providers as a SQL list, for `IN (…)`; names are checked words, so they need no binding. */
export const documentAccountProvidersSql = (): string =>
  documentAccountProviders()
    .map((name) => `'${name}'`)
    .join(", ") || "NULL"
/**
 * What the owner adds by hand (`saveAddedSource`): one account, `owner`. Neither a folder nor a documents account, so no
 * folder can be bound to it and no sync deletes a source whose file is gone.
 * @experimental
 */
export const ADDED_PROVIDER = "added"
/** @experimental */
export const ADDED_ACCOUNT = "owner"
/** Documents `d` outside the added sources: a folder file joined to one would delete it when the file goes. */
export const notAdded = `d.account_id NOT IN (SELECT id FROM accounts WHERE provider = '${ADDED_PROVIDER}')`
/** A folder, a documents account or the added sources, in SQL over an `accounts` row's `provider` column. */
export const filesAccountSql = (column = "provider"): string =>
  `${column} IN (${[...FOLDER_PROVIDERS, ...documentAccountProviders(), ADDED_PROVIDER].map((name) => `'${name}'`).join(", ")})`
/** Notes written in memo have no account row; this is their account. */
export const INTERNAL_NOTES = "internal"

/** The reason a search gives for an account whose provider no entry names. @experimental */
export const UNKNOWN_PROVIDER = "unknown provider — run its CLI once"

const WORD = /^[a-z0-9][a-z0-9_-]*$/

const invalid = (message: string): never => {
  throw new CliError("validation_error", message)
}

const wordOf = (value: unknown, what: string): string =>
  typeof value === "string" && WORD.test(value)
    ? value
    : invalid(`${what} is lowercase letters, digits, - and _ — not ${JSON.stringify(value)}`)

const OPEN_KINDS = new Set<string>(REF_KINDS.map(({ type }) => type).filter((type) => type !== "entity"))
const COMMAND_WORDS = /^[a-z0-9][a-z0-9_-]*( [a-z0-9][a-z0-9_-]*)*$/

/** A kind this build does not know is dropped, not refused: a newer CLI may open kinds added after this release. */
const opensOf = (value: unknown, named: string): Partial<Record<RefKindName, string>> => {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return invalid(`provider ${named}'s opens maps a kind of reference to a command`)
  const known = Object.entries(value).filter(([kind]) => OPEN_KINDS.has(kind))
  for (const [kind, command] of known)
    if (typeof command !== "string" || !COMMAND_WORDS.test(command))
      invalid(`provider ${named} opens a ${kind} with command words, not ${JSON.stringify(command)}`)
  return Object.fromEntries(known)
}

/** An entry as a CLI or the store gives it, checked: anything else is a `validation_error`. */
export const providerEntryOf = (value: unknown): ProviderEntry => {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return invalid("a provider entry is an object")
  const { name, kind, kinds, aliases = [], command, opens, imported, globalItemIds } = value as Record<string, unknown>
  const named = wordOf(name, "a provider's name")
  const isKindWord = (one: unknown): one is Kind =>
    typeof one === "string" && (KINDS as readonly string[]).includes(one)
  const given = kinds === undefined ? [kind] : Array.isArray(kinds) && kinds.length > 0 ? kinds : [undefined]
  for (const one of given)
    if (!isKindWord(one)) invalid(`provider ${named}'s kind is one of ${KINDS.join(", ")} — not ${JSON.stringify(one)}`)
  const list = [...new Set(given as Kind[])]
  if (kind !== undefined && kind !== list[0]) invalid(`provider ${named}'s kind is the first of its kinds`)
  if (!Array.isArray(aliases)) invalid(`provider ${named}'s aliases are a list`)
  if (imported !== undefined && typeof imported !== "boolean") invalid(`provider ${named}'s imported is true or false`)
  if (globalItemIds !== undefined && typeof globalItemIds !== "boolean")
    invalid(`provider ${named}'s globalItemIds is true or false`)
  return {
    name: named,
    kind: list[0] as Kind,
    ...(list.length > 1 ? { kinds: list } : {}),
    ...(imported === true ? { imported: true } : {}),
    aliases: [...new Set((aliases as unknown[]).map((alias) => wordOf(alias, `an alias of ${named}`)))],
    ...(command === undefined ? {} : { command: wordOf(command, `the command of ${named}`) }),
    ...(opens === undefined ? {} : { opens: opensOf(opens, named) }),
    ...(globalItemIds === true ? { globalItemIds: true } : {}),
  }
}

export const kindsOfEntry = (entry: Pick<ProviderEntry, "kind" | "kinds">): readonly Kind[] =>
  entry.kinds ?? [entry.kind]

const describe = (entry: ProviderEntry) =>
  `${entry.name} (${kindsOfEntry(entry).join(", ")}${entry.command ? `, from ${entry.command}` : ""})`

/** Both lists, the known one's order first: an older build writes the first kind only, and drops none. */
export const unitedKinds = (known: readonly Kind[], entry: readonly Kind[]): readonly Kind[] => [
  ...new Set([...known, ...entry]),
]

const wordsOf = ({ name, aliases }: ProviderEntry) => [name, ...aliases]

/** `entry` joined to `known`: the same name keeps one entry with both entries' aliases; a clash is an error. */
const joined = (known: readonly ProviderEntry[], entry: ProviderEntry): ProviderEntry[] => {
  const same = known.find(({ name }) => name === entry.name)
  const kinds = same ? unitedKinds(kindsOfEntry(same), kindsOfEntry(entry)) : kindsOfEntry(entry)
  if (same && same.kind !== entry.kind)
    invalid(`two provider entries disagree on the kind: ${describe(same)} and ${describe(entry)}`)
  // A messenger's entry turned import-only would let an import write into its chats.
  if (same && entry.imported === true && same.imported !== true)
    invalid(`provider ${entry.name} is synced, so an entry cannot make it import-only`)
  const merged: ProviderEntry = same
    ? {
        ...same,
        ...(kinds.length > 1 ? { kinds } : {}),
        aliases: [...new Set([...same.aliases, ...entry.aliases])],
        ...(entry.command ? { command: entry.command } : {}),
        ...(entry.opens ? { opens: { ...same.opens, ...entry.opens } } : {}),
        ...(entry.globalItemIds ? { globalItemIds: true } : {}),
      }
    : entry
  const others = known.filter((one) => one !== same)
  for (const word of wordsOf(merged)) {
    const owner = others.find((one) => wordsOf(one).includes(word))
    if (owner) invalid(`"${word}" names two providers: ${describe(owner)} and ${describe(merged)}`)
  }
  return same ? known.map((one) => (one === same ? merged : one)) : [...known, merged]
}

let registry: readonly ProviderEntry[] = PROVIDERS

/**
 * The built-ins and the entries the store or the CLI running gave; what `kindOf` and `providerNamed` read.
 * @experimental
 */
export const providers = (): readonly ProviderEntry[] => registry

/**
 * Replaces the entries beyond the built-ins. Opening the store calls it with the stored entries; a test or a CLI
 * with no store may call it too. Two entries that disagree on a kind, or one word naming two providers, throw.
 * @experimental
 */
export const useProviders = (entries: readonly ProviderEntry[]): void => {
  registry = entries.map(providerEntryOf).reduce(joined, PROVIDERS)
}

/**
 * Like `useProviders`, but an entry that clashes is left out instead of failing: what the store holds was written
 * by CLIs of other versions, and one stale entry must not stop the store opening. Answers the entries left out.
 */
export const useStoredProviders = (entries: readonly unknown[]): unknown[] => {
  const left: unknown[] = []
  registry = entries.reduce<readonly ProviderEntry[]>((known, entry) => {
    try {
      return joined(known, providerEntryOf(entry))
    } catch (error) {
      if (!(error instanceof CliError)) throw error
      left.push(entry)
      return known
    }
  }, PROVIDERS)
  return left
}

/** Adds one entry to those in use, strictly: a clash throws and leaves the registry as it was. */
export const addProvider = (entry: ProviderEntry): void => {
  registry = joined(registry, providerEntryOf(entry))
}

/** @experimental */
export const isKind = (word: string): word is Kind => (KINDS as readonly string[]).includes(word.toLowerCase())

/** The registry's provider a name or alias stands for. */
export const providerNamed = (word: string): ProviderEntry | undefined => {
  const wanted = word.toLowerCase()
  return registry.find((entry) => wordsOf(entry).includes(wanted))
}

/**
 * The kind of a provider the registry knows; `undefined` for one no entry names, which a search skips.
 * @experimental
 */
export const kindIn = (provider: Provider): Kind | undefined =>
  isFolderProvider(provider) ? "notes" : registry.find(({ name }) => name === provider)?.kind

/**
 * Every kind a provider's accounts hold, its `kind` first; empty for one no entry names. An import-only provider's
 * accounts hold documents too: a records import writes them beside its calls and SMS.
 * @experimental
 */
export const kindsIn = (provider: Provider): readonly Kind[] => {
  if (isFolderProvider(provider)) return ["notes"]
  const entry = registry.find(({ name }) => name === provider)
  if (!entry) return []
  return entry.imported ? unitedKinds(kindsOfEntry(entry), ["documents"]) : kindsOfEntry(entry)
}

/**
 * Whether an entry may carry `imported`, beside one stored before (`held`): never for a built-in a sync writes, only
 * as the first entry of its name, and never dropped once given. Answers the flag to store.
 */
export const importedOf = (entry: ProviderEntry, held: ProviderEntry | undefined): boolean => {
  const builtIn = PROVIDERS.find(({ name }) => name === entry.name)
  if (builtIn) {
    if (entry.imported === true && builtIn.imported !== true)
      invalid(`provider ${entry.name} is synced, so an entry cannot make it import-only`)
    return builtIn.imported === true
  }
  if (held === undefined) return entry.imported === true
  if (entry.imported === true && held.imported !== true)
    invalid(`provider ${entry.name} was registered without imported: an entry cannot make it import-only later`)
  return held.imported === true
}

/** Whether a tracker's item ids name one item across all its accounts, so their copies are one item. */
export const hasGlobalItemIds = (provider: Provider): boolean =>
  registry.find(({ name }) => name === provider)?.globalItemIds === true

/** Whether a provider's accounts hold only what imports wrote: the one place a records import writes messages and events. */
export const isImportedProvider = (provider: Provider): boolean =>
  registry.find(({ name }) => name === provider)?.imported === true

/**
 * A documents account that holds another kind too, as Linear's holds a tracker's copy: listed and grouped under its
 * own key for that kind, and as `notes:<id>` for its documents.
 */
export const alsoListedByKey = (provider: Provider): boolean =>
  isDocumentAccountProvider(provider) && kindsIn(provider).some((kind) => kind !== "documents")

/** Whether a provider's accounts hold `kind`: what a search lane picks its accounts by. @experimental */
export const holdsKind = (provider: Provider, kind: Kind): boolean => kindsIn(provider).includes(kind)

/** `holdsKind`, with a provider no entry names counted as a messenger, as `kindOf` counts it. */
export const holdsKindOf = (provider: Provider, kind: Kind): boolean =>
  kindIn(provider) === undefined ? kind === "messages" : holdsKind(provider, kind)

/**
 * A provider the registry does not list counts as a messenger here; a search asks `kindIn` and skips it.
 * @experimental
 */
export const kindOf = (provider: Provider): Kind => kindIn(provider) ?? "messages"
