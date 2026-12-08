export interface WireCatTool {
  command: string
  /** Its `AppIdentity.appName` and `envPrefix`: where its folders are, which no other tool may send. */
  appName: string
  envPrefix: string
  /**
   * The prefix it had before its `WC` one. The tool no longer reads those names, but core treats both as its own: an
   * installed copy may be from before the change, and a schedule saved before it still names the old ones.
   */
  legacyEnvPrefix?: string
  /** The npm package `setup` installs it from. */
  package: string
  /** The program on PATH, when it is not `command`: every WireCat tool writes a `wcat` launcher. */
  program?: string
  shown?: string
  does: string
}

/** Every WireCat tool, as "Works with" names it; a tool's own entry is left out of its screen. @experimental */
export const WIRECAT_TOOLS: readonly WireCatTool[] = [
  {
    command: "tg",
    appName: "tg-cli",
    envPrefix: "WCTG",
    legacyEnvPrefix: "TG",
    package: "@wirecat/tg-cli",
    does: "Telegram in the same local store: search, review and tasks offline",
  },
  {
    command: "max",
    appName: "max-cli",
    envPrefix: "WCMAX",
    legacyEnvPrefix: "MAX",
    package: "@wirecat/max-cli",
    does: "MAX in the same local store: search, review and tasks offline",
  },
  {
    command: "wa",
    appName: "whatsapp-cli",
    envPrefix: "WCWA",
    legacyEnvPrefix: "WA",
    package: "@wirecat/whatsapp-cli",
    does: "WhatsApp in the same local store: search, review and tasks offline",
  },
  {
    command: "zm",
    appName: "zoom-cli",
    envPrefix: "WCZM",
    legacyEnvPrefix: "ZM",
    package: "@wirecat/zoom-cli",
    does: "Zoom meetings: transcripts and summaries, searchable with your other WireCat data",
  },
  {
    command: "drive",
    appName: "drive-cli",
    envPrefix: "WCDRIVE",
    legacyEnvPrefix: "DRIVE",
    package: "@wirecat/drive-cli",
    does: "Google Drive and Docs as local text, searchable with your other WireCat data",
  },
  {
    command: "gcal",
    appName: "gcal-cli",
    envPrefix: "WCGCAL",
    legacyEnvPrefix: "GCAL",
    package: "@wirecat/gcal-cli",
    does: "Google Calendar events, searchable with your other WireCat data",
  },
  {
    command: "wcat",
    appName: "wcat",
    envPrefix: "WCAT",
    package: "@wirecat/wirecat",
    program: "wcat-wirecat",
    shown: "wcat context <person>",
    does: "one person across messengers, mail, notes and meetings",
  },
  {
    command: "files",
    appName: "files-cli",
    envPrefix: "WCFILES",
    legacyEnvPrefix: "FILES",
    package: "@wirecat/files-cli",
    does: "notes folders, Obsidian vaults, PDF and Word files, searchable with your other WireCat data",
  },
  {
    command: "mail",
    appName: "mail-cli",
    envPrefix: "WCMAIL",
    legacyEnvPrefix: "MAIL",
    package: "@wirecat/mail-cli",
    does: "IMAP mail in the same local store: search your mailbox offline, next to your other WireCat data",
  },
  {
    command: "b24",
    appName: "bitrix24-cli",
    envPrefix: "WCB24",
    legacyEnvPrefix: "B24",
    package: "@wirecat/bitrix24-cli",
    does: "Bitrix24 CRM: deals, leads and pipelines, searchable with your other WireCat data",
  },
  {
    command: "amo",
    appName: "amo-cli",
    envPrefix: "WCAMO",
    legacyEnvPrefix: "AMO",
    package: "@wirecat/amo-cli",
    does: "amoCRM and Kommo: deals, contacts and companies, searchable with your other WireCat data",
  },
  {
    command: "attio",
    appName: "attio-cli",
    envPrefix: "WCATTIO",
    package: "@wirecat/attio-cli",
    does: "Attio CRM: deals, people and companies, searchable with your other WireCat data",
  },
  {
    command: "pbx",
    appName: "asterisk-cli",
    envPrefix: "WCPBX",
    legacyEnvPrefix: "PBX",
    package: "@wirecat/asterisk-cli",
    does: "Asterisk PBX calls and recordings, searchable with your other WireCat data",
  },
  {
    command: "beeline",
    appName: "beeline-cli",
    envPrefix: "WCBEELINE",
    legacyEnvPrefix: "BEELINE",
    package: "@wirecat/beeline-cli",
    does: "Beeline Cloud PBX calls, transcribed on your computer and searchable with your other WireCat data",
  },
  {
    command: "notion",
    appName: "notion-cli",
    envPrefix: "WCNOTION",
    package: "@wirecat/notion-cli",
    does: "Notion pages and databases as local text, searchable with your other WireCat data",
  },
  {
    command: "ydisk",
    appName: "yandex-disk-cli",
    envPrefix: "WCYDISK",
    legacyEnvPrefix: "YDISK",
    package: "@wirecat/yandex-disk-cli",
    does: "Yandex Disk folders as local text, searchable with your other WireCat data",
  },
  {
    command: "wordpress",
    appName: "wordpress-cli",
    envPrefix: "WCWP",
    package: "@wirecat/wordpress-cli",
    does: "WordPress posts and pages, searchable with your other WireCat data",
  },
  {
    command: "lnr",
    appName: "linear-cli",
    envPrefix: "WCLINEAR",
    package: "@wirecat/linear-cli",
    does: "Linear issues and projects, searchable with your other WireCat data",
  },
  {
    command: "hubspot",
    appName: "hubspot-cli",
    envPrefix: "WCHUBSPOT",
    package: "@wirecat/hubspot-cli",
    does: "HubSpot CRM: deals, contacts, companies and pipelines, searchable with your other WireCat data",
  },
  {
    command: "lnkd",
    appName: "linkedin-cli",
    envPrefix: "WCLNKD",
    legacyEnvPrefix: "LNKD",
    package: "@wirecat/linkedin-cli",
    does: "LinkedIn messages, connections and profile (EEA and Switzerland), searchable with your other WireCat data",
  },
  {
    command: "gthb",
    appName: "github-cli",
    envPrefix: "WCGTHB",
    legacyEnvPrefix: "GTHB",
    package: "@wirecat/github-cli",
    does: "GitHub issues, pull requests and releases of the repositories you choose, searchable with your other data",
  },
  {
    command: "slk",
    appName: "slack-cli",
    envPrefix: "WCSLACK",
    legacyEnvPrefix: "SLACK",
    package: "@wirecat/slack-cli",
    does: "Slack channels, direct messages and threads, searchable with your other WireCat data",
  },
]

/**
 * `env` for a run of `command` without the variables that name its profile, so the profile on the command line is the
 * one it uses. Throws for a tool `WIRECAT_TOOLS` does not list: its variables are unknown.
 */
export const withoutProfileOf = (
  env: NodeJS.ProcessEnv,
  command: string,
  tools: readonly WireCatTool[] = WIRECAT_TOOLS,
): NodeJS.ProcessEnv => {
  const tool = tools.find((one) => one.command === command)
  if (!tool) throw new Error(`${command} is not in WIRECAT_TOOLS`)
  const names = [tool.envPrefix, tool.legacyEnvPrefix].flatMap((prefix) => (prefix ? [`${prefix}_PROFILE`] : []))
  return Object.fromEntries(Object.entries(env).filter(([name]) => !names.includes(name)))
}

/**
 * A saved environment of the tool whose prefix is `envPrefix` (`WCTG`), with its old names (`TG_PROFILE`) under the new
 * prefix (`WCTG_PROFILE`), so a schedule saved before the rename runs as before. A new name already there wins. A tool
 * that has not moved yet (its prefix is still `TG`) gets its environment unchanged. The file is not rewritten: the
 * timer passes the SHA-256 of its text, and the next save writes the new names.
 */
export const withCurrentEnvNames = (
  environment: Record<string, string>,
  envPrefix: string,
  tools: readonly WireCatTool[] = WIRECAT_TOOLS,
): Record<string, string> => {
  const legacy = tools.find((one) => one.envPrefix === envPrefix)?.legacyEnvPrefix
  if (!legacy) return environment
  const renamed = (name: string) => (name.startsWith(`${legacy}_`) ? `${envPrefix}${name.slice(legacy.length)}` : name)
  const entries = Object.entries(environment)
  return Object.fromEntries([
    ...entries.filter(([name]) => renamed(name) === name),
    ...entries
      .filter(([name]) => renamed(name) !== name && environment[renamed(name)] === undefined)
      .map(([name, value]) => [renamed(name), value]),
  ])
}
