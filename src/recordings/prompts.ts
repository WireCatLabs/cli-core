import { createHash } from "node:crypto"
import { safeLiquid } from "../render/liquid.js"
import type { TemplateStore } from "../store/sqlite/templates.js"
import type { OUTPUT_SHAPES } from "./rule.js"

export const PROMPT_CHANNEL = "ai"
export const PROMPT_PREFIX = "prompt/"
const PROMPT_KEY = /^prompt\/[a-z0-9][a-z0-9-]{0,47}$/

export const isPromptKey = (key: string) => key.startsWith(PROMPT_PREFIX)
export const isPromptName = (key: string) => PROMPT_KEY.test(key)
export const promptKey = (name: string) => `${PROMPT_PREFIX}${name}`

export interface BuiltInPrompt {
  name: string
  output: (typeof OUTPUT_SHAPES)[number]
  about: string
  bodies: Record<"en" | "ru", string>
}

const PARTICIPANTS = {
  en: `Participants:
{% for person in participants %}- {{ person.name }}{% if person.role %} ({{ person.role }}){% endif %}
{% endfor %}{% if client %}Client: {{ client.name }}{% if client.organization %}, {{ client.organization }}{% endif %}
{% endif %}{% if deal %}Open deal: {{ deal.title }}, stage {{ deal.stage }}{% if deal.amount %}, amount {{ deal.amount }}{% endif %}
{% endif %}`,
  ru: `Участники:
{% for person in participants %}- {{ person.name }}{% if person.role %} ({{ person.role }}){% endif %}
{% endfor %}{% if client %}Клиент: {{ client.name }}{% if client.organization %}, {{ client.organization }}{% endif %}
{% endif %}{% if deal %}Открытая сделка: {{ deal.title }}, этап {{ deal.stage }}{% if deal.amount %}, сумма {{ deal.amount }}{% endif %}
{% endif %}`,
}

const HEAD = {
  en: `{{ recording.kind }} "{{ recording.title }}", {{ recording.started_at }}, {{ recording.minutes }} min.
${PARTICIPANTS.en}`,
  ru: `{{ recording.kind }} «{{ recording.title }}», {{ recording.started_at }}, {{ recording.minutes }} мин.
${PARTICIPANTS.ru}`,
}

const TRANSCRIPT = {
  en: `
Transcript:
{{ transcript }}`,
  ru: `
Расшифровка:
{{ transcript }}`,
}

/** cli-core's own prompts; `templates reset` brings the shipped text back. */
export const BUILT_IN_PROMPTS: BuiltInPrompt[] = [
  {
    name: "call-summary",
    output: "note",
    about: "what was said, and the next steps",
    bodies: {
      en: `Summarise this conversation for the person who had it: what was discussed and agreed, in a few sentences, and the next steps with who does what and by when, when the speakers said so.
${HEAD.en}${TRANSCRIPT.en}`,
      ru: `Кратко перескажи разговор для того, кто в нем участвовал: что обсудили и о чем договорились, в нескольких предложениях, и следующие шаги: кто, что и к какому сроку, если это прозвучало.
${HEAD.ru}${TRANSCRIPT.ru}`,
    },
  },
  {
    name: "next-steps",
    output: "note",
    about: "only the commitments: who does what, and when",
    bodies: {
      en: `List only the commitments made in this conversation: who promised what, and by when. Leave out everything else. The overview is one sentence.
${HEAD.en}${TRANSCRIPT.en}`,
      ru: `Перечисли только обязательства из разговора: кто что пообещал и к какому сроку. Все остальное пропусти. Обзор в одно предложение.
${HEAD.ru}${TRANSCRIPT.ru}`,
    },
  },
  {
    name: "crm-note",
    output: "text",
    about: "a short neutral note for a CRM card, at most 1,000 characters",
    bodies: {
      en: `Write a short, neutral note about this conversation for the client's CRM card, at most 1,000 characters: the client's need, what was agreed, and the next step. No greetings and no opinions about people. Speech recognition gets numbers wrong: check every price and sum against the rest of the conversation and the deal, and write a number you doubt as doubtful ("1.5 million? unclear in the recording") instead of stating it. Take the next step from the end of the call: who does what, when and through which channel, and if a time changed during the call, give the last one and mark it to confirm. Do not mark a number as doubtful when the call confirms it again, but check numbers against each other (profit is not above turnover, payback is price divided by profit) and mark the one that does not fit. Write only what was said in this call and leave out personal requests unrelated to the deal.
${HEAD.en}${TRANSCRIPT.en}`,
      ru: `Напиши короткую нейтральную заметку о разговоре для карточки клиента в CRM, не длиннее 1000 символов: что нужно клиенту, о чем договорились, следующий шаг. Без приветствий и оценок людей. Распознавание речи ошибается в числах: сверь каждую цену и сумму с остальным разговором и со сделкой; сомнительное число не утверждай, а пометь как сомнительное («1,5 млн? в записи неразборчиво»). Следующий шаг бери из конца разговора: кто, что, когда и через какой канал делает, а если время менялось по ходу разговора, укажи последнее и пометь, что его нужно подтвердить. Не помечай число как сомнительное, если в разговоре его подтвердили еще раз, но сверяй числа между собой (прибыль не больше оборота, окупаемость равна цене, деленной на прибыль) и пометь то, которое не сходится. Пиши только то, что сказали в этом разговоре, и не включай личные просьбы, не связанные со сделкой.
${HEAD.ru}${TRANSCRIPT.ru}`,
    },
  },
  {
    name: "meeting-minutes",
    output: "text",
    about: "the minutes of a group meeting: decisions, open questions, owners",
    bodies: {
      en: `Write the minutes of this meeting in Markdown: the decisions made, the open questions, and who owns each next step.
${HEAD.en}${TRANSCRIPT.en}`,
      ru: `Составь протокол встречи в Markdown: принятые решения, открытые вопросы и ответственный за каждый следующий шаг.
${HEAD.ru}${TRANSCRIPT.ru}`,
    },
  },
  {
    name: "action-items",
    output: "tasks",
    about: "the tasks, with a due date and assignee when the speakers named them",
    bodies: {
      en: `List the tasks that came out of this conversation. Give a due date and an assignee only when a speaker named them; never guess.
${HEAD.en}${TRANSCRIPT.en}`,
      ru: `Перечисли задачи, которые появились после разговора. Срок и исполнителя указывай, только если их назвали; не угадывай.
${HEAD.ru}${TRANSCRIPT.ru}`,
    },
  },
]

export const PROMPT_LANGUAGES = ["en", "ru"] as const

export const builtInPrompt = (key: string) => BUILT_IN_PROMPTS.find((one) => promptKey(one.name) === key)

/** The variables a prompt may use, with what each holds. */
export const PROMPT_VARIABLES: Record<string, string> = {
  transcript: "the turns with speaker roles, cut to the step's limit from the start and the end",
  recording: "source, kind, title, started_at, minutes, direction, language",
  participants: "a list of name, role, email, phone",
  client: "the client's person: name, organization, tags, crm; empty when not known",
  deal: "the client's one open deal: title, stage, amount; empty when none or several",
  previous: "this rule's last outputs for the same client, newest first",
  steps: "the earlier steps' outputs in this run, by step id",
}

/** A synthetic recording with a client and a deal: what `templates preview` renders a prompt on. */
export const PROMPT_SAMPLE = {
  transcript: "Manager: Good morning, this is Acme Test.\nClient: Hello, I am calling about the order.",
  recording: {
    source: "beeline",
    kind: "call",
    title: "Call with +1 555 0100",
    started_at: "2026-12-03 10:15",
    minutes: 12,
    direction: "in",
    language: "en",
  },
  participants: [
    { name: "Sam Seller", role: "manager", email: "sam@acme-test.org", phone: null },
    { name: "Casey Client", role: "client", email: null, phone: "+15550100" },
  ],
  client: { name: "Casey Client", organization: "Example Test Ltd", tags: ["client"], crm: null },
  deal: { title: "Order 42", stage: "Proposal", amount: 1200 },
  previous: [{ at: "2026-11-20", text: "Asked for a quote." }],
  steps: { summary: { overview: "The client asked about the order.", next_steps: ["Send the quote"] } },
}

/** A recording WireCat knows little about: no client, no deal, nothing earlier. A prompt must render on it too. */
const BARE = { ...PROMPT_SAMPLE, participants: [], client: null, deal: null, previous: [], steps: {} }

const LIMITS = { parse: 20_000, memory: 5_000_000, milliseconds: 1_000 }

/** Renders a prompt over its view; throws the renderer's error. */
export const renderPrompt = (body: string, view: Record<string, unknown>): Promise<string> =>
  safeLiquid(LIMITS).parseAndRender(body, view)

/** Why a prompt cannot be saved: it fails on a full recording, or on one with no client or deal. */
export const checkPrompt = async (body: string): Promise<string[]> => {
  if (body.trim() === "") return ["the prompt is empty"]
  const problems: string[] = []
  for (const [name, view] of [
    ["a recording with a client and a deal", PROMPT_SAMPLE],
    ["a recording with no known client or deal", BARE],
  ] as const) {
    try {
      await renderPrompt(body, view)
    } catch (error) {
      problems.push(`it does not render on ${name}: ${(error as Error).message}`)
    }
  }
  return problems
}

/** A short hash of the body a run used, or `shipped`; an output keeps it so any version can be found again. */
export const promptVersion = (body: string, shipped: string | undefined) =>
  body === shipped ? "shipped" : createHash("sha256").update(body).digest("hex").slice(0, 12)

/** The body that applies: the owner's in that language, else the shipped one, else the owner's in another language. */
export const promptBody = (templates: TemplateStore, name: string, language: string): string | undefined => {
  const key = promptKey(name)
  const own = templates.get({ key, channel: PROMPT_CHANNEL, language })
  if (own) return own.body
  const shipped = builtInPrompt(key)
  if (shipped) return shipped.bodies[language as "en" | "ru"] ?? shipped.bodies.en
  return templates.list().find((one) => one.key === key && one.channel === PROMPT_CHANNEL)?.body
}

export const promptExists = (templates: TemplateStore) => {
  const own = new Set(templates.list().flatMap((one) => (one.channel === PROMPT_CHANNEL ? [one.key] : [])))
  return (name: string) => own.has(promptKey(name)) || builtInPrompt(promptKey(name)) !== undefined
}
