import { CliError, isCliError } from "@wirecat/cli-base"
import { annotate } from "@wirecat/cli-base/commands"
import { Command } from "commander"
import { validateFormattedText } from "../../domain/formatting.js"
import type { Message } from "../../domain/models.js"
import { renderMessages } from "../../render/messages.js"
import { guardedWrite } from "../../sends/guarded.js"
import { newOperationId } from "../../sends/send-id.js"
import { readAttachments } from "../../sends/upload.js"
import { environmentOf } from "../context.js"
import { ownerOnlyOption, REMOTE_READ, REMOTE_WRITE } from "../effects.js"
import { itemOf, renderAnswer, snakeKeys } from "../envelope.js"
import { typedQuery, withQuery } from "../list-query.js"
import { wholeList } from "../messenger/chat-answers.js"
import { messageItem } from "../messenger/message-items.js"
import { readAll } from "../messenger/stdin.js"
import { positiveCount } from "../paging.js"
import { parseButtons } from "./buttons.js"
import { type BotContext, botContext } from "./context.js"
import { isStoredChat } from "./copy.js"
import { botExamples } from "./examples.js"
import { BOT_MESSAGES_QUERY, botMessageWindow } from "./list-queries.js"
import type { BotAdapter, BotMessenger } from "./port.js"

/** The adapter's `method`, or a refusal naming what this messenger's bot cannot do. @experimental */
export const botCan = <K extends keyof BotAdapter>(
  adapter: BotAdapter,
  method: K,
  bot: BotMessenger,
  what: string,
): NonNullable<BotAdapter[K]> => {
  const found = adapter[method]
  if (typeof found !== "function") {
    throw new CliError("validation_error", `a ${bot.name ?? "messenger"} bot cannot ${what}`)
  }
  return found.bind(adapter) as NonNullable<BotAdapter[K]>
}

/**
 * The bot's own id — the key its local copy is kept under — remembered after the first time it is asked.
 * @experimental
 */
export const botIdOf = async (context: BotContext, adapter: BotAdapter): Promise<string> => {
  const known = context.registry.botId()
  if (known) return known
  const { id } = await adapter.me()
  context.registry.rememberBot(id)
  return id
}

const show = (
  command: Command,
  context: BotContext,
  bot: BotMessenger,
  botId: string,
  messages: Message[],
  one = false,
  meta?: ReturnType<typeof botMessageWindow>["meta"],
) => {
  const reader = context.copy.accountOf(botId)
  const items = messages.map((message) => messageItem(message, reader))
  renderAnswer(
    command,
    context,
    one && items[0] ? itemOf(items[0]) : { ...wholeList("bot messages list", items), ...(meta ? { meta } : {}) },
    () =>
      renderMessages(messages, {
        color: context.color,
        verbosity: context.settings.detail,
        senderColors: context.settings.senderColors,
        profile: context.profile,
        provider: bot.provider,
        locale: bot.app.locale,
      }),
  )
}

/** A write's receipt: its ids snake_case, the message it left as the `message` entity. */
const written = (context: BotContext, botId: string, receipt: Record<string, unknown>, message?: Message) =>
  itemOf({
    ...(snakeKeys(receipt) as object),
    ...(message ? { message: messageItem(message, context.copy.accountOf(botId)) } : {}),
  })

/** Says what fills the copy, rather than printing an empty list. */
const nothingKept = (context: BotContext) =>
  new CliError(
    "not_found",
    `this bot has kept nothing on this machine yet — run \`${context.words} messages list <chat>\` once without --offline`,
  )

const collectButton = (value: string, previous: string[] = []) => [...previous, value]

const marks = (md: boolean | undefined, html: boolean | undefined) => {
  if (md && html) throw new CliError("validation_error", "--md and --html mark up the text two ways; use one")
}

/** Wrote somewhere real — a chat the store keeps, not only an address — so the bot has seen that chat. */
const seen = (bot: BotMessenger, context: BotContext, message: Message) => {
  if (isStoredChat(message.chatId, bot.userChats)) context.registry.observe([{ id: message.chatId }])
}

const sendCommand = (bot: BotMessenger): Command =>
  annotate(new Command("send"), {
    literal_after_dashes: true,
    effects: REMOTE_WRITE,
    examples: botExamples(
      bot,
      'messages send Team "Doors open at 9"',
      'messages send Team "Here it is" --file report.pdf',
    ),
  })
    .description("send a message as the bot; without [text], the text is read from stdin")
    .argument("<chat>", "a chat id, user:<id> for a person, or the title of a chat this bot has seen")
    .argument("[text]", "the message")
    .option("--reply-to <message>", "answer this message, by its id in the same chat")
    .option("--silent", "deliver without a notification")
    .option("--md", "read this messenger's Markdown; see its formatting guide for supported syntax")
    .option("--html", "the text is HTML: <b>, <i>, <a href>, <code>")
    .option(
      "--button <text=data>",
      "an inline button, as <text>=<data>; repeat for more in one row; the data (1 to 64 bytes) goes back to the bot",
      collectButton,
    )
    .addOption(ownerOnlyOption("--file <file>", "attach a file; the text becomes its caption"))
    .addOption(
      ownerOnlyOption("--photo <file>", "attach a .jpg, .png or .webp as a photo; the text becomes its caption"),
    )
    .addOption(ownerOnlyOption("--as-file", "send the --file as a file to download, a video included"))
    .addOption(ownerOnlyOption("--voice <file>", "send an Ogg Opus file as a voice message, alone, with no text"))
    .addOption(
      ownerOnlyOption("--allow-any-file", "send a file even from credential folders or this CLI's own folders"),
    )
    .action(async function (this: Command, chat: string, text: string | undefined) {
      const context = botContext(this, bot)
      const options = this.opts<{
        replyTo?: string
        silent?: boolean
        md?: boolean
        html?: boolean
        file?: string
        photo?: string
        asFile?: boolean
        voice?: string
        allowAnyFile?: boolean
        button?: string[]
      }>()
      marks(options.md, options.html)
      const buttons = parseButtons(options.button ?? [])
      const ref = context.chatRef(chat)
      const attachments = await readAttachments(
        {
          ...(options.photo === undefined ? {} : { photo: options.photo }),
          ...(options.file === undefined ? {} : { file: options.file }),
          ...(options.voice === undefined ? {} : { voice: options.voice }),
          ...(text === undefined ? {} : { text }),
          asFile: options.asFile === true,
        },
        { app: bot.app, env: context.env, anyFile: options.allowAnyFile === true },
      )
      const body = text ?? (attachments.length > 0 ? "" : await readAll(environmentOf(this).stdin ?? process.stdin))
      if (body.trim() === "" && attachments.length === 0) {
        throw new CliError("validation_error", "nothing to send — give the text or pipe it in")
      }
      const replyTo = options.replyTo?.trim()
      await context.run(async (events) => {
        const adapter = await context.authenticated({ events })
        const send = botCan(adapter, "send", bot, "send messages")
        const { text: plain, spans } = options.md
          ? validateFormattedText(await botCan(adapter, "formatMarkdown", bot, "format Markdown")(body))
          : { text: body, spans: [] }
        if (plain.trim() === "" && !attachments.length)
          throw new CliError("validation_error", "nothing to send after formatting")
        const operationId = newOperationId()
        const message = await guardedWrite(
          context.guard(),
          {
            operationId,
            chatId: ref,
            kind: "message",
            key: "bot.messages.send",
            length: plain.length,
            ...(replyTo ? { replyTo } : {}),
          },
          () =>
            send(ref, plain, {
              ...(replyTo ? { replyTo } : {}),
              ...(options.silent ? { silent: true } : {}),
              ...(spans.length > 0 ? { formatting: spans } : {}),
              ...(options.html ? { html: true } : {}),
              ...(attachments.length > 0 ? { attachments } : {}),
              ...(buttons.length > 0 ? { buttons } : {}),
            }),
          (sent) => ({ messageId: sent.id }),
        )
        seen(bot, context, message)
        if (message.senderId) context.registry.rememberBot(message.senderId)
        const botId = message.senderId ?? (await botIdOf(context, adapter))
        await context.copy.keep(botId, [message], "send", context.renderer.warn, adapter.senders?.())
        renderAnswer(this, context, written(context, botId, { operationId }, message))
      })
    })

const listCommand = (bot: BotMessenger): Command =>
  withQuery(
    annotate(new Command("list"), { effects: REMOTE_READ, examples: botExamples(bot, "messages list Team --limit 20") })
      .description(
        `the latest messages in a chat; where ${bot.name ?? "the messenger"} gives a bot no history, and with --offline, ` +
          "the ones this bot has seen on this machine",
      )
      .summary("the latest messages in a chat")
      .argument("<chat>", "a chat id, user:<id> for a person, or the title of a chat this bot has seen"),
    BOT_MESSAGES_QUERY,
  )
    .addHelpText(
      "after",
      "\nQueries filter the stored copy before limiting results; add --offline. The Bot API does not accept these filters.",
    )
    .option("--limit <n>", "how many, the newest", positiveCount("--limit"))
    .action(async function (this: Command, chat: string, words: string[]) {
      const narrowed = botMessageWindow(words)
      const context = botContext(this, bot)
      if (typedQuery(words).trim() && !context.settings.offline)
        throw new CliError("validation_error", "bot message queries filter the local copy; add --offline")
      const ref = context.chatRef(chat)
      const limit = this.opts<{ limit?: number }>().limit ?? context.settings.limit
      await context.run(async (events) => {
        const fromCopy = async (botId: string) => {
          const page = await context.copy.read((store) =>
            store.messages.messages(context.copy.accountOf(botId), ref, { limit, ...narrowed.window }),
          )
          return page.items
        }
        if (context.settings.offline) {
          const botId = context.registry.botId()
          if (!botId) throw nothingKept(context)
          show(this, context, bot, botId, await fromCopy(botId), false, narrowed.meta)
          return
        }
        const adapter = await context.authenticated({ events })
        const botId = await botIdOf(context, adapter)
        if (!adapter.history) {
          context.renderer.note(`${bot.name ?? "the messenger"} gives a bot no history: these are the messages it kept`)
          show(this, context, bot, botId, await fromCopy(botId), false, narrowed.meta)
          return
        }
        const messages = await adapter.history(ref, { limit })
        await context.copy.keep(botId, messages, "history", context.renderer.warn, adapter.senders?.())
        if (/^-?\d+$/.test(ref)) context.registry.observe([{ id: ref }])
        show(this, context, bot, botId, messages)
      })
    })

const showCommand = (bot: BotMessenger): Command =>
  annotate(new Command("show"), { effects: REMOTE_READ, examples: botExamples(bot, "messages show Team 101") })
    .description("one message by its id in a chat")
    .argument("<chat>", "a chat id, user:<id> for a person, or the title of a chat this bot has seen")
    .argument("<message>", "message id")
    .action(async function (this: Command, chat: string, messageId: string) {
      const context = botContext(this, bot)
      const ref = context.chatRef(chat)
      await context.run(async (events) => {
        const fromCopy = async (botId: string) => {
          const kept = await context.copy.read((store) =>
            store.messages.message(context.copy.accountOf(botId), messageId, { chatId: ref }),
          )
          if (!kept) throw new CliError("not_found", `message ${messageId} is not in this bot's local copy`)
          return kept
        }
        if (context.settings.offline) {
          const botId = context.registry.botId()
          if (!botId) throw nothingKept(context)
          show(this, context, bot, botId, [await fromCopy(botId)], true)
          return
        }
        const adapter = await context.authenticated({ events })
        const botId = await botIdOf(context, adapter)
        if (!adapter.message) {
          show(this, context, bot, botId, [await fromCopy(botId)], true)
          return
        }
        const found = await adapter.message(ref, messageId)
        await context.copy.keep(botId, [found], "history", context.renderer.warn, adapter.senders?.())
        show(this, context, bot, botId, [found], true)
      })
    })

const editCommand = (bot: BotMessenger): Command =>
  annotate(new Command("edit"), {
    literal_after_dashes: true,
    effects: REMOTE_WRITE,
    examples: botExamples(bot, 'messages edit Team 101 "Doors open at 10"'),
  })
    .description(
      "replace the text of a message the bot sent; --button replaces its buttons, --no-buttons takes them off",
    )
    .summary("replace the text or buttons of a message the bot sent")
    .argument("<chat>", "a chat id, user:<id> for a person, or the title of a chat this bot has seen")
    .argument("<message>", "message id")
    .argument("<text>", "the new text")
    .option("--md", "read this messenger's Markdown; see its formatting guide for supported syntax")
    .option("--html", "the text is HTML: <b>, <i>, <a href>, <code>")
    .option(
      "--button <text=data>",
      "a button under the message, as <text>=<data>; replaces its buttons; repeat for more in one row",
      collectButton,
    )
    .option("--no-buttons", "take the buttons off the message")
    .action(async function (this: Command, chat: string, messageId: string, text: string) {
      const context = botContext(this, bot)
      const options = this.opts<{ md?: boolean; html?: boolean; button?: string[]; buttons?: boolean }>()
      marks(options.md, options.html)
      if (options.buttons === false && options.button?.length) {
        throw new CliError("validation_error", "--button and --no-buttons set the buttons two ways; use one")
      }
      const buttons = options.buttons === false ? [] : options.button ? parseButtons(options.button) : undefined
      const ref = context.chatRef(chat)
      await context.run(async (events) => {
        const adapter = await context.authenticated({ events })
        const edit = botCan(adapter, "edit", bot, "edit messages")
        const { text: plain, spans } = options.md
          ? validateFormattedText(await botCan(adapter, "formatMarkdown", bot, "format Markdown")(text))
          : { text, spans: [] }
        if (plain.trim() === "") throw new CliError("validation_error", "no new text after formatting")
        const operationId = newOperationId()
        const message = await guardedWrite(
          context.guard(),
          { operationId, chatId: ref, kind: "edit", key: "bot.messages.edit", messageId, length: plain.length },
          () =>
            edit(ref, messageId, plain, {
              ...(spans.length > 0 ? { formatting: spans } : {}),
              ...(options.html ? { html: true } : {}),
              ...(buttons ? { buttons } : {}),
            }),
        )
        const botId = await botIdOf(context, adapter)
        await context.copy.keep(botId, [message], "send", context.renderer.warn, adapter.senders?.())
        renderAnswer(this, context, written(context, botId, { operationId }, message))
      })
    })

/** What a delete that stopped part way had already deleted, as `BotMessaging.delete` gives it. */
const goneBefore = (error: unknown): string[] =>
  isCliError(error) && Array.isArray(error.details.deleted) ? error.details.deleted.map(String) : []

const deleteCommand = (bot: BotMessenger): Command =>
  annotate(new Command("delete"), { effects: REMOTE_WRITE, examples: botExamples(bot, "messages delete Team 101") })
    .description("delete messages in a chat the bot can delete in; it cannot be undone")
    .argument("<chat>", "a chat id, user:<id> for a person, or the title of a chat this bot has seen")
    .argument("<messages...>", "message ids")
    .addOption(ownerOnlyOption("--allow-dangerous", "delete without asking"))
    .action(async function (this: Command, chat: string, messageIds: string[]) {
      const context = botContext(this, bot)
      const ref = context.chatRef(chat)
      await context.run(async (events) => {
        const adapter = await context.authenticated({ events })
        const remove = botCan(adapter, "delete", bot, "delete messages")
        const operationId = newOperationId()
        const forget = async (ids: string[]) =>
          context.copy.forget(await botIdOf(context, adapter), ref, ids, context.renderer.warn)
        await guardedWrite(
          context.guard(),
          { operationId, chatId: ref, kind: "delete", key: "bot.messages.delete", count: messageIds.length },
          () => remove(ref, messageIds),
        ).catch(async (error: unknown) => {
          const gone = goneBefore(error)
          // The refusal is what the caller must see, even when asking who the bot is fails too.
          if (gone.length > 0) await forget(gone).catch(() => false)
          throw error
        })
        await forget(messageIds)
        renderAnswer(this, context, itemOf({ operation_id: operationId, chat_id: ref, deleted: messageIds }))
      })
    })

const pinCommand = (bot: BotMessenger, pin: boolean): Command => {
  const command = annotate(new Command(pin ? "pin" : "unpin"), {
    effects: REMOTE_WRITE,
    examples: botExamples(bot, `messages ${pin ? "pin" : "unpin"} Team 101`),
  })
    .description(pin ? "pin a message in a chat; quietly unless --notify" : "unpin a message in a chat")
    .argument("<chat>", "a chat id, user:<id> for a person, or the title of a chat this bot has seen")
    .argument("<message>", "message id")
  if (pin) command.option("--notify", "tell the chat's members")
  return command.action(async function (this: Command, chat: string, messageId: string) {
    const context = botContext(this, bot)
    const ref = context.chatRef(chat)
    const notify = this.opts<{ notify?: boolean }>().notify === true
    await context.run(async (events) => {
      const adapter = await context.authenticated({ events })
      const operationId = newOperationId()
      const key = pin ? "bot.messages.pin" : "bot.messages.unpin"
      await guardedWrite(context.guard(), { operationId, chatId: ref, kind: "pin", key, messageId }, () =>
        pin
          ? botCan(adapter, "pin", bot, "pin messages")(ref, messageId, { notify })
          : botCan(adapter, "unpin", bot, "unpin messages")(ref, messageId),
      )
      renderAnswer(
        this,
        context,
        itemOf({ operation_id: operationId, chat_id: ref, message_id: messageId, pinned: pin }),
      )
    })
  })
}

/** `bot messages`: the bot's own messages, under the names the personal account uses. */
export const botMessagesCommand = (bot: BotMessenger): Command =>
  new Command("messages")
    .description("the messages in the chats this bot is in")
    .addCommand(sendCommand(bot))
    .addCommand(listCommand(bot))
    .addCommand(showCommand(bot))
    .addCommand(editCommand(bot))
    .addCommand(deleteCommand(bot))
    .addCommand(pinCommand(bot, true))
    .addCommand(pinCommand(bot, false))
