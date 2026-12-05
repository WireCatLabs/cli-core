/**
 * The code domain's records as a source gives them (docs/dev/CODE.md): a repository, its refs, revisions, changes,
 * reviews, comments, releases and relations, in the store's neutral nouns, so a GitLab merge request and a Gerrit
 * change land where a GitHub pull request does. Times are epoch milliseconds; ids are the provider's, as text.
 */

export const CODE_STREAMS = [
  "repositories",
  "refs",
  "revisions",
  "changes",
  "reviews",
  "comments",
  "releases",
  "relations",
] as const
export type CodeStream = (typeof CODE_STREAMS)[number]

/** What a change holds beyond its card, each read in full by `part`. */
export const CODE_PARTS = ["files", "revisions", "reviews", "comments"] as const
export type CodePart = (typeof CODE_PARTS)[number]

export type CodeVcs = "git" | "hg" | "svn" | "p4"

/** Who wrote or did something, as the provider names them; a commit signature has no id, only a name and e-mail. */
export interface CodeActor {
  externalId?: string | null
  kind?: "user" | "bot" | "team" | "signature"
  login?: string | null
  name?: string | null
  email?: string | null
}

export interface CodeRepository {
  externalId: string
  nodeId?: string | null
  host: string
  /** `owner/name` on GitHub; a GitLab group path; a Perforce depot. */
  fullName: string
  vcs: CodeVcs
  defaultRef?: string | null
  visibility?: "public" | "private" | "internal" | null
  archived: boolean
  forkOf?: string | null
  description?: string | null
  language?: string | null
  license?: string | null
  url?: string | null
  createdAt?: number | null
  updatedAt?: number | null
  pushedAt?: number | null
}

export interface CodeRef {
  /** `branch:main`, `tag:v2.4`: unique within the repository. */
  externalId: string
  kind: "branch" | "tag" | "bookmark" | "stream" | "label"
  name: string
  /** The revision the ref points at now. */
  head: string
}

/** One revision with its parents and no files: they come from `files` or a linked clone. */
export interface CodeRevision {
  externalId: string
  author?: CodeActor | null
  authoredAt?: number | null
  committer?: CodeActor | null
  committedAt: number
  /** The message's first line. */
  title: string
  body?: string | null
  /** First parent first; `[]` for a root. */
  parents: string[]
  additions?: number | null
  deletions?: number | null
  filesCount?: number | null
  url?: string | null
}

/** A path a revision or a change touched, with line counts: never its contents or its diff. */
export interface CodeFile {
  path: string
  oldPath?: string | null
  status: "added" | "modified" | "removed" | "renamed" | "copied" | "changed"
  additions?: number | null
  deletions?: number | null
}

/** A change's card: its files, revisions, reviews and comments come from `part`. */
export interface CodeChange {
  externalId: string
  nodeId?: string | null
  number: number
  title: string
  body?: string | null
  status: "open" | "closed" | "merged"
  draft: boolean
  author?: CodeActor | null
  reviewDecision?: string | null
  sourceRef?: string | null
  /** A fork's repository id when the change comes from one. */
  sourceRepository?: string | null
  sourceRevision?: string | null
  targetRef?: string | null
  targetRevision?: string | null
  mergeRevision?: string | null
  createdAt: number
  updatedAt: number
  mergedAt?: number | null
  closedAt?: number | null
  additions?: number | null
  deletions?: number | null
  filesCount?: number | null
  revisionsCount?: number | null
  url?: string | null
  /**
   * Parts the provider gave with the card in the same request (GitHub's GraphQL nests them), each a complete list.
   * The store saves them as the change's queued read would, in the task's order up to the first part left out, so a
   * page of cards costs no request per change. A part left out (capped, or longer than the provider's page) is read
   * through `part` as before.
   */
  parts?: CodeGivenParts
}

export type CodeGivenParts = { [P in CodePart]?: CodePartRecords[P][] }

/** A revision as a change holds it, in the change's order. */
export interface CodeChangeRevision {
  revision: string
  position: number
}

export interface CodeReview {
  externalId: string
  change: string
  status: "approved" | "changes-requested" | "commented" | "dismissed" | "pending"
  author?: CodeActor | null
  body?: string | null
  revision?: string | null
  submittedAt?: number | null
  url?: string | null
}

export interface CodeComment {
  externalId: string
  /** One id space each at the provider. */
  kind: "conversation" | "line" | "revision" | "release"
  on: { type: "change" | "revision" | "release"; externalId: string }
  review?: string | null
  thread?: string | null
  replyTo?: string | null
  author?: CodeActor | null
  body: string
  path?: string | null
  side?: "left" | "right" | null
  line?: number | null
  startLine?: number | null
  originalLine?: number | null
  revision?: string | null
  originalRevision?: string | null
  outdated?: boolean | null
  url?: string | null
  createdAt: number
  updatedAt?: number | null
}

export interface CodeRelease {
  externalId: string
  tagName: string
  name?: string | null
  body?: string | null
  target?: string | null
  prerelease: boolean
  author?: CodeActor | null
  publishedAt?: number | null
  createdAt?: number | null
  url?: string | null
}

/** Only what the provider states and no other stream carries; relations by rule are made at save. */
export interface CodeRelation {
  kind: "closes" | "duplicate-of" | "review-requested" | "contains" | "reverts" | "same-user"
  from: { type: "change" | "revision" | "release" | "comment" | "review"; externalId: string }
  /**
   * `ref` names a code row as `<repository external id>/<external id>`, an identity by its external id, a tracker item
   * as `<provider>/<account external id>/<kind>/<external id>`. A comment as `from` is `<kind>/<external id>`.
   */
  to: { type: "change" | "revision" | "release" | "identity" | "tracker_item"; ref: string }
  createdAt?: number | null
}

export interface CodeRecords {
  repositories: CodeRepository
  refs: CodeRef
  revisions: CodeRevision
  changes: CodeChange
  reviews: CodeReview
  comments: CodeComment
  releases: CodeRelease
  relations: CodeRelation
}

export interface CodePartRecords {
  files: CodeFile
  revisions: CodeChangeRevision
  reviews: CodeReview
  comments: CodeComment
}

/** A record's id within its scope; a relation has none at the provider, so its ends make one. */
export const codeRecordId = (stream: CodeStream, record: object): string => {
  if (stream !== "relations") return (record as { externalId: string }).externalId
  const { kind, from, to } = record as CodeRelation
  return `${kind}:${from.type}:${from.externalId}:${to.type}:${to.ref}`
}

/** When the provider last changed a record, as far as the record says. */
export const codeRecordTime = (record: object): number | null => {
  const times = record as Partial<Record<"updatedAt" | "submittedAt" | "publishedAt" | "createdAt", number | null>>
  return times.updatedAt ?? times.submittedAt ?? times.publishedAt ?? times.createdAt ?? null
}

type CodeShapes = CodeRecords & { files: CodeFile; changeRevisions: CodeChangeRevision }
/** Each type's keys, all of them: `tsc` fails when a field is added to a type and not here, or named here wrongly. */
type AllKeys<T> = { [K in keyof T]: readonly (keyof T[K])[] }
type Complete<T, L extends AllKeys<T>> = {
  [K in keyof T]: Exclude<keyof T[K], L[K][number]> extends never
    ? L[K]
    : { missing: Exclude<keyof T[K], L[K][number]> }
}
const allKeys = <const L extends AllKeys<CodeShapes>>(keys: L & Complete<CodeShapes, L>) => keys

const ACTOR: readonly (keyof CodeActor)[] = ["externalId", "kind", "login", "name", "email"]
const KEYS: Record<keyof CodeShapes, readonly string[]> = allKeys({
  repositories: [
    "externalId",
    "nodeId",
    "host",
    "fullName",
    "vcs",
    "defaultRef",
    "visibility",
    "archived",
    "forkOf",
    "description",
    "language",
    "license",
    "url",
    "createdAt",
    "updatedAt",
    "pushedAt",
  ],
  refs: ["externalId", "kind", "name", "head"],
  revisions: [
    "externalId",
    "author",
    "authoredAt",
    "committer",
    "committedAt",
    "title",
    "body",
    "parents",
    "additions",
    "deletions",
    "filesCount",
    "url",
  ],
  changes: [
    "externalId",
    "nodeId",
    "number",
    "title",
    "body",
    "status",
    "draft",
    "author",
    "reviewDecision",
    "sourceRef",
    "sourceRepository",
    "sourceRevision",
    "targetRef",
    "targetRevision",
    "mergeRevision",
    "createdAt",
    "updatedAt",
    "mergedAt",
    "closedAt",
    "additions",
    "deletions",
    "filesCount",
    "revisionsCount",
    "url",
    "parts",
  ],
  reviews: ["externalId", "change", "status", "author", "body", "revision", "submittedAt", "url"],
  comments: [
    "externalId",
    "kind",
    "on",
    "review",
    "thread",
    "replyTo",
    "author",
    "body",
    "path",
    "side",
    "line",
    "startLine",
    "originalLine",
    "revision",
    "originalRevision",
    "outdated",
    "url",
    "createdAt",
    "updatedAt",
  ],
  releases: [
    "externalId",
    "tagName",
    "name",
    "body",
    "target",
    "prerelease",
    "author",
    "publishedAt",
    "createdAt",
    "url",
  ],
  relations: ["kind", "from", "to", "createdAt"],
  files: ["path", "oldPath", "status", "additions", "deletions"],
  changeRevisions: ["revision", "position"],
})
const NESTED: Record<string, readonly string[]> = {
  author: ACTOR,
  committer: ACTOR,
  on: ["type", "externalId"],
  from: ["type", "externalId"],
  to: ["type", "ref"],
}

/**
 * The first key a record holds that its type does not, at the top or inside an actor or a pointer: a provider's raw
 * field (`node_id`, `user`, a `head` object) that an adapter passed on would otherwise reach the store unread.
 */
export const unknownCodeField = (
  kind: CodeStream | "files" | "changeRevisions",
  record: object,
): string | undefined => {
  const allowed = KEYS[kind]
  for (const [key, value] of Object.entries(record)) {
    if (!allowed.includes(key)) return key
    const inner = NESTED[key]
    if (inner && value !== null && typeof value === "object" && !Array.isArray(value)) {
      const extra = Object.keys(value).find((one) => !inner.includes(one))
      if (extra) return `${key}.${extra}`
    }
  }
  return undefined
}

/** What is never stored (NEED-2954): file contents, diffs and patches, under any key that holds them. */
const FORBIDDEN = /patch|diff_?hunk|^diffs?$|^contents?$/i

/** The path of the first key the domain forbids, at any depth; `undefined` when there is none. */
export const forbiddenCodeField = (value: unknown, at = "$"): string | undefined => {
  if (Array.isArray(value)) {
    for (const [index, one] of value.entries()) {
      const found = forbiddenCodeField(one, `${at}[${index}]`)
      if (found) return found
    }
    return undefined
  }
  if (value === null || typeof value !== "object") return undefined
  for (const [key, one] of Object.entries(value)) {
    if (FORBIDDEN.test(key)) return `${at}.${key}`
    const found = forbiddenCodeField(one, `${at}.${key}`)
    if (found) return found
  }
  return undefined
}

/**
 * A copy without the keys the domain forbids, at any depth. An adapter runs its answers through it: `serviceApiCall`
 * removes only its `limits.removedFields`, and the store refuses a record that still holds one of these keys.
 */
export const withoutForbiddenCodeFields = <T>(value: T): T => {
  if (Array.isArray(value)) return value.map(withoutForbiddenCodeFields) as T
  if (value === null || typeof value !== "object") return value
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !FORBIDDEN.test(key))
      .map(([key, one]) => [key, withoutForbiddenCodeFields(one)]),
  ) as T
}
