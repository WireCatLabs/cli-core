import { CliError, singleLine } from "@wirecat/cli-base"
import { formatMeetingReference, type MeetingReference, parseMeetingReference } from "../meetings/index.js"
import { formatLocator, parseLocator } from "./locator.js"
import { TRACKER_KINDS, type TrackerKind } from "./tracker.js"

/**
 * One typed form for every kind of thing a link, a tag or an argument can name. The prefix makes a
 * wrong kind fail loudly instead of matching another row. Parts that are ids of someone else's system
 * are percent-encoded, as in a message locator, so no id can add a part.
 */
export type Reference =
  | { type: "message"; provider: string; account: string; chat: string; message: string }
  | { type: "chat"; provider: string; account: string; chat: string }
  | { type: "contact"; provider: string; id: string }
  /** One item of a tracker's copy in one account: `kind` is the tracker's (`issue`, `comment`), `id` its external id. */
  | { type: "tracker"; provider: string; account: string; kind: TrackerKind; id: string }
  /**
   * One row of a code host's copy in one account: `repository` is the repository's external id, `id` the row's own
   * (the repository's again for `kind` `repository`), so each kind names one id space.
   */
  | { type: "code"; provider: string; account: string; kind: CodeRefKind; repository: string; id: string }
  | { type: SimpleReference; id: string }
  /** A notes folder, or one subfolder of it: `path` is inside the folder, `null` the folder itself. */
  | { type: "folder"; id: string; path: string | null }
  | MeetingReference

/**
 * Things named by their store id (a task also by its key or the task package's id). `entity` is the name
 * before organizations and projects: it still parses, so an old file's reference resolves as not found. `agent` is an
 * agent of the `bots` table, `bot` a sender bot (`bot:` named agents before store version 78).
 */
export const SIMPLE_REFERENCES = [
  "note",
  "document",
  "person",
  "organization",
  "project",
  "task",
  "memory",
  "fact",
  "agent",
  "bot",
  "event",
  "invoice",
  "payment",
  "order",
  "deal",
  "lead",
  "pipeline",
  "product",
  "contract",
  "subscription",
  "wallet",
  "transaction",
  "entity",
] as const
export type SimpleReference = (typeof SIMPLE_REFERENCES)[number]

export type RefKindName = Exclude<Reference["type"], "entity">

/** What a `code:` ref names; a comment by its kind, each kind its own id space at the provider (docs/dev/CODE.md). */
export const CODE_REF_KINDS = [
  "repository",
  "revision",
  "ref",
  "change",
  "review",
  "release",
  "conversation-comment",
  "line-comment",
  "revision-comment",
  "release-comment",
] as const
export type CodeRefKind = (typeof CODE_REF_KINDS)[number]

/** @experimental */
export interface RefKindSpec<R extends Reference = Reference> {
  /** The word before the first colon: `chat`, `msg`, `document`. */
  prefix: string
  type: R["type"]
  /** For error texts: `chat:<provider>/<account>/<chat>`. */
  shape: string
  parse(rest: string, text: string): R
  format(reference: R): string
}

const malformed = (text: string, shape: string) =>
  new CliError("validation_error", `"${singleLine(text)}" is not a reference — expected ${shape}`, {
    reason: "ref.malformed",
  })

const decoded = (part: string, text: string, shape: string): string => {
  try {
    return decodeURIComponent(part)
  } catch {
    throw malformed(text, shape)
  }
}

const parts = (rest: string, count: number, text: string, shape: string) => {
  const split = rest.split("/")
  if (split.length !== count || split.some((part) => part === "")) throw malformed(text, shape)
  return split.map((part) => decoded(part, text, shape))
}

const encoded = (...values: string[]) => values.map(encodeURIComponent).join("/")

/** A subfolder spelled one way: no leading, trailing or doubled slash, and `.` for the folder itself. */
const folderPath = (path: string): string | null => {
  const clean = path
    .split("/")
    .filter((part) => part !== "" && part !== ".")
    .join("/")
  return clean === "" ? (path.trim() === "" ? "" : null) : clean
}

const TRACKER_SHAPE = "tracker:<provider>/<account>/<kind>/<id>"
const CODE_SHAPE = "code:<provider>/<account>/<kind>/<repository>/<id>, or code:<provider>/<account>/repository/<id>"
const MEETING_SHAPE = "meeting:<account>/<meeting>[/<transcript>[/<cue>]] with safe integer ids"

const kind = <R extends Reference>(spec: RefKindSpec<R>) => spec as unknown as RefKindSpec

/** `agent:claude` is an author's name, stored long before `agent:` named a row: only an id makes it a reference. */
const BY_NUMBER_ONLY: ReadonlySet<string> = new Set(["agent"])

const simple = (prefix: SimpleReference, type: SimpleReference = prefix) =>
  kind<{ type: SimpleReference; id: string }>({
    prefix,
    type,
    shape: BY_NUMBER_ONLY.has(prefix) ? `${prefix}:<number>` : `${prefix}:<id>`,
    parse: (rest, text) => {
      if (!rest.trim() || (BY_NUMBER_ONLY.has(prefix) && !/^[1-9]\d*$/.test(rest)))
        throw new CliError("validation_error", `"${singleLine(text)}" names no ${prefix}`, {
          reason: "ref.malformed",
        })
      return { type, id: rest }
    },
    format: (reference) => `${reference.type}:${reference.id}`,
  })

/** Prefixes still read and never offered: a sender bot's ref before store version 78. */
const ALIASES = new Set(["sender-bot"])

/** Every kind of reference. A new kind is one row here; nothing else switches on the prefix. @experimental */
export const REF_KINDS: readonly RefKindSpec[] = [
  kind<Extract<Reference, { type: "message" }>>({
    prefix: "msg",
    type: "message",
    shape: "msg:<provider>/<account>/<chat>/<message>",
    parse: (_, text) => {
      try {
        return { type: "message", ...parseLocator(text) }
      } catch {
        throw malformed(text, "msg:<provider>/<account>/<chat>/<message>")
      }
    },
    format: formatLocator,
  }),
  kind<Extract<Reference, { type: "chat" }>>({
    prefix: "chat",
    type: "chat",
    shape: "chat:<provider>/<account>/<chat>",
    parse: (rest, text) => {
      const [provider, account, chat] = parts(rest, 3, text, "chat:<provider>/<account>/<chat>") as [
        string,
        string,
        string,
      ]
      return { type: "chat", provider, account, chat }
    },
    format: ({ provider, account, chat }) => `chat:${encoded(provider, account, chat)}`,
  }),
  kind<Extract<Reference, { type: "contact" }>>({
    prefix: "contact",
    type: "contact",
    shape: "contact:<provider>/<id>",
    parse: (rest, text) => {
      const [provider, id] = parts(rest, 2, text, "contact:<provider>/<id>") as [string, string]
      return { type: "contact", provider, id }
    },
    format: ({ provider, id }) => `contact:${encoded(provider, id)}`,
  }),
  kind<Extract<Reference, { type: "tracker" }>>({
    prefix: "tracker",
    type: "tracker",
    shape: TRACKER_SHAPE,
    parse: (rest, text) => {
      const [provider, account, kind, id] = parts(rest, 4, text, TRACKER_SHAPE) as [string, string, TrackerKind, string]
      if (!(TRACKER_KINDS as readonly string[]).includes(kind)) throw malformed(text, TRACKER_SHAPE)
      return { type: "tracker", provider, account, kind, id }
    },
    format: ({ provider, account, kind, id }) => `tracker:${encoded(provider, account, kind, id)}`,
  }),
  kind<Extract<Reference, { type: "code" }>>({
    prefix: "code",
    type: "code",
    shape: CODE_SHAPE,
    parse: (rest, text) => {
      const own = rest.split("/")[2] === "repository"
      const [provider, account, kind, repository, id] = parts(rest, own ? 4 : 5, text, CODE_SHAPE) as [
        string,
        string,
        CodeRefKind,
        string,
        string | undefined,
      ]
      if (!(CODE_REF_KINDS as readonly string[]).includes(kind)) throw malformed(text, CODE_SHAPE)
      return { type: "code", provider, account, kind, repository, id: id ?? repository }
    },
    format: ({ provider, account, kind, repository, id }) =>
      kind === "repository"
        ? `code:${encoded(provider, account, kind, repository)}`
        : `code:${encoded(provider, account, kind, repository, id)}`,
  }),
  kind<Extract<Reference, { type: "folder" }>>({
    prefix: "folder",
    type: "folder",
    shape: "folder:<id>[/<path>]",
    parse: (rest, text) => {
      const slash = rest.indexOf("/")
      const id = decoded(slash < 0 ? rest : rest.slice(0, slash), text, "folder:<id>[/<path>]")
      const path = slash < 0 ? null : folderPath(decoded(rest.slice(slash + 1), text, "folder:<id>[/<path>]"))
      if (!id.trim() || path === "") throw malformed(text, "folder:<id>[/<path>]")
      return { type: "folder", id, path }
    },
    format: ({ id, path }) => (path === null ? `folder:${encodeURIComponent(id)}` : `folder:${encoded(id, path)}`),
  }),
  kind<MeetingReference>({
    prefix: "meeting",
    type: "meeting",
    shape: MEETING_SHAPE,
    parse: (_, text) => {
      try {
        return parseMeetingReference(text)
      } catch {
        throw malformed(text, MEETING_SHAPE)
      }
    },
    format: formatMeetingReference,
  }),
  simple("sender-bot" as SimpleReference, "bot"),
  ...SIMPLE_REFERENCES.map((prefix) => simple(prefix)),
]

const byPrefix = new Map(REF_KINDS.map((spec) => [spec.prefix, spec]))
const byType = new Map(REF_KINDS.map((spec) => [spec.type as string, spec]))

/** The prefixes people are told about: `entity` only still parses. */
const offered = REF_KINDS.map(({ prefix }) => prefix).filter((prefix) => prefix !== "entity" && !ALIASES.has(prefix))

const distance = (a: string, b: string): number => {
  let row = Array.from({ length: b.length + 1 }, (_, at) => at)
  for (const [i, x] of [...a].entries()) {
    const next = [i + 1]
    for (const [j, y] of [...b].entries())
      next.push(Math.min((row[j + 1] as number) + 1, (next[j] as number) + 1, (row[j] as number) + (x === y ? 0 : 1)))
    row = next
  }
  return row[b.length] as number
}

/** `doc` reads as `document`, not as `bot` one letter away: a typed start of a prefix wins over spelling. */
const nearest = (typed: string): string | undefined =>
  offered.find((prefix) => typed.length >= 2 && prefix.startsWith(typed)) ??
  offered
    .map((prefix) => ({ prefix, far: distance(typed, prefix) }))
    .filter(({ far }) => far <= 2)
    .sort((a, b) => a.far - b.far)[0]?.prefix

const unknownKind = (text: string, prefix: string, rest: string) => {
  const near = prefix === "" ? undefined : nearest(prefix)
  const kinds = offered.map((one) => `${one}:`).join(", ")
  const hint = near === undefined ? `; kinds: ${kinds}` : `; did you mean ${near}:${singleLine(rest)}? Kinds: ${kinds}`
  return new CliError("validation_error", `"${singleLine(text)}" is no kind of reference${hint}`, {
    reason: "ref.unknown-kind",
  })
}

export const formatReference = (reference: Reference): string =>
  (byType.get(reference.type) as RefKindSpec).format(reference)

export const parseReference = (text: string): Reference => {
  const reference = text.trim()
  const colon = reference.indexOf(":")
  const prefix = colon < 0 ? "" : reference.slice(0, colon)
  const rest = reference.slice(colon + 1)
  const spec = byPrefix.get(prefix)
  if (!spec) throw unknownKind(reference, prefix, rest)
  return spec.parse(rest, reference)
}

/** The stored spelling of a reference, so two spellings of one thing compare equal. @experimental */
export const canonicalReference = (text: string): string => formatReference(parseReference(text))

/**
 * Strict: the whole text is one reference of a known kind, with no space. A title such as "Note: plan" is not, so an
 * argument that takes either a reference or a title can tell them apart. The shape is checked only by parsing it.
 * @experimental
 */
export const looksLikeReference = (text: string): boolean => {
  const match = /^([a-z][a-z-]*):(\S+)$/.exec(text.trim())
  if (match === null || !byPrefix.has(match[1] as string)) return false
  return !BY_NUMBER_ONLY.has(match[1] as string) || /^[1-9]\d*$/.test(match[2] as string)
}
