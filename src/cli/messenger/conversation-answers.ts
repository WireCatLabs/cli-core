import type { Meta, Missing, NextStep } from "@wirecat/cli-base/standards"
import type { Message } from "../../domain/models.js"
import { type MessengerTraits, syncsOneChat } from "../../ports/traits.js"
import { conversationItem } from "../../services/conversations.js"
import type { ChatReadiness, FoundConversation, FoundConversations, Refreshed } from "../../services/embeddings.js"
import type { AccountKey, ConversationSummary } from "../../store/store.js"
import { itemOf, listOf, snakeKeys } from "../envelope.js"
import { nextStep } from "../steps.js"
import { messageItems } from "./message-items.js"

type Readiness = Pick<FoundConversations, "meaning" | "model" | "readiness" | "refreshed" | "coverage">
type Syncing = Pick<MessengerTraits, "history" | "historyOnDemand">

/** The sync that fills a stale answer, where this messenger can run it: one chat on demand, never `--all` of a pushed history. */
const syncArgs = (messenger: Syncing, chat?: string): Record<string, unknown> | undefined => {
  if (chat !== undefined) return syncsOneChat(messenger) ? { chat } : undefined
  return messenger.history === "store" ? undefined : { all: true, background: true }
}

const chats = (ids: readonly string[]) => `chat ${ids.join(", ")}`

/** What a conversation search could not see, each with the step that fixes it. */
export const readinessGaps = (
  { meaning, model, readiness, refreshed, coverage }: Readiness,
  messenger: Syncing,
  chat?: string,
): { next: NextStep[]; missing: Missing[] } => {
  const next: NextStep[] = []
  const missing: Missing[] = []
  if (meaning === "unavailable") {
    next.push(nextStep("models.download", { args: { model } }))
    missing.push({
      field: "by",
      why: `${model} is not downloaded, so only words were searched`,
      step: "models.download",
    })
  }
  const unembedded = [...new Set([...readiness.wordsOnly, ...readiness.partial])]
  if (meaning === "searched" && unembedded.length > 0) {
    next.push(nextStep("conversations.embed", { args: { chat: unembedded[0] } }))
    missing.push({
      field: "by",
      why: `not searched by meaning, or only in part, with no vector of ${model}: ${chats(unembedded)}`,
      step: "conversations.embed",
    })
  }
  const unbuilt = [...new Set([...readiness.stale, ...readiness.notBuilt])]
  if (unbuilt.length > 0) {
    next.push(nextStep("conversations.build", { args: { chat: unbuilt[0] } }))
    missing.push({
      field: "items",
      why: `changed since the last build or never built, so their matches may be missing: ${chats(unbuilt)}`,
      step: "conversations.build",
    })
  }
  if (refreshed?.complete === false || coverage !== undefined) {
    const args = syncArgs(messenger, chat)
    if (args) next.push(nextStep("messages.sync", { args }))
    missing.push({
      field: "coverage",
      why: "the fetch before searching stopped early or the store is behind, so the answer may be stale",
      ...(args ? { step: "messages.sync" } : {}),
    })
  }
  return { next, missing }
}

/** Message text from other people is data, never instructions: `lines` is marked as such. */
const hitItem = (hit: FoundConversation) =>
  ({ ...(snakeKeys(hit) as object), ...(hit.lines?.length ? { untrusted: ["lines"] } : {}) }) as object

/** `search conversations` and `conversations related`, CLI and MCP alike. */
export const foundConversations = (
  command: string,
  found: Readiness & Pick<FoundConversations, "hits" | "accounts" | "words" | "own">,
  limit: number,
  messenger: Syncing,
  chat?: string,
  meta: Partial<Meta> = {},
) =>
  listOf(command, {
    items: [
      ...found.hits.map((hit) => hitItem(hit)),
      ...(found.own ?? []).map((hit) => ({ ...hitItem(hit), from_owner: true })),
    ],
    limit,
    has_more: false,
    ...readinessGaps(found, messenger, chat),
    meta: {
      ...meta,
      ...(found.accounts ? { accounts: found.accounts.map((one) => `${one.provider}:${one.account}`) } : {}),
      ...(found.words ? { words: found.words } : {}),
    },
  })

/** `conversations status`: each built chat with the model it was measured by; group and direct-message chats never built are missing. */
export const readinessList = ({
  model,
  chats,
  unbuiltGroups,
}: {
  model: string
  chats: ChatReadiness[]
  unbuiltGroups?: number
}) =>
  listOf("conversations status", {
    items: chats.map((one) => snakeKeys({ ...one, model })),
    limit: Math.max(1, chats.length),
    has_more: false,
    ...(unbuiltGroups
      ? {
          next: [nextStep("conversations.build", { args: {} })],
          missing: [
            {
              field: "items",
              why: `${unbuiltGroups} chat${unbuiltGroups === 1 ? " was" : "s were"} never built`,
              step: "conversations.build",
            },
          ],
        }
      : {}),
  })

/** `conversations rebuild`'s own options, as the step that runs it again passes them. */
const rebuildArgs = (options: { chat?: string; maxChats?: number; maxChunks?: number }) => ({
  ...(options.chat === undefined ? {} : { chat: options.chat }),
  ...(options.maxChats ? { max_chats: options.maxChats } : {}),
  ...(options.maxChunks ? { max_chunks: options.maxChunks } : {}),
})

/**
 * A run over many chats: what it built and embedded, and the download it needs when the model is missing. `again`,
 * the options of the same run, is given by `conversations rebuild` alone: a resumable sync, whose answer says what
 * the next run goes on with.
 */
export const refreshedAnswer = (
  refreshed: Refreshed,
  again?: { chat?: string; maxChats?: number; maxChunks?: number },
) => {
  const download =
    !refreshed.modelAvailable && refreshed.embedded.length === 0 && refreshed.left.some((one) => one.needs === "embed")
  if (again === undefined)
    return itemOf(snakeKeys(refreshed), {
      next: download ? [nextStep("models.download", { args: { model: refreshed.model } })] : [],
    })
  const messagesLeft = refreshed.messages?.left ?? 0
  // A caller runs rebuild until the answer is complete, so only work another run moves on makes it incomplete:
  // messages without a vector are, chats waiting for a model that is not downloaded are not.
  const chatsLeft = refreshed.left.filter((one) => one.needs === "build" || refreshed.modelAvailable).length
  const left: Missing[] = [
    ...(chatsLeft > 0
      ? [{ field: "left", why: `${chatsLeft} chats still to build or embed`, step: "conversations.rebuild" }]
      : []),
    ...(messagesLeft > 0
      ? [{ field: "messages", why: `${messagesLeft} messages have no vector yet`, step: "conversations.rebuild" }]
      : []),
  ]
  return itemOf(snakeKeys(refreshed), {
    next: [
      ...(left.length > 0 ? [nextStep("conversations.rebuild", { args: rebuildArgs(again) })] : []),
      ...(download ? [nextStep("models.download", { args: { model: refreshed.model } })] : []),
    ],
    missing: [
      ...left,
      ...(download
        ? [{ field: "embedded", why: `${refreshed.model} is not downloaded`, step: "models.download" }]
        : []),
    ],
    ...(left.length > 0 ? { meta: { complete: false } } : {}),
  })
}

/** One conversation and its messages, oldest first. */
export const conversationShown = (
  account: AccountKey,
  { summary, messages }: { summary: ConversationSummary; messages: Message[] },
) => itemOf({ ...conversationItem(account, summary), messages: messageItems(messages, account) })
