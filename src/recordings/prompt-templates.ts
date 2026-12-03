import { CliError } from "@wirecat/cli-base"
import type { StoredTemplate } from "../store/sqlite/templates.js"
import type { MessageStore } from "../store/store.js"
import {
  BUILT_IN_PROMPTS,
  builtInPrompt,
  checkPrompt,
  isPromptName,
  PROMPT_CHANNEL,
  PROMPT_LANGUAGES,
  PROMPT_PREFIX,
  PROMPT_SAMPLE,
  PROMPT_VARIABLES,
  promptKey,
  renderPrompt,
} from "./prompts.js"

const LANGUAGE = /^[a-z]{2}$/

/** The language a prompt command works on: the one given, else the owner's first. */
export const promptLanguage = (given: string | undefined, owner: string): string => {
  const language = (given ?? owner).trim().toLowerCase()
  if (!LANGUAGE.test(language))
    throw new CliError("validation_error", `${language} is not a language code; use two letters, such as en or ru`, {
      reason: "template.unknown-language",
      param: "--locale",
    })
  return language
}

export const refusePromptChannel = (key: string, channel: string | undefined) => {
  if (channel !== undefined && channel !== PROMPT_CHANNEL)
    throw new CliError("validation_error", `${key} is a prompt, kept on channel ai; leave out --channel`, {
      reason: "template.prompt-channel",
      param: "--channel",
    })
}

const ownRows = (store: MessageStore, key?: string) =>
  store.templates.list().filter((one) => one.channel === PROMPT_CHANNEL && (key === undefined || one.key === key))

/** Every prompt: each built-in in each shipped language, and each of the owner's own as saved. */
export const promptRows = (store: MessageStore) => {
  const stored = ownRows(store)
  const rowOf = (key: string, language: string) => stored.find((one) => one.key === key && one.language === language)
  const built = BUILT_IN_PROMPTS.flatMap((prompt) =>
    PROMPT_LANGUAGES.map((language) => {
      const row = rowOf(promptKey(prompt.name), language)
      return listed(promptKey(prompt.name), language, `${prompt.about} (output: ${prompt.output})`, row)
    }),
  )
  const own = stored
    .filter((one) => !builtInPrompt(one.key))
    .map((one) => listed(one.key, one.language, "your own prompt", one))
  return [...built, ...own]
}

const listed = (key: string, language: string, about: string, row: StoredTemplate | undefined) => ({
  key,
  channel: PROMPT_CHANNEL,
  language,
  about,
  renders: true,
  source: row ? ("stored" as const) : ("default" as const),
  updated_at: row ? new Date(row.updatedAt).toISOString() : null,
  updated_by: row?.updatedBy ?? null,
})

/** The body that applies to a prompt in one language, and where it comes from; throws when there is no such prompt. */
export const promptOf = (store: MessageStore, key: string, language: string, command: string) => {
  const row = store.templates.get({ key, channel: PROMPT_CHANNEL, language })
  const shipped = builtInPrompt(key)
  if (row) return { body: row.body, source: "stored" as const, row, shipped }
  if (shipped)
    return {
      body: shipped.bodies[language as "en" | "ru"] ?? shipped.bodies.en,
      source: "default" as const,
      row,
      shipped,
    }
  const other = ownRows(store, key).map((one) => one.language)
  throw new CliError(
    "not_found",
    other.length > 0
      ? `${key} has no ${language} text; it has ${other.join(", ")}. Pass --locale ${other[0]}, or add one: ${command} templates create ${key} --locale ${language} --file <file>`
      : `there is no prompt ${key}. See them: ${command} templates list channel:ai. Make it: ${command} templates create ${key} --file <file>`,
    { reason: "template.not-found" },
  )
}

/** Refuses a prompt name that is not `prompt/<lower-case-name>`. */
export const checkPromptKey = (key: string) => {
  if (!isPromptName(key))
    throw new CliError(
      "validation_error",
      `${key} is not a prompt name; a prompt is ${PROMPT_PREFIX}<name>, lower-case letters, digits and dashes, such as ${PROMPT_PREFIX}call-review`,
      { reason: "template.prompt-name" },
    )
}

/** A body that fails its check is refused with every reason, and the file to fix when there is one. */
export const refuseBadPrompt = async (key: string, body: string, file?: string) => {
  const problems = await checkPrompt(body)
  if (problems.length > 0)
    throw new CliError(
      "validation_error",
      `the prompt ${key} was not saved — ${problems.join("; ")}. The variables are ${Object.keys(PROMPT_VARIABLES).join(", ")}${
        file ? `. Fix ${file} and run the command again` : ""
      }`,
      { reason: "template.check-failed" },
    )
}

/** What the prompt renders to on a synthetic recording: a check of the text, not of a real call. */
export const previewPrompt = async (body: string) => {
  const problems = await checkPrompt(body)
  return { problems, text: problems.length > 0 ? "" : await renderPrompt(body, PROMPT_SAMPLE) }
}

/** The rules whose steps use this prompt; a prompt in use cannot be deleted. */
export const rulesUsing = (store: MessageStore, key: string): string[] =>
  store.recordingRules.list().flatMap((rule) => {
    const steps = (rule.body.steps ?? []) as { prompt?: string }[]
    return steps.some((step) => promptKey(step.prompt ?? "") === key) ? [rule.name] : []
  })
