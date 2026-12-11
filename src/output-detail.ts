/**
 * How much of a found message or email an answer carries. The default is what an agent needs to name it, place it
 * and decide whether to read it: its reference, chat or thread, time, people and an excerpt, never its whole text.
 * `brief` keeps what tells hits apart; `full` adds the whole text and every provider field.
 */
export type Detail = "brief" | "default" | "full"

export const DETAILS = ["brief", "full"] as const

/** Message fields mail never has and a messenger hit rarely fills; a null one is noise. */
const RARELY_SET = ["editedAt", "replyTo", "forwardedFrom", "reactions"]

const BRIEF = ["locator", "chatTitle", "timestamp", "senderName", "excerpt", "score"]
/** A messenger answer's hit (`message.hit`): already cut to an excerpt, so only `brief` changes it. */
const SNAKE_BRIEF = ["ref", "chat_title", "timestamp", "sender_name", "excerpt", "score"]

/**
 * A listed message (`messages list`) has no excerpt to stand for its text, so `brief` keeps the text and what an
 * agent's next step reads or acts on: who wrote it and how to reach them, what it answers, what it links or carries.
 */
const MESSAGE_BRIEF = [
  "ref",
  "id",
  "chat_title",
  "timestamp",
  "sender_id",
  "sender_name",
  "sender_username",
  "sender_is_me",
  "text",
  "transcript",
  "anchor",
  "attachments",
  "reply_to",
  "reply_to_id",
  "forwarded_from",
  "thread_id",
  "email",
]
const ATTACHMENT_BRIEF = ["kind", "url", "name", "title", "local_path", "contact", "buttons"]
const QUOTED_BRIEF = ["id", "sender_id", "sender_name", "text"]
const EMAIL_BRIEF = ["subject", "from", "to", "cc", "bcc", "thread"]

type Item = Record<string, unknown>

const isRecord = (value: unknown): value is Item => typeof value === "object" && value !== null

const isSnakeHit = (value: unknown): boolean =>
  isRecord(value) && typeof value.ref === "string" && typeof value.excerpt === "string"

/** A message as `messageItem` answers it: every one carries its chat and its attachments, even none. */
const isMessageRow = (value: unknown): boolean =>
  isRecord(value) &&
  typeof value.ref === "string" &&
  value.chat_id !== undefined &&
  typeof value.timestamp === "string" &&
  Array.isArray(value.attachments)

const isHit = (value: unknown): value is Item =>
  isSnakeHit(value) ||
  isMessageRow(value) ||
  (isRecord(value) && typeof value.locator === "string" && typeof value.text === "string")

const picked = (hit: Item, keys: readonly string[]): Item =>
  Object.fromEntries(keys.flatMap((key) => (hit[key] === undefined || hit[key] === null ? [] : [[key, hit[key]]])))

const briefMessage = (message: Item): Item => {
  const kept = picked(message, MESSAGE_BRIEF)
  if (kept.sender_is_me === false) delete kept.sender_is_me
  const attachments = (message.attachments as unknown[]).filter(isRecord).map((one) => picked(one, ATTACHMENT_BRIEF))
  if (attachments.length) kept.attachments = attachments
  else delete kept.attachments
  for (const key of ["reply_to", "forwarded_from"]) if (isRecord(kept[key])) kept[key] = picked(kept[key], QUOTED_BRIEF)
  if (isRecord(kept.email)) kept.email = picked(kept.email, EMAIL_BRIEF)
  // The message's own public link (Telegram's t.me/…) is what a person opens; the rest of the block is counters.
  const link = isRecord(message.provider_metadata) ? message.provider_metadata.link : undefined
  if (typeof link === "string") kept.provider_metadata = { link }
  return kept
}

const shaped = (hit: Item, detail: Detail): Item => {
  if (isSnakeHit(hit)) return detail === "brief" ? picked(hit, SNAKE_BRIEF) : hit
  if (isMessageRow(hit)) return detail === "brief" ? briefMessage(hit) : hit
  if (detail === "brief") return picked(hit, BRIEF)
  const { text, providerMetadata, ...rest } = hit
  for (const key of RARELY_SET) if (rest[key] === null) delete rest[key]
  // An email's people are in `email`; the provider block repeated its cc and bcc.
  const metadata = rest.email ? undefined : providerMetadata
  return {
    ...rest,
    ...(typeof rest.excerpt === "string" ? {} : { text }),
    ...(metadata === undefined ? {} : { providerMetadata: metadata }),
  }
}

/**
 * Flags whose absence already says `false`. A tri-state one keeps its `false`: `read`, `flagged`, `is_bot` and
 * `outgoing` are `null` when unknown, and `muted`, `archived` and `marked_unread` absent where the messenger does not
 * say, so their `false` is a fact.
 */
const ABSENT_IS_FALSE = new Set([
  "sender_is_me",
  "sender_is_chat",
  "starred",
  "anchor",
  "bulk",
  "new_sender",
  "demoted",
  "hidden",
  "deleted",
  "custom",
  "primary",
  "subject_is_owner",
  "events_truncated",
  "kept_because_failed",
])

/** An agent's read is answered in `agentView`; options may follow, none yet. */
export type AgentViewOptions = Record<string, never>

const isPlain = (value: unknown): value is Item =>
  isRecord(value) && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value))

const isEmpty = (value: unknown): boolean =>
  value === null ||
  value === undefined ||
  (Array.isArray(value) && value.length === 0) ||
  (isPlain(value) && Object.keys(value).length === 0)

// Only an entity record — one with a `ref`, and what it holds — loses its empty fields: an empty field of a report, a
// check or a count, or an empty result list, is the answer itself, and an agent reads its absence as no answer.
const leaned = (value: unknown, inRecord = false): unknown => {
  if (Array.isArray(value)) return value.map((inner) => leaned(inner, inRecord))
  if (!isPlain(value)) return value
  const record = inRecord || typeof value.ref === "string"
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, inner]) => {
      const kept = leaned(inner, record)
      return record && (isEmpty(kept) || (kept === false && ABSENT_IS_FALSE.has(key))) ? [] : [[key, kept]]
    }),
  )
}

/**
 * An answer as an agent gets it: inside an entity record of `items` or `item` (one with a `ref`), a field with no value
 * is left out — `null`, `[]`, `{}`, and a flag's `false`. `page`, `next`, `meta` and every other field stay whole. Only
 * for a command that answers records (`answersRecords`): a report that carries a `ref` keeps its empty lists.
 */
export const agentView = <T>(value: T): T => {
  if (Array.isArray(value)) return leaned(value) as T
  if (!isPlain(value)) return value
  if (Array.isArray(value.items)) return { ...value, items: leaned(value.items) } as T
  if ("item" in value) return { ...value, item: leaned(value.item) } as T
  return value
}

/** `value` with every found message in it, at the top or in `items`, cut to `detail`; anything else unchanged. */
export const atDetail = <T>(value: T, detail: Detail = "default"): T => {
  if (detail === "full") return value
  if (Array.isArray(value)) return value.map((item) => (isHit(item) ? shaped(item, detail) : item)) as T
  if (isHit(value)) return shaped(value, detail) as T
  if (typeof value === "object" && value !== null && Array.isArray((value as Item).items))
    return { ...(value as Item), items: atDetail((value as Item).items, detail) } as T
  return value
}
