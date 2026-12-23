import type { MessageEvent } from "../../domain/models.js"
import type { AccountKey, MessageStore } from "../../store/store.js"
import type { Saving } from "./stored.js"

/**
 * Each change as the store keeps it: a message or an edit upserted, a deletion a tombstone, reactions replaced, a
 * voter's vote or a person's reaction replacing their older one, a star set or taken off, a chat event kept once.
 * A CLI whose `serve` is its own calls it for every event it receives; `stored` calls it for `watch` and `listen`.
 *
 * @experimental
 */
export const saveMessageEvent = async (
  store: MessageStore,
  account: AccountKey,
  event: MessageEvent,
  { deletedWithoutChat: among, countsUnread = false }: Pick<Saving, "deletedWithoutChat" | "countsUnread"> = {},
): Promise<void> => {
  switch (event.event) {
    case "message":
    case "edit": {
      const { chatTitle, ...message } = event.message
      await store.messages.saveMessages(account, message.chatId, [message], {
        via: "update",
        // A messenger may push an old copy again, so a push never counts as read now: it cannot undo a newer edit
        // or a deletion.
        seenAt: 0,
        ...(countsUnread && event.event === "message" ? { countUnread: true } : {}),
      })
      return
    }
    case "delete":
      await store.messages.markDeleted(
        account,
        [event.messageId],
        event.chatId === null ? (among ? { among } : {}) : { chatId: event.chatId },
      )
      return
    case "vote":
      await store.messages.saveVote(account, event.chatId, event.messageId, event.vote)
      return
    case "person_reaction":
      await store.messages.saveReaction(account, event.chatId, event.messageId, event.reaction)
      return
    case "star":
      await store.messages.saveStar(account, event.chatId, event.messageId, event.starred)
      return
    case "delivery":
      await store.messages.saveDelivery(account, event.chatId, event.messageId, event.delivery)
      return
    case "chat_event":
      await store.roster.saveChatEvents(account, event.chatId, [event.change])
      return
    case "reaction":
      await store.messages.saveReactions(
        account,
        event.chatId,
        event.messageId,
        event.reactions,
        event.counterObservation ? { observation: event.counterObservation } : {},
      )
      return
    default:
      event satisfies never
  }
}
