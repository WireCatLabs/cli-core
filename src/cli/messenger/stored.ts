import { CliError, isCliError } from "@wirecat/cli-base"
import type { Chat, ChatEvent, Id, Message, MessageEvent, Page, PersonReaction, PollVote } from "../../domain/models.js"
import { chatReferenceOf, ensureAccount } from "../../domain/ref-arguments.js"
import {
  capability,
  type HistoryBatch,
  type HistoryBatchHandler,
  type MessengerAdapter,
  throughWrapper,
} from "../../ports/messenger.js"
import type { MessengerTraits } from "../../ports/traits.js"
import { foldName, isId, type PeopleLookup, pickPerson } from "../../resolve.js"
import type { EventSink, Warn, WarningEvent } from "../../runs/events.js"
import { codeOf } from "../../sends/guarded.js"
import { type HistoryLimits, type HistorySkip, limitBatch } from "../../services/history-limits.js"
import { chatIdIn, profilesOnAccount } from "../../services/message-resolution.js"
import {
  type AccountKey,
  CHAT_LIST_KEY,
  type DeletionScope,
  type IngestedVia,
  type MessageStore,
} from "../../store/store.js"

const REKEY_PACING = { lockMs: 50, pauseMs: 25 }

/** @experimental */
export interface Saving {
  account: AccountKey
  /** Opened on the first save, not before: a command that reads nothing has no reason to touch the file. */
  store: () => Promise<MessageStore | undefined>
  warn: Warn
  events: EventSink
  /** Saves still writing, for the closer to wait on: `watch` does not hold the next event for one. */
  pending?: Set<Promise<unknown>>
  /** `storedChats` calls still running, apart from `pending`: one abandoned at exit leaves nothing unsaved. */
  announcing?: Set<Promise<void>>
  deletedWithoutChat?: DeletionScope
  /** The app command and profile running, recorded with the first save so another app can name this account. */
  profile?: { app: string; name: string }
  /** After a re-key is saved: what outside the store spells the chat id follows it. */
  rekeyed?: (from: Id, to: Id) => void | Promise<void>
  /** How long one pass of re-keys may hold the write lock, and the pause after it. */
  rekeyPacing?: { lockMs: number; pauseMs: number }
  /** Aborted just before the store closes: the re-keys still queued are given up, with one warning for them all. */
  closing?: AbortSignal
  /**
   * Chat and partner ids this account's recipient list names, told to `storedChats` apart from the stored ones: an
   * entry saved before any chat was stored under its id would otherwise never be re-keyed, and the send guard would
   * refuse it.
   */
  recipientIds?: () => Id[]
  /**
   * Set for a messenger whose history is pushed into the store (`history: "store"`): chat and person names, and the
   * titles `watch` leaves out, are answered from the store first. Its server has no directory to ask.
   */
  namesFromStore?: Pick<MessengerTraits, "savedChatId">
  /** `MessengerTraits.unreadCounts: "store"`: a message `watch` or `listen` saves raises its chat's unread count. */
  countsUnread?: boolean
  /** Pushed history (`feed`, `listenHistory`) outside these is not saved, and each chat records what it left out. */
  historyLimits?: HistoryLimits
  /** The app command and profile, for the warning that names the command listing what the limits left out. */
  command?: string
}

/** Saved by `stored` below: what. */
type Saves<What extends string> = ["wrapper", What]
/** Saved by the service that asks: what, or by which. */
type CallerSaves<What extends string> = ["caller", What]
/** Not saved: why the copy lacks nothing by it. */
type SavesNothing<Why extends string> = ["none", Why]

type EveryMethod<
  Listed extends Record<keyof MessengerAdapter, Saves<string> | CallerSaves<string> | SavesNothing<string>>,
> = Listed

/**
 * What each method of an adapter leaves in the store, or why nothing. A new method does not compile until it is listed
 * with its answer, and a `Saves` one until `stored` has it.
 */
type Saved = EveryMethod<{
  forumState: Saves<"the group, as the messenger now names it">
  upgradeForum: Saves<"the group, as the messenger now names it">
  enableForum: Saves<"the group, as the messenger now names it">
  me: Saves<"the account's name">
  chats: Saves<"the chats, and which of them the account left">
  history: Saves<"the messages">
  historyAfter: Saves<"the messages">
  historyBefore: Saves<"the messages">
  topicHistory: Saves<"the messages">
  comments: Saves<"the messages, in the channel's discussion group">
  around: Saves<"the messages, as context">
  watch: Saves<"each event">
  listen: Saves<"each event">
  feed: Saves<"each batch">
  listenHistory: Saves<"each batch">
  edit: Saves<"the message as it now stands">
  createPoll: Saves<"the message that carries the poll">
  vote: Saves<"the owner's vote">
  star: Saves<"the owner's star">
  react: Saves<"the owner's reaction">
  forward: Saves<"the copy">
  updateGroup: Saves<"the group's title">
  delete: Saves<"the messages' deletion">
  send: Saves<"the message, unless it waits for a later time">
  sendScheduled: Saves<"the messages, under their new ids">
  historyFrom: CallerSaves<"contacts messages saves them">
  searchMessages: CallerSaves<"the server search saves its hits">
  threadReplies: CallerSaves<"messages sync saves each batch">
  rootReplies: CallerSaves<"messages sync saves each batch">
  fetchCounters: CallerSaves<"the counters service saves them">
  members: CallerSaves<"chats members fetch saves the member list">
  addressBook: CallerSaves<"contacts sync saves it">
  profile: CallerSaves<"contacts show saves the name and the phone">
  group: CallerSaves<"chats metadata saves the title and description">
  markRead: CallerSaves<"the chat's unread count is set to 0">
  join: CallerSaves<"the chat's membership is recorded">
  leave: CallerSaves<"the chat's membership is recorded">
  download: CallerSaves<"the file's path is saved with its attachment">
  transcribe: CallerSaves<"the text is saved with the message">
  self: SavesNothing<"asks the messenger nothing">
  newSendId: SavesNothing<"asks the messenger nothing">
  close: SavesNothing<"asks the messenger nothing">
  formatMarkdown: SavesNothing<"changes nothing and answers no record">
  formatHtml: SavesNothing<"changes nothing and answers no record">
  storedChats: SavesNothing<"changes nothing and answers no record">
  validateThread: SavesNothing<"changes nothing and answers no record">
  resolve: SavesNothing<"a chat found by name has no unread count or last message, and would erase the stored ones">
  chat: SavesNothing<"a card's member list is not known to be whole">
  contact: SavesNothing<"a card's member list is not known to be whole">
  logout: SavesNothing<"the copy stays for offline reading">
  inspect: SavesNothing<"only says where a link or a post leads">
  botByLink: SavesNothing<"only says where a link or a post leads">
  permalink: SavesNothing<"only says where a link or a post leads">
  discussionOf: SavesNothing<"only says where a link or a post leads">
  topics: SavesNothing<"the store keeps no topics, only their messages">
  topic: SavesNothing<"the store keeps no topics, only their messages">
  createTopic: SavesNothing<"the store keeps no topics, only their messages">
  editTopic: SavesNothing<"the store keeps no topics, only their messages">
  orderPinnedTopics: SavesNothing<"the store keeps no topics, only their messages">
  topicIcons: SavesNothing<"the store keeps no topics, only their messages">
  deleteTopic: SavesNothing<"names no message it deleted; watch and sync bring the deletions">
  pin: SavesNothing<"the store keeps no message pins">
  unpin: SavesNothing<"the store keeps no message pins">
  reactors: SavesNothing<"a page of people is not the whole list, and the message's totals would come from it">
  pollVoters: SavesNothing<"a page of people is not the whole list, and the message's totals would come from it">
  markTopicRead: SavesNothing<"the store counts unread by chat, not by topic">
  unreadChats: SavesNothing<"inbox and review read it fresh each time; the chat list saves the chats">
  threadRootsIn: SavesNothing<"answers ids for messages sync to read">
  recentThreadRoots: SavesNothing<"answers ids for messages sync to read">
  buttons: SavesNothing<"the keyboard comes with its message">
  pressButton: SavesNothing<"the keyboard comes with its message">
  poll: SavesNothing<"the poll comes with its message; history and watch bring its new state">
  closePoll: SavesNothing<"the poll comes with its message; history and watch bring its new state">
  sendAsIdentities: SavesNothing<"asked before each send, never searched">
  savedSender: SavesNothing<"asked before each send, never searched">
  createInviteLink: SavesNothing<"an invite link lets anyone in, so it is not kept">
  inviteLinks: SavesNothing<"an invite link lets anyone in, so it is not kept">
  revokeInviteLink: SavesNothing<"an invite link lets anyone in, so it is not kept">
  updateInviteLink: SavesNothing<"an invite link lets anyone in, so it is not kept">
  resetInviteLink: SavesNothing<"an invite link lets anyone in, so it is not kept">
  joinRequests: SavesNothing<"people who are not members yet; the member list brings those let in">
  answerJoinRequest: SavesNothing<"people who are not members yet; the member list brings those let in">
  answerAllJoinRequests: SavesNothing<"people who are not members yet; the member list brings those let in">
  saveDraft: SavesNothing<"the store keeps no drafts of the messenger">
  scheduled: SavesNothing<"not history yet, and sent under another id">
  editScheduled: SavesNothing<"not history yet, and sent under another id">
  cancelScheduled: SavesNothing<"not history yet, and sent under another id">
  admins: SavesNothing<"the store keeps no admin list">
  addAdmin: SavesNothing<"the store keeps no admin list">
  removeAdmin: SavesNothing<"the store keeps no admin list">
  chatEvents: SavesNothing<"the messages they come from are saved by history and watch">
  addMembers: SavesNothing<"the member list is saved whole or not at all">
  removeMembers: SavesNothing<"the member list is saved whole or not at all">
  createGroup: SavesNothing<"the new chat comes with the next chat list">
  sessions: SavesNothing<"the account's own state, read from the messenger each time">
  endOtherSessions: SavesNothing<"the account's own state, read from the messenger each time">
  privacy: SavesNothing<"the account's own state, read from the messenger each time">
  updatePrivacy: SavesNothing<"the account's own state, read from the messenger each time">
  health: SavesNothing<"the account's own state, read from the messenger each time">
  calls: SavesNothing<"the account's own state, read from the messenger each time">
  updateProfile: SavesNothing<"the next me brings the name">
  lookup: SavesNothing<"finds a person, whom no chat of the account may hold">
  people: SavesNothing<"finds a person, whom no chat of the account may hold">
  photos: SavesNothing<"finds a person, whom no chat of the account may hold">
  addContact: SavesNothing<"contacts sync takes the address book whole">
  removeContact: SavesNothing<"contacts sync takes the address book whole">
  renameContact: SavesNothing<"contacts sync takes the address book whole">
  importContacts: SavesNothing<"contacts sync takes the address book whole">
  block: SavesNothing<"the store keeps no block list">
  unblock: SavesNothing<"the store keeps no block list">
  media: SavesNothing<"not measured to carry all of a message's attachments, and a part would overwrite the stored ones by position">
  stickerSets: SavesNothing<"the store keeps no stickers">
  stickers: SavesNothing<"the store keeps no stickers">
  deleteChat: SavesNothing<"removes them at the messenger only; the owner's copy stays searchable">
  clearHistory: SavesNothing<"removes them at the messenger only; the owner's copy stays searchable">
  startBot: SavesNothing<"the bot's answer arrives as a message">
  botApp: SavesNothing<"the address signs the owner in, so it is not kept">
  mute: SavesNothing<"the next chat list brings the chat's state">
  archiveChat: SavesNothing<"the next chat list brings the chat's state">
  pinChat: SavesNothing<"the next chat list brings the chat's state">
  markChatUnread: SavesNothing<"the next chat list brings the chat's state">
  folders: SavesNothing<"read from the messenger each time">
  createFolder: SavesNothing<"read from the messenger each time">
  updateFolder: SavesNothing<"read from the messenger each time">
  deleteFolder: SavesNothing<"read from the messenger each time">
  orderFolders: SavesNothing<"read from the messenger each time">
  joinFolder: SavesNothing<"read from the messenger each time">
  officialChatStats: SavesNothing<"the messenger computes them on each call">
}>

type SavedHere = { [K in keyof Saved]: Saved[K] extends Saves<string> ? K : never }[keyof Saved]

/**
 * The adapter, with what each read answers written to the store. **A failed write never fails the
 * read** — the answer is already here, and it is what was asked for.
 *
 * `resolve` is not saved: a chat found by name has no unread count or last message, and writing it
 * would erase what `chats list` stored. Nor are `chat` and `contact`: a card's member list is not
 * known to be whole, and `saveMembers` replaces the list.
 * @experimental
 */
export const stored = (
  messenger: MessengerAdapter,
  {
    account,
    store,
    warn,
    events,
    pending,
    announcing,
    deletedWithoutChat,
    profile,
    rekeyed,
    rekeyPacing = REKEY_PACING,
    closing,
    namesFromStore,
    recipientIds,
    countsUnread = false,
    historyLimits,
    command = "cli",
  }: Saving,
): MessengerAdapter => {
  let warned = false
  let limitedNoted = false
  const limited = async (opened: MessageStore, batch: HistoryBatch) => {
    if (!historyLimits || !batch.messages?.length) return { batch, skipped: new Map<Id, HistorySkip>() }
    const shapes = await opened.chats.historyShapes(account, [...new Set(batch.messages.map((one) => one.chatId))])
    return limitBatch(
      batch,
      (chatId) => shapes.get(chatId),
      (chatId) => shapes.get(chatId)?.included === true,
      historyLimits,
    )
  }
  const noteLimited = (skipped: Map<Id, HistorySkip>) => {
    if (skipped.size === 0) return
    const counts: Record<string, number> = {
      chats: skipped.size,
      messages: 0,
      group_too_large: 0,
      older_than_window: 0,
    }
    for (const skip of skipped.values()) {
      counts.messages = (counts.messages ?? 0) + skip.messages
      counts[skip.reason] = (counts[skip.reason] ?? 0) + 1
    }
    const warning: WarningEvent = { event: "warning", code: "history_limited", operation: "history.save", counts }
    events(warning)
    if (limitedNoted) return
    limitedNoted = true
    warn(
      `history limits left out ${counts.messages} pushed messages of ${skipped.size} chats (big groups, older ` +
        `than the window) — \`${command} store status\` lists them; \`${command} messages sync <chat> --full-history\` ` +
        "fetches one and keeps it in full",
      warning,
    )
  }
  let recorded = profile === undefined
  const notWritten = (operation: string, error: unknown): void => {
    const warning: WarningEvent = { event: "warning", code: "store_not_written", operation }
    events(warning)
    if (!warned)
      warn(`not saved to the local store: ${error instanceof Error ? error.message : String(error)}`, warning)
    warned = true
  }
  const attempt = async (operation: string, write: (store: MessageStore) => Promise<unknown>): Promise<boolean> => {
    try {
      const opened = await store()
      if (!opened) return false
      await write(opened)
      // After the write, so saves keep their order; a convenience for naming this account from another app.
      if (opened && !recorded && profile) {
        recorded = true
        await Promise.resolve()
          .then(() => opened.accounts.saveProfile(profile.app, profile.name, account))
          .catch(() => {})
      }
      return true
    } catch (error) {
      notWritten(operation, error)
      return false
    }
  }
  const save = (operation: string, writing: (store: MessageStore) => Promise<unknown>): Promise<boolean> => {
    const saving = attempt(operation, writing)
    pending?.add(saving)
    return saving.finally(() => pending?.delete(saving))
  }

  /** Under the chat the messages name, never the one asked for: a channel post's comments are in its discussion group. */
  const savedPage = async (operation: string, read: () => Promise<Page<Message>>): Promise<Page<Message>> => {
    const seenAt = Date.now()
    const page = await read()
    const chatId = page.items[0]?.chatId
    if (chatId !== undefined) {
      await save(operation, (opened) =>
        opened.messages.saveMessages(account, chatId, page.items, { via: "history", seenAt }),
      )
    }
    return page
  }

  const { chats, history, historyAfter, historyBefore, topicHistory, comments, around, people } = messenger
  /**
   * A chat stored under an id the messenger no longer names it by (WhatsApp: a phone-form chat whose LID it now knows)
   * would take every write by that id, while what the messenger answers lands under the new one. So a stored id still
   * goes to the messenger, and an answer under another id re-keys the chat: a one-shot command closes the split too.
   */
  const followed = async (opened: MessageStore, scoped: AccountKey, held: Chat): Promise<Chat | undefined> => {
    let answered: Chat
    try {
      answered = await messenger.resolve(held.id)
    } catch (error) {
      if (codeOf(error) === "not_found") return undefined
      throw error
    }
    if (answered.id === held.id) return undefined
    await attempt("history.rekey", async (store) => {
      await store.chats.rekeyChat(scoped, held.id, answered.id)
      await rekeyed?.(held.id, answered.id)
    })
    return (await storedChat(opened, scoped, namesFromStore ?? {}, answered.id)).held ?? answered
  }
  const titles = new Map<Id, string>()
  const storedPeople = async (): Promise<PeopleLookup | undefined> => {
    try {
      return await (await store())?.people.people(account.provider, { account: account.account })
    } catch {
      return undefined
    }
  }
  /**
   * The first serve after an upgrade re-keys every phone-form chat at once. Back-to-back transactions keep the write
   * lock so busy that another command waits past `busy_timeout`, so the re-keys go in passes with a pause between.
   */
  let rekeysQueued = 0
  let rekeyRound = 0
  const rekeysOnly = new Set<Promise<unknown>>()
  // wa sends each re-key as its own batch, so a closed store would otherwise refuse, and warn for, every chat left.
  const giveUpRekeys = (): void => {
    rekeyRound += 1
    const count = rekeysQueued
    rekeysQueued = 0
    for (const saving of rekeysOnly) pending?.delete(saving)
    if (count === 0) return
    const warning: WarningEvent = {
      event: "warning",
      code: "rekeys_not_applied",
      operation: "history.rekey",
      counts: { rekeys: count },
    }
    events(warning)
    warn(`${count} chat re-key${count === 1 ? "" : "s"} not applied yet; the next serve applies them`, warning)
  }
  closing?.addEventListener("abort", giveUpRekeys, { once: true })
  const saveRekeys = async (pairs: readonly { from: Id; to: Id }[], round: number): Promise<void> => {
    let rest = pairs
    while (rest.length > 0 && round === rekeyRound) {
      let pass: Awaited<ReturnType<MessageStore["chats"]["rekeyChats"]>> | undefined
      try {
        pass = await (await store())?.chats.rekeyChats(account, rest, rekeyPacing.lockMs)
      } catch {
        // Closed at exit or busy past its timeout, the store would refuse every pass after this one too.
        if (round === rekeyRound) giveUpRekeys()
        return
      }
      if (round !== rekeyRound) return
      const taken = pass?.taken ?? rest.length
      rekeysQueued -= taken
      for (const { from, to } of pass?.applied ?? [])
        await Promise.resolve()
          .then(() => rekeyed?.(from, to))
          .catch((error: unknown) => notWritten("history.rekey", error))
      for (const { error } of pass?.refused ?? []) notWritten("history.rekey", error)
      rest = rest.slice(taken)
      if (rest.length > 0) await new Promise((resolve) => setTimeout(resolve, rekeyPacing.pauseMs))
    }
  }
  const saveBatches = (operation: string, onBatch: HistoryBatchHandler): HistoryBatchHandler => {
    // In order: a batch's messages may belong to chats only an earlier batch named.
    let previous: Promise<unknown> = Promise.resolve()
    return (batch: HistoryBatch) => {
      if (namesFromStore) {
        for (const { from, to } of batch.rekeys ?? []) {
          const title = titles.get(from)
          titles.delete(from)
          if (title && !titles.has(to)) titles.set(to, title)
        }
        for (const chat of batch.chats ?? []) if (chat.title) titles.set(chat.id, chat.title)
      }
      const rekeys = batch.rekeys ?? []
      const round = rekeyRound
      rekeysQueued += rekeys.length
      // A refused re-key leaves its chat split, never the others or the batch's history unsaved.
      const saving = previous.then(async () => {
        await saveRekeys(rekeys, round)
        return attempt(operation, async (opened) => {
          const { batch: kept, skipped } = await limited(opened, batch)
          await fill(opened, account, kept)
          if (skipped.size > 0) await opened.chats.recordHistorySkips(account, skipped)
          noteLimited(skipped)
        })
      })
      previous = saving
      pending?.add(saving)
      if (onlyRekeys(batch)) rekeysOnly.add(saving)
      void saving.finally(() => {
        pending?.delete(saving)
        rekeysOnly.delete(saving)
      })
      void onBatch(batch, saving)
      return saving
    }
  }
  const saving = {
    ...(messenger.forumState
      ? {
          forumState: async (chatId: string) => {
            const state = await capability(messenger, "forumState", "read forum settings")(chatId)
            await save("forum.read", (opened) => opened.chats.saveChats(account, [state.chat]))
            return state
          },
        }
      : {}),
    ...(messenger.upgradeForum
      ? {
          upgradeForum: async (chatId: string) => {
            const state = await capability(messenger, "upgradeForum", "upgrade a group")(chatId)
            await save("forum.upgrade", (opened) => opened.chats.saveChats(account, [state.chat]))
            return state
          },
        }
      : {}),
    ...(messenger.enableForum
      ? {
          enableForum: async (chatId: string) => {
            const state = await capability(messenger, "enableForum", "enable forum topics")(chatId)
            await save("forum.enable", (opened) => opened.chats.saveChats(account, [state.chat]))
            return state
          },
        }
      : {}),
    self: () => messenger.self(),
    resolve: async (reference) => {
      if (isId(reference) && !namesFromStore) return messenger.resolve(reference)
      let accountId: string
      try {
        accountId = account.account
      } catch {
        return messenger.resolve(reference)
      }
      const scoped = { provider: account.provider, account: accountId }
      const opened = await store().catch(() => undefined)
      if (!opened) return messenger.resolve(reference)
      const { id, held } = namesFromStore ? await storedChat(opened, scoped, namesFromStore, reference) : {}
      if (!isId(reference)) {
        const people = await opened.people.people(scoped.provider, { account: scoped.account })
        const wanted = foldName(reference.trim())
        if (people.all().some((person) => person.alias && foldName(person.alias).includes(wanted))) {
          const person = pickPerson(reference, people)
          const chats = (await opened.chats.chatsWith(scoped, person.id)).filter((chat) => chat.kind === "dialog")
          if (chats.length !== 1 || !chats[0])
            throw new CliError("validation_error", "the alias has no unique stored direct chat; use a chat id")
          let remote: Awaited<ReturnType<MessengerAdapter["resolve"]>> | undefined
          if (namesFromStore) remote = held
          else
            try {
              remote = await messenger.resolve(reference)
            } catch (error) {
              if (!(error instanceof CliError) || error.code !== "not_found") throw error
            }
          if (remote && remote.id !== chats[0].id)
            throw new CliError("validation_error", "the local alias also names another messenger chat; use a chat id", {
              candidates: [{ id: chats[0].id }, { id: remote.id }],
            })
          return remote ?? (namesFromStore ? chats[0] : messenger.resolve(chats[0].id))
        }
      }
      if (held && held.id === reference.trim()) return (await followed(opened, scoped, held)) ?? held
      return held ?? messenger.resolve(id ?? reference)
    },
    chat: (reference) => messenger.chat(reference),
    ...(people && namesFromStore
      ? {
          people: async (references: string[]) => {
            const known = await storedPeople()
            const found = references.map((reference) => (known ? personIn(known, reference) : undefined))
            const asked = references.filter((_, at) => found[at] === undefined)
            const answered = asked.length === 0 ? [] : await people.call(messenger, asked)
            const ids: Id[] = []
            for (const id of found) {
              const one = id ?? answered.shift()
              if (one === undefined)
                throw new CliError("not_found", "the messenger found fewer people than it was asked")
              ids.push(one)
            }
            return ids
          },
        }
      : {}),
    logout: () => messenger.logout(),
    close: () => messenger.close(),
    me: async () => {
      const me = await messenger.me()
      await save("account.me", (opened) => opened.accounts.saveAccount(account, { name: me.name }))
      return me
    },
    ...(chats
      ? {
          chats: async (window) => {
            const { omits, ...page } = await chats.call(messenger, window)
            // Only a page that names every chat says the others were left; an empty one is a hiccup.
            const complete = window.offset === 0 && !page.hasMore && page.items.length > 0
            await save("chats.list", async (opened) => {
              await opened.chats.saveChats(account, page.items)
              const ids = page.items.map((chat) => chat.id)
              if (complete && !omits) await opened.chats.markChatsLeft(account, ids)
              else await opened.chats.rejoinChats(account, [...ids, ...(omits ?? [])])
              if (complete && omits) await opened.sync.setSyncState(account, CHAT_LIST_KEY, String(ids.length))
            })
            return page
          },
        }
      : {}),
    ...(history
      ? {
          history: (reference, options) =>
            savedPage("messages.list", () => history.call(messenger, reference, options)),
        }
      : {}),
    ...(historyAfter
      ? {
          historyAfter: (reference, window) =>
            savedPage("messages.after", () => historyAfter.call(messenger, reference, window)),
        }
      : {}),
    ...(historyBefore
      ? {
          historyBefore: (reference, window) =>
            savedPage("messages.before", () => historyBefore.call(messenger, reference, window)),
        }
      : {}),
    ...(topicHistory
      ? {
          topicHistory: (reference, threadId, window) =>
            savedPage("messages.topic", () => topicHistory.call(messenger, reference, threadId, window)),
        }
      : {}),
    // Where the history is pushed, the adapter answers comments from this store.
    ...(comments && !namesFromStore
      ? {
          comments: (channelId, postId, window) =>
            savedPage("messages.comments", () => comments.call(messenger, channelId, postId, window)),
        }
      : {}),
    ...(around
      ? {
          around: async (reference, messageId, window) => {
            const seenAt = Date.now()
            const items = await around.call(messenger, reference, messageId, window)
            const chatId = items[0]?.chatId
            if (chatId !== undefined) {
              const plain = items.map(({ anchor, ...message }) => message)
              await save("messages.around", (opened) =>
                opened.messages.saveMessages(account, chatId, plain, { via: "context", seenAt }),
              )
            }
            return items
          },
        }
      : {}),
    ...(messenger.watch
      ? {
          watch: async (onEvent, signal, onReady) => {
            if (namesFromStore) await rememberTitles(store, account, titles)
            return (
              messenger.watch?.(
                (event) => {
                  const saving = save("messages.watch", (opened) =>
                    saveMessageEvent(opened, account, event, { deletedWithoutChat, countsUnread }),
                  )
                  onEvent(namesFromStore ? titled(event, titles) : event)
                  return saving
                },
                signal,
                onReady,
              ) ?? Promise.resolve()
            )
          },
        }
      : {}),
    ...(messenger.listen
      ? {
          listen: (onEvent, signal) =>
            messenger.listen?.((event) => {
              const saving = save("messages.listen", (opened) =>
                saveMessageEvent(opened, account, event, { deletedWithoutChat, countsUnread }),
              )
              onEvent(event)
              return saving
            }, signal) ?? Promise.resolve(),
        }
      : {}),
    ...(messenger.feed
      ? {
          feed: (onBatch, signal) => {
            if (messenger.storedChats) {
              const announced = announceStoredChats(messenger, store, account, events, warn, recipientIds)
              announcing?.add(announced)
              void announced.finally(() => announcing?.delete(announced))
            }
            return messenger.feed?.(saveBatches("history.feed", onBatch), signal) ?? Promise.resolve()
          },
        }
      : {}),
    ...(messenger.listenHistory
      ? {
          listenHistory: (onBatch, signal) =>
            messenger.listenHistory?.(saveBatches("history.listen", onBatch), signal) ?? Promise.resolve(),
        }
      : {}),
    ...(messenger.edit
      ? {
          edit: async (chatId, messageId, text, options) => {
            const seenAt = Date.now()
            const edited = await capability(messenger, "edit", "edit")(chatId, messageId, text, options)
            await save("messages.edit", async (opened) => {
              const held = (await opened.messages.message(account, messageId, { chatId })) !== undefined
              await saveSent(opened, account, chatId, edited, { via: "update", seenAt }, held ? chatId : undefined)
            })
            return edited
          },
        }
      : {}),
    ...(messenger.createPoll
      ? {
          // A messenger that never echoes a device's own message back would otherwise never hold the poll.
          createPoll: async (chatId, poll, options) => {
            const sent = await capability(messenger, "createPoll", "create a poll")(chatId, poll, options)
            await save("polls.create", (opened) => saveSent(opened, account, chatId, sent.message, { via: "send" }))
            return sent
          },
        }
      : {}),
    ...(messenger.vote
      ? {
          vote: async (chatId, messageId, answerIds) => {
            const poll = await capability(messenger, "vote", "vote in a poll")(chatId, messageId, answerIds)
            const votedAt = new Date().toISOString()
            await save("polls.vote", (opened) =>
              opened.messages.saveVote(account, chatId, messageId, {
                person: { id: account.account, name: null, username: null },
                answers: answerIds,
                votedAt,
              }),
            )
            return poll
          },
        }
      : {}),
    ...(messenger.star
      ? {
          // The messenger may not echo the owner's own star back, and `messages list starred:true` reads the store.
          star: async (chatId, messageId, starred) => {
            await capability(messenger, "star", "star a message")(chatId, messageId, starred)
            await save("messages.star", (opened) => opened.messages.saveStar(account, chatId, messageId, starred))
          },
        }
      : {}),
    ...(messenger.react
      ? {
          // WhatsApp is not seen to echo a device's own reaction, so no later event would bring it.
          react: async (chatId, messageId, emoji) => {
            await capability(messenger, "react", "react to a message")(chatId, messageId, emoji)
            await save("messages.react", (opened) =>
              saveOwnReaction(opened, account, chatId, messageId, emoji, namesFromStore !== undefined),
            )
          },
        }
      : {}),
    ...(messenger.updateGroup
      ? {
          updateGroup: async (chatId, change) => {
            const card = await capability(messenger, "updateGroup", "change a group")(chatId, change)
            const { id, kind, title } = card
            if (title !== null)
              await save("chats.update", async (opened) =>
                // The rest of the card is not the chat list's: its unread count and last message may be empty.
                opened.chats.saveChats(account, [
                  { id, title, kind: (await opened.chats.chatKind(account, id)) ?? kind },
                ]),
              )
            return card
          },
        }
      : {}),
    ...(messenger.forward
      ? {
          forward: async (fromChatId, messageId, toChatId, options) => {
            const copy = await capability(messenger, "forward", "forward")(fromChatId, messageId, toChatId, options)
            await save("messages.forward", (opened) => saveSent(opened, account, toChatId, copy, { via: "send" }))
            return copy
          },
        }
      : {}),
    ...(messenger.sendScheduled
      ? {
          // The answer is the messages as sent, under the new ids; one still waiting would carry `scheduledFor`.
          sendScheduled: async (chatId, ids) => {
            const sent = await capability(messenger, "sendScheduled", "send a scheduled message now")(chatId, ids)
            await save("messages.scheduled.send", async (opened) => {
              for (const message of sent) await saveSent(opened, account, chatId, message, { via: "send" })
            })
            return sent
          },
        }
      : {}),
    // Without this, a message deleted here would still be found by `search messages` and read `--offline`.
    ...(messenger.delete
      ? {
          delete: async (chatId, messageIds, options) => {
            const forget = (ids: Id[]) =>
              save("messages.delete", (opened) => opened.messages.markDeleted(account, ids, { chatId }))
            try {
              await capability(messenger, "delete", "delete")(chatId, messageIds, options)
            } catch (error) {
              const gone = isCliError(error) ? error.details.deleted : undefined
              if (Array.isArray(gone) && gone.length > 0) await forget(gone.map(String))
              throw error
            }
            await forget(messageIds)
          },
        }
      : {}),
    send: async (chatId, text, options) => {
      const sent = await messenger.send(chatId, text, options)
      // A scheduled message is not in the chat yet, and it will arrive under another id.
      if (options.at === undefined) {
        await save("messages.send", async (opened) => {
          for (const message of sent.messages ?? [sent.message])
            await saveSent(opened, account, chatId, message, { via: "send" })
        })
      }
      return sent
    },
  } satisfies MessengerAdapter
  undefined as unknown as Exclude<SavedHere, keyof typeof saving> satisfies never
  const wrapped = throughWrapper(messenger, saving)
  const chatOf = async (typed: string): Promise<string> => {
    const named = chatReferenceOf(typed, account.provider)
    if (!named) return typed
    let known: string | undefined
    try {
      known = account.account
    } catch {}
    await ensureAccount(named, { account: known, ...(profile ? { profile: profile.name } : {}) }, async (other) => {
      const opened = await store()
      return opened && profilesOnAccount(opened, profile?.app, account.provider)(other)
    })
    return named.chat
  }
  return withChatReferences(wrapped, chatOf)
}

/** The adapter methods whose first argument is a chat as typed: an id, a title, or a `chat:` or `msg:` reference. */
const TYPED_CHAT = [
  "resolve",
  "chat",
  "history",
  "around",
  "historyAfter",
  "historyBefore",
  "historyFrom",
  "topics",
  "topic",
  "topicHistory",
  "download",
  "transcribe",
  "scheduled",
  "admins",
  "chatEvents",
  "leave",
  "group",
  "officialChatStats",
] as const

/**
 * A reference is read here, not in each adapter: an adapter resolves a typed chat as an id or a title, and would take
 * `chat:max/…` for a title. One of another account is refused before the messenger is asked.
 */
const withChatReferences = (adapter: MessengerAdapter, chatOf: (typed: string) => Promise<string>) => {
  const methods = adapter as unknown as Record<string, unknown>
  const own = Object.fromEntries(
    TYPED_CHAT.flatMap((name) => {
      const method = methods[name]
      if (typeof method !== "function") return []
      const call = async (typed: string, ...rest: unknown[]) => method.call(adapter, await chatOf(typed), ...rest)
      return [[name, call]]
    }),
  )
  return throughWrapper(adapter, own as unknown as MessengerAdapter)
}

/**
 * A write is saved under the chat the messenger answered, not the one typed: WhatsApp answers a re-keyed person's
 * phone-form id with the LID chat, and saving under the typed id would split the chat until the next re-key.
 * `into` overrides it for an edit, whose message stays in the row that already holds it.
 */
const saveSent = (
  opened: MessageStore,
  account: AccountKey,
  typed: Id,
  message: Message,
  options: { via: IngestedVia; seenAt?: number },
  into: Id = message.chatId || typed,
): Promise<void> => opened.messages.saveMessages(account, into, [message], { ...options, typedChatId: typed })

/**
 * The owner's reaction, or `null` for a take-back. Where the messenger sends each person's (`perPerson`), it is one of
 * them. Where it sends totals, only the totals change: one person's reaction saved there would replace them.
 */
const saveOwnReaction = async (
  opened: MessageStore,
  account: AccountKey,
  chatId: Id,
  messageId: Id,
  emoji: string | null,
  perPerson: boolean,
): Promise<void> => {
  if (perPerson)
    return opened.messages.saveReaction(account, chatId, messageId, {
      person: { id: account.account, name: null, username: null },
      own: true,
      reaction: emoji,
      reactedAt: new Date().toISOString(),
    })
  const message = await opened.messages.message(account, messageId, { chatId })
  if (!message) return
  const { counts, mine, total } = message.reactions ?? { counts: [], mine: null, total: 0 }
  if (mine === emoji) return
  const next = new Map(counts.map(({ reaction, count }) => [reaction, count]))
  if (mine !== null) next.set(mine, (next.get(mine) ?? 1) - 1)
  if (emoji !== null) next.set(emoji, (next.get(emoji) ?? 0) + 1)
  await opened.messages.saveReactions(account, chatId, messageId, {
    counts: [...next].filter(([, count]) => count > 0).map(([reaction, count]) => ({ reaction, count })),
    mine: emoji,
    total: Math.max(0, total - (mine === null ? 0 : 1)) + (emoji === null ? 0 : 1),
  })
}

/**
 * The chat id a name or id names, as the store reads it, and the stored chat when there is one. Neither when the
 * store knows no such name; an error when several stored chats match it.
 */
const storedChat = async (
  store: MessageStore,
  account: AccountKey,
  traits: Pick<MessengerTraits, "savedChatId">,
  reference: string,
): Promise<{ id?: Id; held?: Chat }> => {
  const bound = store.forAccount(account)
  const id = await chatIdIn(traits, reference, bound).catch((error: unknown) => {
    if (codeOf(error) === "not_found") return undefined
    throw error
  })
  if (id === undefined) return {}
  const held = (await bound.chats.chats({})).items.find((chat) => chat.id === id)
  return held ? { id, held } : { id }
}

const personIn = (people: PeopleLookup, reference: string): Id | undefined => {
  try {
    return pickPerson(reference, people).id
  } catch (error) {
    if (codeOf(error) === "not_found") return undefined
    throw error
  }
}

const announceStoredChats = async (
  messenger: MessengerAdapter,
  store: Saving["store"],
  account: AccountKey,
  events: EventSink,
  warn: Warn,
  recipientIds: Saving["recipientIds"],
): Promise<void> => {
  let listed: Id[] = []
  try {
    listed = recipientIds?.() ?? []
  } catch (error) {
    warn(`the messenger was not told the recipient list: ${error instanceof Error ? error.message : String(error)}`, {
      event: "warning",
      code: "recipients_not_read",
      operation: "history.stored_chats",
    })
  }
  try {
    const opened = await store()
    const held = opened ? (await opened.forAccount(account).chats.chats({})).items.map((chat) => chat.id) : []
    const recipients = [...new Set(listed)].filter((id) => !held.includes(id))
    if (recipients.length > 0) await messenger.storedChats?.(held, recipients)
    else if (opened) await messenger.storedChats?.(held)
  } catch (error) {
    const warning: WarningEvent = { event: "warning", code: "stored_chats_failed", operation: "history.stored_chats" }
    events(warning)
    warn(
      `the messenger was not told the stored chats: ${error instanceof Error ? error.message : String(error)}`,
      warning,
    )
  }
}

/** Read once when `watch` starts: a store read per event would let a later event overtake an earlier one. */
const rememberTitles = async (store: Saving["store"], account: AccountKey, titles: Map<Id, string>): Promise<void> => {
  try {
    const opened = await store()
    for (const chat of (await opened?.forAccount(account).chats.chats({}))?.items ?? [])
      if (chat.title && !titles.has(chat.id)) titles.set(chat.id, chat.title)
  } catch {}
}

const titled = (event: MessageEvent, titles: Map<Id, string>): MessageEvent => {
  if (event.event === "message" || event.event === "edit") {
    const title = event.message.chatTitle ?? titles.get(event.message.chatId)
    return title ? { ...event, message: { ...event.message, chatTitle: title } } : event
  }
  if (event.event === "chat_event" && event.change.event === "title" && event.change.title)
    titles.set(event.chatId, event.change.title)
  if (event.chatTitle !== null || event.chatId === null) return event
  const title = titles.get(event.chatId)
  return title ? { ...event, chatTitle: title } : event
}

const onlyRekeys = (batch: HistoryBatch): boolean =>
  Object.entries(batch).every(([part, items]) => (part === "rekeys") === (items?.length ?? 0) > 0)

/**
 * A pushed batch as the store keeps it. No `markChatsLeft`: a push names some chats, never all of them.
 * No `seenAt`: a pushed snapshot may be older than a deletion this store already holds. A chat's votes and stars go
 * in the transaction of its messages, after them, so a message in the batch is held, or known deleted, before them.
 */
export const fill = async (store: MessageStore, account: AccountKey, batch: HistoryBatch): Promise<void> => {
  if (batch.chats?.length) await store.chats.saveChats(account, batch.chats)
  if (batch.people?.length) await store.people.savePeople(account, batch.people)
  const byChat = new Map<
    Id,
    {
      messages: Message[]
      votes: { messageId: Id; vote: PollVote }[]
      reactions: { messageId: Id; reaction: PersonReaction }[]
      stars: { messageId: Id; starred: boolean }[]
    }
  >()
  const of = (chatId: Id) => {
    const held = byChat.get(chatId) ?? { messages: [], votes: [], reactions: [], stars: [] }
    byChat.set(chatId, held)
    return held
  }
  for (const message of batch.messages ?? []) of(message.chatId).messages.push(message)
  for (const { chatId, messageId, vote } of batch.votes ?? []) of(chatId).votes.push({ messageId, vote })
  for (const { chatId, messageId, reaction } of batch.reactions ?? [])
    of(chatId).reactions.push({ messageId, reaction })
  for (const { chatId, messageId, starred } of batch.stars ?? []) of(chatId).stars.push({ messageId, starred })
  for (const [chatId, { messages, votes, reactions, stars }] of byChat)
    await store.messages.saveMessages(account, chatId, messages, { via: "history", votes, reactions, stars })
  const deletions = new Map<Id, Id[]>()
  for (const { chatId, messageId } of batch.deletions ?? [])
    deletions.set(chatId, [...(deletions.get(chatId) ?? []), messageId])
  for (const [chatId, ids] of deletions) await store.messages.markDeleted(account, ids, { chatId })
  const changes = new Map<Id, ChatEvent[]>()
  for (const { chatId, change } of batch.events ?? []) changes.set(chatId, [...(changes.get(chatId) ?? []), change])
  for (const [chatId, events] of changes) await store.roster.saveChatEvents(account, chatId, events)
}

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
