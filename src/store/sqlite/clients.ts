import { readFileSync } from "node:fs"
import type { CacheDatabase } from "../driver.js"

export const CLIENTS_SETTING = "clients"

/** A CLI that opened the store for writing: what it is and the newest store schema it speaks. */
export interface StoreClient {
  command: string
  version: string
  core: string
  speaks: number
  seenAt: number
}

const coreVersion = (() => {
  try {
    const manifest = JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8"))
    return typeof manifest.version === "string" ? manifest.version : "unknown"
  } catch {
    return "unknown"
  }
})()

const clientOf = (value: unknown): StoreClient | undefined => {
  if (typeof value !== "object" || value === null) return undefined
  const { command, version, core, speaks, seenAt } = value as Record<string, unknown>
  return typeof command === "string" &&
    typeof version === "string" &&
    typeof core === "string" &&
    Number.isSafeInteger(speaks) &&
    Number.isSafeInteger(seenAt)
    ? { command, version, core, speaks: speaks as number, seenAt: seenAt as number }
    : undefined
}

// A store built from a test's own migrations may have no settings table.
const hasSettings = (database: CacheDatabase) =>
  database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'store_settings'").get() !== undefined

/** Readable from any schema: `store_settings` is in the initial migration. */
export const storeClients = (database: CacheDatabase): StoreClient[] => {
  if (!hasSettings(database)) return []
  const row = database.prepare("SELECT value FROM store_settings WHERE key = ?").get(CLIENTS_SETTING)
  if (!row) return []
  try {
    const value = JSON.parse(String(row.value)) as unknown
    return Array.isArray(value) ? value.flatMap((one) => clientOf(one) ?? []) : []
  } catch {
    return []
  }
}

/** `storeKey`: the name an earlier version recorded this CLI under, when its typed word changed; its entry is replaced. */
type Client = { command: string; storeKey?: string | undefined; version: string; speaks: number }

const isSelf = (
  one: StoreClient,
  { command, storeKey }: { command?: string | undefined; storeKey?: string | undefined },
) => one.command === command || (storeKey !== undefined && one.command === storeKey)

/** Whether `recordClient` would write nothing: the CLI's version, cli-core and schema are unchanged within a day. */
export const clientRecorded = (
  database: CacheDatabase,
  { command, storeKey, version, speaks }: Client,
  now: number,
): boolean => {
  if (!hasSettings(database)) return true
  const clients = storeClients(database)
  if (storeKey !== undefined && storeKey !== command && clients.some((one) => one.command === storeKey)) return false
  const same = clients.find((one) => one.command === command)
  return (
    same !== undefined &&
    same.version === version &&
    same.core === coreVersion &&
    same.speaks === speaks &&
    now - same.seenAt < 86_400_000
  )
}

/** Writes only when the CLI's version, cli-core or schema changed, or a day passed: every run calls it. */
export const recordClient = (database: CacheDatabase, client: Client, now: number): void => {
  if (clientRecorded(database, client, now)) return
  const { command, version, speaks } = client
  const stored = storeClients(database)
  const entry: StoreClient = { command, version, core: coreVersion, speaks, seenAt: now }
  database
    .prepare("INSERT OR REPLACE INTO store_settings (key, value, at) VALUES (?, ?, ?)")
    .run(CLIENTS_SETTING, JSON.stringify([...stored.filter((one) => !isSelf(one, client)), entry]), now)
}

const upgradeOf = (clients: readonly StoreClient[]) => clients.map(({ command }) => `\`${command} upgrade\``).join(", ")

/** The sentence an upgrade that raised the store's minimum prints: who can no longer open it, and what to run. */
export const lockedOutNotice = (
  clients: readonly StoreClient[],
  {
    command,
    storeKey,
    schema,
    minCompatible,
  }: { command?: string; storeKey?: string; schema: number; minCompatible: number },
): string | undefined =>
  lockout(clients, { command, storeKey, minCompatible }, `the store moved to schema ${schema}`, "can no longer")

/** The same sentence before the migration, from a check that does not migrate. */
export const lockoutAhead = (
  clients: readonly StoreClient[],
  {
    command,
    storeKey,
    schema,
    minCompatible,
  }: { command?: string; storeKey?: string; schema: number; minCompatible: number },
): string | undefined =>
  lockout(
    clients,
    { command, storeKey, minCompatible },
    `migrating the store to schema ${schema} raises its minimum`,
    "will not",
  )

const lockout = (
  clients: readonly StoreClient[],
  {
    command,
    storeKey,
    minCompatible,
  }: { command?: string | undefined; storeKey?: string | undefined; minCompatible: number },
  lead: string,
  cannot: string,
): string | undefined => {
  const others = clients.filter((one) => !isSelf(one, { command, storeKey }))
  const behind = others.filter(({ speaks }) => speaks < minCompatible)
  const named = behind.map(({ command, version }) => `${command} ${version}`).join(", ")
  if (behind.length) return `${lead}; ${named} ${cannot} open it until upgraded — run ${upgradeOf(behind)}`
  // A CLI that has not opened the store since clients were recorded is unknown here, but may still be behind.
  if (!others.length)
    return `${lead}; every other WireCat CLI that uses it needs a version that speaks it — run \`<cli> upgrade\` for each`
  return undefined
}

/** Added to a refusal: this tool's own command, and the CLI that moved the store, so the owner knows what to run. */
export const refusalAdvice = (clients: readonly StoreClient[], command: string | undefined, schema: number) => {
  const mover = clients
    .filter(({ speaks, command: other }) => speaks >= schema && other !== command)
    .sort((a, b) => b.seenAt - a.seenAt)[0]
  const own = command ? `run \`${command} upgrade\`` : "upgrade this tool"
  return mover ? `${own} (${mover.command} ${mover.version} moved the store to schema ${schema})` : own
}
