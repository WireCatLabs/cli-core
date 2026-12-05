import { CliError } from "@wirecat/cli-base"
import { annotate } from "@wirecat/cli-base/commands"
import type { Command, Option } from "commander"
import type { Provider } from "../../domain/models.js"
import { isImportedProvider, providerLabel } from "../../domain/providers.js"
import type { AppIdentity } from "../../ports/app.js"
import type { AccountKey } from "../../store/store.js"
import { LOCAL_READ } from "../effects.js"
import type { Configuration } from "../settings.js"
import { chatsCommand } from "./chats-command.js"
import type { Messenger } from "./context.js"
import { MODEL_OPTION, TRANSCRIBE_OPTION } from "./hearing-command.js"
import { messagesCommand } from "./messages-command.js"
import { searchCommand } from "./search-command.js"

/**
 * What a CLI over an import-only provider hands the shared message reads.
 * @experimental
 */
export interface ImportedSource {
  app: AppIdentity
  /** A registry provider marked `imported`, such as `linkedin`. */
  provider: Provider
  configuration: Pick<Configuration, "resolveSettings">
  /** The account the profile's imports were written under; none until its first sync. */
  accountOf: (command: Command) => AccountKey | undefined
  chatArgument?: string
}

const READS: Readonly<Record<string, readonly string[]>> = {
  chats: ["list", "show"],
  messages: ["list", "show", "context"],
  search: ["messages"],
}

const DESCRIPTIONS: Readonly<Record<string, string>> = {
  chats: "read the conversations sync copied",
  messages: "read the messages sync copied",
  search: "find messages by words and filters in what sync copied",
}

/** Voice is heard through the messenger or after a download from it, and an import has neither. */
const LIVE_OPTIONS: ReadonlySet<string> = new Set([TRANSCRIBE_OPTION[0], MODEL_OPTION[0]])

const keepOnly = (group: Command): Command => {
  const kept = READS[group.name()] ?? []
  group.description(DESCRIPTIONS[group.name()] ?? group.description())
  const children = group.commands as Command[]
  children.splice(0, children.length, ...children.filter((child) => kept.includes(child.name())))
  for (const child of children) {
    const options = child.options as Option[]
    options.splice(0, options.length, ...options.filter(({ flags }) => !LIVE_OPTIONS.has(flags)))
    // Labelled a remote read for a messenger that answers them; here the store does. `search messages` keeps its
    // label as wa's does: a local read would open the store read-only, and the search it records would be lost.
    if (group.name() === "messages") annotate(child, { effects: LOCAL_READ })
  }
  return group
}

/**
 * `chats list|show`, `messages list|show|context` and `search messages` over the store, for a provider whose messages
 * only an import writes (LinkedIn's snapshot). No write and no live command is mounted, and nothing connects.
 */
export const importedReadCommands = ({
  app,
  provider,
  configuration,
  accountOf,
  chatArgument = "a conversation id or title",
}: ImportedSource): Command[] => {
  if (!isImportedProvider(provider))
    throw new CliError(
      "configuration_error",
      `${provider} is not an import-only provider; a live provider mounts chatsCommand, messagesCommand and searchCommand`,
    )
  const messenger: Messenger = {
    app,
    provider,
    history: "store",
    topics: false,
    chatArgument,
    accountOf,
    resolveSettings: configuration.resolveSettings,
    connect: async () => {
      throw new CliError(
        "configuration_error",
        `${providerLabel(provider)} has no live connection: ${app.command} reads only what sync copied`,
      )
    },
  }
  return [chatsCommand(messenger), messagesCommand(messenger), searchCommand(messenger)].map(keepOnly)
}
