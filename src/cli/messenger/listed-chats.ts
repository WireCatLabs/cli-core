import type { ChatsPage } from "../../ports/messenger.js"
import { type AccountKey, CHAT_LIST_KEY, type MessageStore } from "../../store/store.js"

/** Only a `whole` list says the chats it does not name were left, and not even that one when it `omits` some. */
export const saveListedChats = async (
  { chats, sync }: MessageStore,
  account: AccountKey,
  { items, omits }: Pick<ChatsPage, "items" | "omits">,
  whole: boolean,
): Promise<void> => {
  await chats.saveChats(account, items)
  const ids = items.map((chat) => chat.id)
  if (whole && !omits) await chats.markChatsLeft(account, ids)
  else await chats.rejoinChats(account, [...ids, ...(omits ?? [])])
  if (whole && omits) await sync.setSyncState(account, CHAT_LIST_KEY, String(ids.length))
}
