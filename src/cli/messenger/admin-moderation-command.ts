import { CliError } from "@wirecat/cli-base"
import { annotate } from "@wirecat/cli-base/commands"
import { Command } from "commander"
import { describe, MAX_ACTIONS } from "../../moderation/check.js"
import { RULE_KEYS } from "../../moderation/rules.js"
import { dateWindow } from "../../services/moment.js"
import { grantsAuthorityWithinLimits, LOCAL_READ, LOCAL_WRITE, ownerOnlyOption, REMOTE_WRITE } from "../effects.js"
import { itemOf, renderAnswer, snakeKeys } from "../envelope.js"
import { answerOf } from "./ask.js"
import { renderItem } from "./chat-answers.js"
import { type Messenger, messengerContext } from "./context.js"

/** `chats rules show|set|unset`: the rules live in a file of this profile, and only the chat's id is asked of the messenger. */
export const rulesCommand = (messenger: Messenger): Command => {
  const rules = new Command("rules").description(
    "what `chats moderate` judges a group by, kept in a file of this profile",
  )
  annotate(rules.command("show"), { output: { entity: "chat_rules" }, effects: LOCAL_READ })
    .description("the group's rules; the defaults, marked not saved, if it has none yet")
    .argument("<chat>", messenger.chatArgument)
    .action(async function (this: Command, chat: string) {
      const context = messengerContext(this, messenger)
      renderItem(this, context, await context.withServices((services) => services.moderation.rules(chat)))
    })
  rules.addCommand(
    grantsAuthorityWithinLimits(
      annotate(new Command("set"), { output: { entity: "chat_rules" }, effects: LOCAL_WRITE }),
    )
      .description("change one rule; the group's first change writes every rule with its default")
      .argument("<chat>", messenger.chatArgument)
      .argument("<key>", `one of: ${RULE_KEYS.join(", ")}`)
      .argument("<value>", "the new value; a list is comma-separated")
      .action(async function (this: Command, chat: string, key: string, value: string) {
        const context = messengerContext(this, messenger)
        renderItem(this, context, await context.withServices((services) => services.moderation.set(chat, key, value)))
      }),
  )
  rules.addCommand(
    grantsAuthorityWithinLimits(
      annotate(new Command("unset"), { output: { entity: "chat_rules" }, effects: LOCAL_WRITE }),
    )
      .description("put one rule back to its default")
      .argument("<chat>", messenger.chatArgument)
      .argument("<key>", `one of: ${RULE_KEYS.join(", ")}`)
      .action(async function (this: Command, chat: string, key: string) {
        const context = messengerContext(this, messenger)
        renderItem(this, context, await context.withServices((services) => services.moderation.unset(chat, key)))
      }),
  )
  return rules
}

/**
 * **The one command that acts on a group's rules**: typing it is the consent
 * for what the rules name, within each action's level in the group's rules. Nothing watches groups
 * in the background.
 */
export const moderateCommand = (messenger: Messenger): Command =>
  annotate(new Command("moderate"), { output: { entity: "chat_moderation" }, effects: REMOTE_WRITE })
    .description("judge a group's new messages and members by its rules, and act as they allow")
    .argument("<chat>", messenger.chatArgument)
    .option("--since-time <time>", "judge what came after this ISO 8601 time, or 2h / 1d ago; the saved point stays")
    .option("--dry-run", "judge and plan; do nothing")
    .addOption(ownerOnlyOption("--allow-dangerous", "yes to every action whose level in the group's rules is ask"))
    .option("--max-actions <n>", `at most this many actions in one run; ${MAX_ACTIONS} if not given`)
    .action(async function (this: Command, chat: string) {
      const context = messengerContext(this, messenger)
      const options = this.opts<{
        sinceTime?: string
        dryRun?: boolean
        allowDangerous?: boolean
        maxActions?: string
      }>()
      const maxActions = options.maxActions === undefined ? MAX_ACTIONS : Number(options.maxActions)
      if (!Number.isInteger(maxActions) || maxActions < 0) {
        throw new CliError("validation_error", `--max-actions takes a whole number — got ${String(options.maxActions)}`)
      }
      const window = dateWindow(options.sinceTime === undefined ? {} : { sinceTime: options.sinceTime })
      const { chatId, rows, notes } = await context.withServices((services) =>
        services.moderation.moderate(chat, {
          ...(window.since === undefined ? {} : { since: window.since }),
          dryRun: options.dryRun === true,
          allowDangerous: options.allowDangerous === true,
          maxActions,
          confirm: async (finding) => {
            const answer = await answerOf(this, `${describe(finding)}? [y/N] `)
            if (answer === null) return undefined
            return /^\s*y(es)?\s*$/i.test(answer)
          },
        }),
      )
      renderAnswer(this, context, itemOf(snakeKeys({ chatId, rows }), { meta: window.meta }), () =>
        rows
          .map((row) =>
            [row.kind, row.personName ?? row.personId, row.rule, row.action, row.outcome, row.reason ?? ""]
              .join("  ")
              .trimEnd(),
          )
          .map((line) => `${line}\n`)
          .join(""),
      )
      for (const note of notes) context.renderer.note(note)
    })
