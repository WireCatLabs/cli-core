import { isCliError } from "@wirecat/cli-base"
import type { Missing, NextStep } from "@wirecat/cli-base/standards"
import type { Command } from "commander"
import { type Deadline, deadlineMargin } from "../../background/budget.js"
import type { Id } from "../../domain/models.js"
import type { Refreshed } from "../../services/embeddings.js"
import { lineOf, nextStep } from "../steps.js"
import { type MessengerContext, refuseLocalWrite } from "./context.js"

/**
 * How many messages one sync reads ahead for their own vectors; time is the bound, this only keeps a large backlog
 * out of memory at once. The next sync reads the next ones.
 */
const READ_AHEAD = 20_000

export interface SyncMeaning {
  model: string
  modelAvailable: boolean
  built: number
  chunksEmbedded: number
  messagesEmbedded: number
  messagesLeft?: number
  chatsLeft: number
  skipped?: string
}

/**
 * What the meaning step adds to the sync's answer. Messages or chats a later sync moves on make it incomplete, with
 * the same sync as the step; a model not downloaded does not, since another sync would not get it, and the answer
 * names the download instead.
 */
export const meaningAnswer = (
  meaning: SyncMeaning | undefined,
  again: { chat: Id } | { all: true },
): { incomplete: boolean; next: NextStep[]; missing: Missing[] } => {
  if (!meaning) return { incomplete: false, next: [], missing: [] }
  const left = (meaning.messagesLeft ?? 0) + meaning.chatsLeft
  const download = !meaning.modelAvailable && meaning.model !== ""
  return {
    incomplete: left > 0,
    next: [
      ...(left > 0 ? [nextStep("messages.sync-again", { args: again })] : []),
      ...(download ? [nextStep("models.download", { args: { model: meaning.model } })] : []),
    ],
    missing: [
      ...(left > 0
        ? [
            {
              field: "meaning",
              why: `${meaning.messagesLeft ?? 0} messages and ${meaning.chatsLeft} chats are not yet found by meaning`,
              step: "messages.sync-again",
            },
          ]
        : []),
      ...(download && meaning.skipped ? [{ field: "meaning", why: meaning.skipped, step: "models.download" }] : []),
    ],
  }
}

const summary = (refreshed: Refreshed, command: Command): SyncMeaning => ({
  model: refreshed.model,
  modelAvailable: refreshed.modelAvailable,
  built: refreshed.built.length,
  chunksEmbedded: refreshed.embedded.reduce((sum, one) => sum + one.embedded, 0),
  messagesEmbedded: refreshed.messages?.embedded ?? 0,
  ...(refreshed.messages ? { messagesLeft: refreshed.messages.left } : {}),
  // Without the model only a build moves on; the download is named in `skipped`.
  chatsLeft: refreshed.left.filter((one) => one.needs === "build" || refreshed.modelAvailable).length,
  ...(refreshed.modelAvailable
    ? {}
    : {
        skipped:
          `${refreshed.model} is not downloaded, so messages are found by words only — ` +
          `\`${lineOf(command, `models download ${refreshed.model}`)}\``,
      }),
})

/**
 * After a sync saved what it fetched: build the changed chats' conversations and embed their chunks and each message
 * on its own, as `conversations rebuild` does, until the sync's deadline. Every batch is saved, and a message or chunk
 * whose passage already has a vector of the model (`wcat sync` embedded it) is skipped. `chat`: only that chat;
 * otherwise every chat of the account.
 */
export const meaningAfterSync = async (
  command: Command,
  context: MessengerContext,
  app: string,
  { chat, deadline, signal }: { chat?: Id | undefined; deadline?: Deadline | undefined; signal: AbortSignal },
): Promise<SyncMeaning> => {
  // What the sync fetched is saved and answered: a refused write or a failed step is said in `skipped`, a cancel
  // still ends the command.
  try {
    refuseLocalWrite(context, app, "conversations.links")
    refuseLocalWrite(context, app, "conversations.embeddings")
    const refreshed = await context.withServices((services) =>
      services.embeddings.refresh({
        ...(chat === undefined ? {} : { chat }),
        maxChats: Number.POSITIVE_INFINITY,
        maxChunks: READ_AHEAD,
        check: () => signal.throwIfAborted(),
        ...(deadline ? { until: deadline.endsAt - deadlineMargin(deadline) } : {}),
      }),
    )
    return summary(refreshed, command)
  } catch (error) {
    if (signal.aborted || !isCliError(error)) throw error
    return {
      model: "",
      modelAvailable: false,
      built: 0,
      chunksEmbedded: 0,
      messagesEmbedded: 0,
      chatsLeft: 0,
      skipped: error.message,
    }
  }
}
