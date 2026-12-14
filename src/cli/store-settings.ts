import { existsSync } from "node:fs"
import { CliError } from "@wirecat/cli-base"
import { DEFAULT_PHONE_COUNTRIES, parsePhoneCountries } from "../domain/phones.js"
import {
  DEFAULT_TASK_CATEGORIES,
  type TaskCategory,
  taskCategoryValue,
  unlistedNote,
  withTaskCategory,
} from "../domain/task-categories.js"
import { engineMissingError, ensureEngine } from "../engines/install.js"
import type { AppIdentity } from "../ports/app.js"
import { typedCommand } from "../runs/scope.js"
import { ACCOUNT_GROUPS_SETTING, type AccountGroups, groupMembers, groupName } from "../search/account-list.js"
import { NOT_GROUP_NAMES } from "../search/groups.js"
import { DEFAULT_STEMMERS, parseStemmers, type Stemmers } from "../search/stem.js"
import { COMPACT_SETTING, readCompactMode, writeCompactMode } from "../store/compact.js"
import { openCache } from "../store/open.js"
import { storePath } from "../store/path.js"
import {
  applyTaskCategoryEdits,
  editsFrom,
  readSharedSection,
  readTaskCategoryEdits,
  sharedConfigPath,
  writeTaskCategoryEdits,
} from "../store/shared-config.js"
import {
  accountGroupsOf,
  buildVectorCopies,
  CRM_FILE_LIMITS,
  crmSettingsOf,
  DEFAULT_AGENT_CLOSE,
  DEFAULT_FIRST_PASS_PER_CHAT,
  DEFAULT_OWNER_LANGUAGES,
  firstPassPerChatOf,
  openSqlite,
  openStore,
  parseCrmSetting,
  parseCrmSettingValue,
  parseOwnerLanguages,
  saveCrmSetting,
  savedAgentClose,
  savedFirstPassPerChat,
  savedOwnerLanguages,
  savedPhoneCountries,
  savedStemmers,
  savedTaskCategories,
  saveOwnerLanguages,
  saveStorePhoneCountries,
  stemmersOrigin,
} from "../store/store.js"
import {
  LANCE_PIN,
  lanceRoot,
  lanceUnsupported,
  readVectorBackend,
  VECTOR_BACKEND_SETTING,
  writeVectorBackend,
} from "../store/vector-backend.js"
import { LONG_TIMEOUT_SECTION, longTimeoutPath, readLongTimeout, writeLongTimeout } from "./long-timeout.js"

const SCRIPTS: Record<string, keyof Stemmers> = {
  "search_stemmers.cyrillic": "cyrillic",
  "search_stemmers.latin": "latin",
}

const OWNER_LANGUAGES = "owner_languages"
const PHONE_COUNTRIES = "phone_countries"
const TASK_CATEGORIES = "task_categories"
const CATEGORY_PREFIX = `${TASK_CATEGORIES}.`
const AGENT_CLOSE = "task_agent_close"
const AGENT_CLOSE_MIN = "task_agent_close_min"
const FIRST_PASS = "task_first_pass_per_chat"

/** Settings of the store file, not of a profile: the store is one file for every profile, tg and MAX. @experimental */
export const STORE_SETTINGS = [
  ...Object.keys(SCRIPTS),
  OWNER_LANGUAGES,
  PHONE_COUNTRIES,
  `${CATEGORY_PREFIX}<name>`,
  AGENT_CLOSE,
  AGENT_CLOSE_MIN,
  FIRST_PASS,
]

const GROUP_PREFIX = `${ACCOUNT_GROUPS_SETTING}.`
/**
 * A CRM account's: whether what it reports is a relationship or waits for review, what its company types mean, whose
 * deals and leads its sync copies, which stages open a task, whether activities and tasks are read, and the limits
 * of downloading its files.
 */
const CRM_SETTINGS = [
  "links",
  "company-types",
  "scope",
  "unassigned",
  "self",
  "stage-tasks",
  "activities",
  "owner-link",
  ...Object.keys(CRM_FILE_LIMITS).map((name) => `files.${name}`),
].map((name) => `crm.<provider>:<account>.${name}`)

/**
 * The store settings a CLI offers. Phone countries, task rules and account groups belong to messages; a CLI that is
 * not a messenger would change them for tg and MAX without reading them itself.
 */
export const storeSettingsOf = (app: Pick<AppIdentity, "messenger">): string[] =>
  app.messenger === false
    ? [
        ...Object.keys(SCRIPTS),
        OWNER_LANGUAGES,
        LONG_TIMEOUT_SECTION,
        VECTOR_BACKEND_SETTING,
        COMPACT_SETTING,
        ...CRM_SETTINGS,
      ]
    : [
        ...STORE_SETTINGS,
        LONG_TIMEOUT_SECTION,
        VECTOR_BACKEND_SETTING,
        COMPACT_SETTING,
        `${GROUP_PREFIX}<name>`,
        ...CRM_SETTINGS,
      ]

export const offersStoreSetting = (app: Pick<AppIdentity, "messenger">, setting: string): boolean =>
  app.messenger !== false ||
  setting in SCRIPTS ||
  setting === OWNER_LANGUAGES ||
  setting === LONG_TIMEOUT_SECTION ||
  setting === VECTOR_BACKEND_SETTING ||
  setting === COMPACT_SETTING ||
  parseCrmSetting(setting) !== undefined

/**
 * Whose deals a CRM copy holds, what opens the owner's tasks and whether clients' activities are copied: the owner's
 * to set; an agent's run is stopped from changing them by mistake.
 */
export const isOwnerOnlyStoreSetting = (setting: string): boolean => {
  // An agent would lift the bound its own long runs get.
  if (setting === LONG_TIMEOUT_SECTION) return true
  // A 90–140 MB download and a second copy of every vector on disk.
  if (setting === VECTOR_BACKEND_SETTING) return true
  // Minutes of the store closed at night, and a copy the size of the store on disk.
  if (setting === COMPACT_SETTING) return true
  const name = parseCrmSetting(setting)?.name
  return (
    name === "scope" ||
    name === "self" ||
    name === "unassigned" ||
    name === "stage-tasks" ||
    name === "activities" ||
    // Who the owner is: an agent must not make a colleague's deals the owner's, or the owner's someone else's.
    name === "owner-link" ||
    // An agent must not lift the limits on what it may download.
    name?.startsWith("files.") === true
  )
}

/** @experimental */
export const isStoreSetting = (setting: string): boolean =>
  setting in SCRIPTS ||
  setting === OWNER_LANGUAGES ||
  setting === PHONE_COUNTRIES ||
  setting === TASK_CATEGORIES ||
  setting.startsWith(CATEGORY_PREFIX) ||
  setting === AGENT_CLOSE ||
  setting === AGENT_CLOSE_MIN ||
  setting === FIRST_PASS ||
  setting === LONG_TIMEOUT_SECTION ||
  setting === VECTOR_BACKEND_SETTING ||
  setting === COMPACT_SETTING ||
  setting.startsWith(GROUP_PREFIX) ||
  parseCrmSetting(setting) !== undefined

/** @experimental */
export const changeStoreSetting = async (
  app: AppIdentity,
  env: NodeJS.ProcessEnv,
  setting: string,
  value: string | undefined,
  progress: (line: string) => void = () => {},
) => {
  if (setting === VECTOR_BACKEND_SETTING) return changeVectorBackend(app, env, value, progress)
  if (setting === COMPACT_SETTING) {
    const file = sharedConfigPath(storePath(env), env)
    const mode = writeCompactMode(file, value?.trim())
    return {
      result: { file, scope: "shared", setting, value: mode },
      note:
        mode === "off"
          ? "every CLI on this computer — serve no longer compacts the store; `store compact` still does when asked"
          : "every CLI on this computer — a running serve compacts the store at most once a week, between 2:00 and " +
            "5:00, when it has 20% free pages or grew a quarter since, the copy fits and nothing else has it open",
    }
  }
  if (setting.startsWith(GROUP_PREFIX)) return changeGroup(app, env, setting, value)
  if (parseCrmSetting(setting)) return changeCrm(env, setting, value)
  if (setting === OWNER_LANGUAGES) return changeOwnerLanguages(env, value)
  if (setting === PHONE_COUNTRIES) return changePhoneCountries(app, env, value)
  if (setting === TASK_CATEGORIES || setting.startsWith(CATEGORY_PREFIX))
    return changeCategory(app, env, setting, value)
  if (setting === AGENT_CLOSE || setting === AGENT_CLOSE_MIN) return changeAgentClose(env, setting, value)
  if (setting === FIRST_PASS) return changeFirstPass(app, env, value)
  if (setting === LONG_TIMEOUT_SECTION) {
    writeLongTimeout(env, value?.trim())
    return {
      result: { file: longTimeoutPath(env), scope: "shared", setting, value: value?.trim() ?? null },
      note:
        "every CLI on this computer — the limit of a long command (a sync, hearing voice messages) at a terminal, " +
        `and for an agent that does not wait on its answer; ${value === undefined ? "each kind's own default again" : "--timeout still wins"}`,
    }
  }
  const script = SCRIPTS[setting] as keyof Stemmers
  const store = await openStore({ env })
  try {
    const current = (await store.searchIndex.stemmers()) ?? DEFAULT_STEMMERS
    const next = parseStemmers({ ...current, [script]: value ?? DEFAULT_STEMMERS[script] })
    await store.searchIndex.saveStemmers(next)
    return {
      result: { store: storePath(env), scope: "store", setting, value: next[script] },
      note: "store-wide — every profile, tg and MAX",
      reindex: true,
    }
  } finally {
    await store.close()
  }
}

/**
 * `lancedb` installs LanceDB into the WireCat data folder and builds its copy of every vector now, with progress;
 * `sqlite` (or unset) stops keeping the copy in step. Either way searches work throughout: the SQLite index answers
 * whenever the copy cannot.
 */
const changeVectorBackend = async (
  app: AppIdentity,
  env: NodeJS.ProcessEnv,
  value: string | undefined,
  progress: (line: string) => void,
) => {
  const file = sharedConfigPath(storePath(env), env)
  const wanted = value?.trim()
  if (wanted === "lancedb") {
    const unsupported = lanceUnsupported()
    if (unsupported) throw new CliError("validation_error", unsupported, { reason: "vectors.backend-unsupported" })
    const state = await ensureEngine(LANCE_PIN, {
      retry: typedCommand(app.command, `config set ${VECTOR_BACKEND_SETTING} lancedb`),
      env,
      progress,
    })
    if (state.status !== "ready") throw engineMissingError(state)
  }
  const backend = writeVectorBackend(file, wanted)
  const models = await buildVectorCopies({ env, command: app.command, progress })
  return {
    result: {
      file,
      scope: "shared",
      setting: VECTOR_BACKEND_SETTING,
      value: backend,
      folder: lanceRoot(storePath(env)),
      models,
    },
    note:
      backend === "lancedb"
        ? "every CLI on this computer — search by meaning reads the LanceDB copy beside the store, and the SQLite " +
          "index whenever the copy is behind, missing or broken"
        : `every CLI on this computer — search by meaning reads the SQLite index; ${lanceRoot(storePath(env))} is ` +
          "no longer kept in step, and may be deleted",
  }
}

const changeOwnerLanguages = async (env: NodeJS.ProcessEnv, value: string | undefined) => {
  const languages = value === undefined ? undefined : parseOwnerLanguages(value)
  await (await openStore({ env })).close()
  const database = await openCache(storePath(env))
  try {
    saveOwnerLanguages(database, languages, Date.now())
  } finally {
    database.close()
  }
  return {
    result: {
      store: storePath(env),
      scope: "store",
      setting: OWNER_LANGUAGES,
      value: (languages ?? DEFAULT_OWNER_LANGUAGES).join(","),
    },
    note:
      "store-wide — what every WireCat tool writes for the owner is in the first language; " +
      "a title quoted in the others stays as written",
  }
}

const changePhoneCountries = async (app: AppIdentity, env: NodeJS.ProcessEnv, value: string | undefined) => {
  const countries = value === undefined ? undefined : parsePhoneCountries(value)
  // Opened as a store first, so a new or older file gets its tables before the setting is written.
  await (await openStore({ env })).close()
  const database = await openCache(storePath(env))
  try {
    saveStorePhoneCountries(database, countries, Date.now())
  } finally {
    database.close()
  }
  return {
    result: {
      store: storePath(env),
      scope: "store",
      setting: PHONE_COUNTRIES,
      value: (countries ?? DEFAULT_PHONE_COUNTRIES).join(","),
    },
    note:
      "store-wide — a number written without + is read in these countries, the first that fits; numbers already " +
      `found keep their old reading until \`${typedCommand(app.command, "mentions rebuild phone")}\``,
    rebuild: true,
  }
}

/** Category edits live in the shared config file; a list an older build saved in the store moves there first. */
const changeCategory = async (app: AppIdentity, env: NodeJS.ProcessEnv, setting: string, value: string | undefined) => {
  const store = await openStore({ env })
  const file = sharedConfigPath(storePath(env), env)
  try {
    const legacy = await store.tasks.savedCategories()
    const edits = { ...(legacy ? editsFrom(legacy) : {}), ...readTaskCategoryEdits(file) }
    if (setting === TASK_CATEGORIES) {
      if (value !== undefined)
        throw new CliError(
          "validation_error",
          `set one category at a time: config set ${CATEGORY_PREFIX}<name> "<meaning> | <words>"; ` +
            `config unset ${TASK_CATEGORIES} goes back to the default list`,
        )
      writeTaskCategoryEdits(file, undefined)
      if (legacy) await store.tasks.saveCategories(undefined)
      const unlisted = unlistedNote(await store.tasks.unlistedCategories(), app.command)
      return {
        result: {
          store: storePath(env),
          file,
          scope: "shared",
          setting,
          value: DEFAULT_TASK_CATEGORIES.map(({ name }) => name),
        },
        note: [
          `the default task categories again (${TASK_CATEGORIES} removed from ${file}); tasks keep the category they have`,
          ...unlisted,
        ].join("\n"),
      }
    }
    const name = setting.slice(CATEGORY_PREFIX.length).trim().toLowerCase()
    const next = withTaskCategory(await store.tasks.categories(), name, value)
    const set = next.find((one) => one.name === name)
    if (set) edits[name] = taskCategoryValue(set)
    else if (DEFAULT_TASK_CATEGORIES.some((one) => one.name === name)) edits[name] = null
    else delete edits[name]
    writeTaskCategoryEdits(file, edits)
    if (legacy) await store.tasks.saveCategories(undefined)
    const unlisted = unlistedNote(await store.tasks.unlistedCategories(), app.command)
    return {
      result: { store: storePath(env), file, scope: "shared", setting, value: set ? taskCategoryValue(set) : null },
      note: [
        `saved in ${file} — rules, tasks add and tasks update in tg, MAX and wcat take categories from it; ` +
          "tasks keep the category they have",
        ...unlisted,
      ].join("\n"),
    }
  } finally {
    await store.close()
  }
}

const changeFirstPass = async (app: AppIdentity, env: NodeJS.ProcessEnv, value: string | undefined) => {
  const n = value === undefined ? null : firstPassPerChatOf(value, FIRST_PASS)
  const store = await openStore({ env })
  try {
    await store.tasks.saveFirstPassPerChat(n)
    const now = await store.tasks.firstPassPerChat()
    return {
      result: { store: storePath(env), scope: "store", setting: FIRST_PASS, value: now },
      note:
        `store-wide — an account's first sync opens at most ${now} task(s) per chat from history; later syncs read ` +
        `only new messages. \`${typedCommand(app.command, "tasks scan <chat>")}\` builds tasks from a chat's history when asked`,
    }
  } finally {
    await store.close()
  }
}

const changeAgentClose = async (env: NodeJS.ProcessEnv, setting: string, value: string | undefined) => {
  const typed = value?.trim().toLowerCase()
  let change: { allowed?: boolean | null; min?: number | null }
  if (setting === AGENT_CLOSE) {
    if (typed !== undefined && typed !== "on" && typed !== "off")
      throw new CliError("validation_error", `${AGENT_CLOSE} takes on or off — not "${value}"`)
    change = { allowed: typed === undefined ? null : typed === "on" }
  } else {
    const min = typed === undefined ? null : Number(typed)
    if (min !== null && (typed === "" || !Number.isFinite(min) || min < 0 || min > 1))
      throw new CliError("validation_error", `${AGENT_CLOSE_MIN} takes a number from 0 to 1 — not "${value}"`)
    change = { min }
  }
  const store = await openStore({ env })
  try {
    await store.tasks.saveAgentClose(change)
    const now = await store.tasks.agentClose()
    return {
      result: {
        store: storePath(env),
        scope: "store",
        setting,
        value: setting === AGENT_CLOSE ? (now.allowed ? "on" : "off") : now.min,
      },
      note:
        "store-wide — an agent's tasks close in tg, MAX and wcat closes the task when agent closes are on and its " +
        `certainty is at least ${now.min}; otherwise the close waits on the owner. Agent closes are ${now.allowed ? "on" : "off"}`,
    }
  } finally {
    await store.close()
  }
}

const changeGroup = async (app: AppIdentity, env: NodeJS.ProcessEnv, setting: string, value: string | undefined) => {
  const name = groupName(setting.slice(GROUP_PREFIX.length))
  if (value !== undefined && NOT_GROUP_NAMES.has(name.toLowerCase()))
    throw new CliError("validation_error", `"${name}" cannot name a group — --source ${name} already means something`)
  const members = value === undefined ? undefined : groupMembers(value)
  const store = await openStore({ env })
  try {
    await store.accounts.saveAccountGroup(name, members)
    return {
      result: { store: storePath(env), scope: "store", setting, value: members ?? null },
      note:
        `store-wide — \`--source group:${name}\` searches these accounts from every app; ` +
        `a profile is found once its app has saved something (\`${typedCommand(app.command, "config show")}\`)`,
    }
  } finally {
    await store.close()
  }
}

const crmValueText = (value: unknown): string =>
  typeof value === "string"
    ? value
    : Array.isArray(value)
      ? value.join(",")
      : Object.values(value as object).some((one) => typeof one === "object")
        ? JSON.stringify(value)
        : Object.entries(value as Record<string, string>)
            .map(([type, meaning]) => `${type}=${meaning}`)
            .join(",")

const CRM_DEFAULTS = {
  links: "reported",
  "company-types": {},
  scope: "mine",
  unassigned: [],
  self: "",
  "stage-tasks": {},
  activities: "off",
  "owner-link": "on",
  ...Object.fromEntries(Object.entries(CRM_FILE_LIMITS).map(([name, range]) => [`files.${name}`, range.default])),
} as Record<NonNullable<ReturnType<typeof parseCrmSetting>>["name"], unknown>

const crmNote = (name: keyof typeof CRM_DEFAULTS, now: unknown): string => {
  if (name.startsWith("files."))
    return `store-wide — files sync and files download of that account keep to it from the next run`
  if (name === "links")
    return `store-wide — the next sync of that account writes what it reports as ${
      now === "review" ? "proposals for the owner to review" : "reported relationships"
    }; relationships already stored stay`
  if (name === "company-types")
    return "store-wide — a company of a mapped type becomes a customer, supplier or partner of the own company"
  if (name === "scope")
    return now === "all"
      ? "store-wide — the next sync of that account copies every deal and lead, listing them all again"
      : "store-wide — the next sync of that account copies only the deals and leads of the unassigned users, or " +
          "of the sign-in's own user while that list is empty, and marks the others deleted here; contacts and " +
          "companies stay whole"
  if (name === "unassigned")
    return (
      "store-wide — with scope mine, the next sync copies only these users' deals and leads, in place of the " +
      "sign-in's own user's (add your own id to keep yours), and marks the others deleted here"
    )
  if (name === "activities")
    return now === "on"
      ? "store-wide — the next sync also reads the activities and tasks on the deals and leads it keeps, from the " +
          "last 90 days on its first run; `deals show` lists them"
      : "store-wide — no activity or task is read; those already stored stay"
  if (name === "owner-link")
    return now === "on"
      ? "store-wide — the next sync links the CRM user it signs in as to you, so your deals' contacts are yours"
      : "store-wide — no sync links the CRM user it signs in as to you; a link made before stays until you unlink it"
  if (name === "stage-tasks")
    return Object.keys(now as object).length === 0
      ? "store-wide — no stage opens a task"
      : "store-wide — from now on, each sync opens a local task for every deal or lead that moved into one of these " +
          "stages since the last sync; moves made before the rules were first set open none"
  return "store-wide — the next sync gives the account's copy to its sign-in's user, and narrows it to that user's deals"
}

const changeCrm = async (env: NodeJS.ProcessEnv, setting: string, value: string | undefined) => {
  const { name } = parseCrmSetting(setting) as NonNullable<ReturnType<typeof parseCrmSetting>>
  const parsed = value === undefined ? undefined : parseCrmSettingValue(name, value)
  await (await openStore({ env })).close()
  const database = await openCache(storePath(env))
  try {
    saveCrmSetting(database, setting, parsed, Date.now())
  } finally {
    database.close()
  }
  const now = parsed ?? CRM_DEFAULTS[name]
  return {
    result: { store: storePath(env), scope: "store", setting, value: crmValueText(now) },
    note: crmNote(name, now),
  }
}

/** Each category as `config show` lists it, and where it comes from: the shared file, an older store's list, the default. */
const categoryRows = (saved: readonly TaskCategory[] | undefined, file: string) => {
  let edits: ReturnType<typeof readTaskCategoryEdits>
  try {
    edits = readTaskCategoryEdits(file)
  } catch (error) {
    return [
      {
        setting: TASK_CATEGORIES,
        value: null,
        from: `${file} unreadable: ${(error as Error).message}`,
        scope: "shared",
      },
    ]
  }
  const base = saved ?? DEFAULT_TASK_CATEGORIES
  const list = edits ? applyTaskCategoryEdits(base, edits, file) : base
  return list.map((category) => ({
    setting: `${CATEGORY_PREFIX}${category.name}`,
    value: taskCategoryValue(category),
    from: edits && category.name in edits ? file : saved ? "store" : "default",
    scope: "shared",
  }))
}

const vectorBackendRow = (env: NodeJS.ProcessEnv) => {
  const file = sharedConfigPath(storePath(env), env)
  try {
    const saved = readSharedSection(file, VECTOR_BACKEND_SETTING)
    return {
      setting: VECTOR_BACKEND_SETTING,
      value: readVectorBackend(file),
      from: saved === undefined ? "default" : "shared config",
      scope: "shared",
    }
  } catch {
    return { setting: VECTOR_BACKEND_SETTING, value: null, from: "shared config unreadable", scope: "shared" }
  }
}

const compactRow = (env: NodeJS.ProcessEnv) => {
  const file = sharedConfigPath(storePath(env), env)
  try {
    const saved = readSharedSection(file, COMPACT_SETTING)
    return {
      setting: COMPACT_SETTING,
      value: readCompactMode(file),
      from: saved === undefined ? "default" : "shared config",
      scope: "shared",
    }
  } catch {
    return { setting: COMPACT_SETTING, value: null, from: "shared config unreadable", scope: "shared" }
  }
}

const longTimeoutRow = (env: NodeJS.ProcessEnv) => {
  try {
    const saved = readLongTimeout(env)
    return saved === undefined
      ? { setting: LONG_TIMEOUT_SECTION, value: null, from: "default", scope: "shared" }
      : {
          setting: LONG_TIMEOUT_SECTION,
          value: readSharedSection(longTimeoutPath(env), LONG_TIMEOUT_SECTION),
          from: "shared config",
          scope: "shared",
        }
  } catch {
    return { setting: LONG_TIMEOUT_SECTION, value: null, from: "shared config unreadable", scope: "shared" }
  }
}

/**
 * For `config show`: reads the file as it is — never creates, migrates or unseals it to say the defaults apply.
 * @experimental
 */
export const storeSettings = async (env: NodeJS.ProcessEnv) => {
  const path = storePath(env)
  let saved: Stemmers | null | undefined
  let byDefault = false
  let unreadable = false
  let groups: AccountGroups = {}
  let ownerLanguages: string[] | undefined
  let phoneCountries: string[] | undefined
  let categories: TaskCategory[] | undefined
  let agentClose: ReturnType<typeof savedAgentClose> = {}
  let firstPass: number | undefined
  let crm: ReturnType<typeof crmSettingsOf> = []
  if (existsSync(path)) {
    try {
      const { database } = await openSqlite(path, { readOnly: true })
      try {
        const table = database.prepare("SELECT 1 FROM sqlite_master WHERE name = 'store_settings'").get()
        saved = table ? savedStemmers(database) : undefined
        byDefault = table ? stemmersOrigin(database)?.origin === "default" : false
        groups = table ? accountGroupsOf(database) : {}
        ownerLanguages = table ? savedOwnerLanguages(database) : undefined
        phoneCountries = table ? savedPhoneCountries(database) : undefined
        categories = table ? savedTaskCategories(database) : undefined
        agentClose = table ? savedAgentClose(database) : {}
        firstPass = table ? savedFirstPassPerChat(database) : undefined
        crm = table ? crmSettingsOf(database) : []
      } finally {
        database.close()
      }
    } catch {
      unreadable = true
    }
  }
  const stemmers = Object.keys(SCRIPTS).map((setting) => {
    const script = SCRIPTS[setting] as keyof Stemmers
    if (unreadable) return { setting, value: null, from: "store unreadable", scope: "store" }
    if (saved === null) return { setting, value: null, from: "store, unknown to this build", scope: "store" }
    return {
      setting,
      value: (saved ?? DEFAULT_STEMMERS)[script],
      from: saved && !byDefault ? "store" : "default",
      scope: "store",
    }
  })
  return [
    ...stemmers,
    unreadable
      ? { setting: OWNER_LANGUAGES, value: null, from: "store unreadable", scope: "store" }
      : {
          setting: OWNER_LANGUAGES,
          value: (ownerLanguages ?? DEFAULT_OWNER_LANGUAGES).join(","),
          from: ownerLanguages ? "store" : "default",
          scope: "store",
        },
    unreadable
      ? { setting: PHONE_COUNTRIES, value: null, from: "store unreadable", scope: "store" }
      : {
          setting: PHONE_COUNTRIES,
          value: (phoneCountries ?? DEFAULT_PHONE_COUNTRIES).join(","),
          from: phoneCountries ? "store" : "default",
          scope: "store",
        },
    ...(unreadable ? [] : categoryRows(categories, sharedConfigPath(path, env))),
    ...(unreadable
      ? []
      : [
          {
            setting: AGENT_CLOSE,
            value: (agentClose.allowed ?? DEFAULT_AGENT_CLOSE.allowed) ? "on" : "off",
            from: agentClose.allowed === undefined ? "default" : "store",
            scope: "store",
          },
          {
            setting: AGENT_CLOSE_MIN,
            value: agentClose.min ?? DEFAULT_AGENT_CLOSE.min,
            from: agentClose.min === undefined ? "default" : "store",
            scope: "store",
          },
          {
            setting: FIRST_PASS,
            value: firstPass ?? DEFAULT_FIRST_PASS_PER_CHAT,
            from: firstPass === undefined ? "default" : "store",
            scope: "store",
          },
        ]),
    longTimeoutRow(env),
    vectorBackendRow(env),
    compactRow(env),
    ...crm.map(({ setting, value }) => ({ setting, value: crmValueText(value), from: "store", scope: "store" })),
    ...Object.entries(groups).map(([name, members]) => ({
      setting: `${GROUP_PREFIX}${name}`,
      value: members.join(","),
      from: "store",
      scope: "store",
    })),
  ]
}
