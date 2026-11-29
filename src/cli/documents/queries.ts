import { parseLucene, type QueryRegistry, queryError, queryFieldsOf, validateQuery } from "@wirecat/cli-base/query"
import type { Command } from "commander"
import * as v from "valibot"
import { FACT_STATUSES, FACT_TYPES, MEMORY_KINDS, MEMORY_SCOPES, MEMORY_STATUSES } from "../../domain/knowledge.js"
import { note } from "../../entities/note.js"
import { wordsQueryOf } from "../../search/words-query.js"
import type { Fact, Memory } from "../../store/index.js"
import { answerEntity } from "../answer-entity.js"
import {
  LIST_QUERY_GUIDE,
  nativeField,
  type QueryWords,
  queryTerms,
  termField,
  typedQuery,
  withQuery,
} from "../list-query.js"

const registry = (
  entity: string,
  schema: v.GenericSchema,
  native: string[],
  examples: Record<string, string>,
): QueryRegistry => ({
  entity,
  backend: "native",
  fields: queryFieldsOf(schema, { native, examples }).map((field) =>
    field.native ? { ...field, operators: ["term", "phrase"] } : field,
  ),
})

export const folderRow = v.strictObject({
  id: v.string(),
  /** The folder as `folders add` named it; left out for a folder chosen before its name was kept. */
  name: v.optional(v.string()),
  /** Where the provider says it is, when the CLI gives a `folderPath`: a Disk path. */
  path: v.optional(v.string()),
})
export const mirrorRow = v.strictObject({ id: v.string(), path: v.string(), folder: v.string() })
export const tagRow = v.strictObject({ tag: v.string() })
export const linkRow = v.looseObject({
  id: v.string(),
  from: v.string(),
  to: v.nullable(v.string()),
  kind: v.string(),
  role: v.nullable(v.string()),
  confirmed: v.boolean(),
  origin: v.picklist(["file", "owner", "suggested", "message"]),
})
/** Who a document names, in every documents CLI: the provider's id of the account, the provider, and the person. */
export const IDENTITY_ROLES = ["owner", "last-editor"] as const
export const identityRow = v.looseObject({
  remote_id: v.nullable(v.string()),
  provider: v.string(),
  role: v.picklist(IDENTITY_ROLES),
  person: v.nullable(v.record(v.string(), v.unknown())),
})

/** The list queries of the shared documents commands: the same entities in every documents CLI. */
export const documentQueries = () => {
  return {
    folders: registry("selected_folder", folderRow, ["id"], { id: "id:FOLDER_ID" }),
    mirrors: registry("mirror", mirrorRow, ["id", "path", "folder"], {
      id: "id:example",
      path: 'path:"/example/notes"',
      folder: "folder:FOLDER_ID",
    }),
    tags: registry("document_tag", tagRow, ["tag"], { tag: "tag:budget" }),
    notes: registry("note", note, ["text"], { text: "text:review" }),
    links: registry("document_relationship", linkRow, ["id", "role", "origin", "confirmed"], {
      id: "id:1",
      role: "role:reviewer",
      origin: "origin:owner",
      confirmed: "confirmed:true",
    }),
    identities: registry("document_identity", identityRow, ["remote_id", "role"], {
      remote_id: "remote_id:example",
      role: "role:owner",
    }),
  }
}

export const bindQuery = (command: Command, query: QueryRegistry, schema: v.GenericSchema) =>
  answerEntity(withQuery(command, query), query.entity, schema)

export const termsOf = (words: string[], query: QueryRegistry, command: string) =>
  Object.fromEntries(queryTerms(words, query, command))

export const FACT_QUERY = {
  entity: "fact",
  backend: "native",
  fields: [
    termField("kind", "enum", "kind:decision", { values: FACT_TYPES }),
    termField("status", "enum", "status:proposed", { values: FACT_STATUSES }),
  ],
} as const satisfies QueryRegistry

export const MEMORY_QUERY = {
  entity: "memory",
  backend: "native",
  fields: [
    termField("kind", "enum", "kind:preference", { values: MEMORY_KINDS }),
    termField("status", "enum", "status:proposed", { values: MEMORY_STATUSES }),
    termField("scope", "enum", "scope:work", { values: MEMORY_SCOPES }),
  ],
} as const satisfies QueryRegistry

export const MEMORY_SEARCH_QUERY = {
  entity: "memory",
  backend: "native",
  fields: [
    nativeField({
      name: "text",
      type: "txt",
      operators: ["term", "phrase", "wildcard"],
      example: "text:reviews",
      relation: "words of the memory; a bare word means the same",
    }),
    termField("scope", "enum", "scope:work", { values: MEMORY_SCOPES }),
  ],
} as const satisfies QueryRegistry

/** A fact as cli-core's `fact` entity. */
export const factItem = ({ type, statement, source, confirmedBy, ...fact }: Fact) => ({
  ref: fact.ref,
  id: fact.id,
  kind: type,
  text: statement,
  status: fact.status,
  project: fact.project,
  subject: fact.subject,
  occurred_at: fact.occurredAt,
  supersedes: fact.supersedes,
  author: fact.author,
  model: fact.model,
  confirmed_by: confirmedBy,
  scope: fact.scope,
  origin: source,
  evidence: fact.evidence,
  created_at: fact.createdAt,
  updated_at: fact.updatedAt,
})

/** A memory as cli-core's `memory` entity. */
export const memoryItem = ({ body, ...memory }: Memory) => ({
  ref: memory.ref,
  id: memory.id,
  kind: memory.kind,
  text: body,
  subject: memory.subject,
  author: memory.author,
  model: memory.model,
  confidence: memory.confidence,
  status: memory.status,
  scope: memory.scope,
  supersedes: memory.supersedes,
  evidence: memory.evidence,
  last_verified_at: memory.lastVerifiedAt,
  created_at: memory.createdAt,
  updated_at: memory.updatedAt,
})

/**
 * `memories search`'s words and its `scope:` term: the store searches the words and filters the scope in one
 * query. Words join by AND, or by OR, and -word leaves memories out, as in every other search; scope: joins by AND.
 */
export const memorySearch = (
  words: QueryWords,
): { text: string; words: string[]; anyWord?: true; without?: string[]; scope?: Memory["scope"] } => {
  const command = "memories search"
  const context = { command, guide: LIST_QUERY_GUIDE }
  const ast = validateQuery(
    parseLucene(typedQuery(words), { defaultField: "text", ...context }),
    MEMORY_SEARCH_QUERY,
    context,
  )
  const top = ast.root.kind === "boolean" ? ast.root.clauses : [{ occur: "must" as const, node: ast.root }]
  let scope: Memory["scope"] | undefined
  const rest = top.filter(({ node, occur }) => {
    if (node.kind !== "predicate" || node.field !== "scope") return true
    if (occur !== "must")
      queryError("query.unsupported-placement", node.span, "join scope: to the words by AND", context)
    if (scope !== undefined) queryError("query.unsupported-placement", node.span, "scope only once here", context)
    scope = node.value.toLowerCase() as Memory["scope"]
    return false
  })
  if (rest.length === 0)
    queryError("query.missing-value", ast.root.span, "say which words to look for beside scope:", context)
  const query = wordsQueryOf(
    { kind: "boolean", clauses: rest, span: ast.root.span },
    'memories are found by their words: words, "phrases", OR and -word, and one scope:',
    ["text"],
  )
  return {
    text: query.words.join(" "),
    words: query.words,
    ...(query.anyWord ? { anyWord: true as const } : {}),
    ...(query.without.length ? { without: query.without } : {}),
    ...(scope === undefined ? {} : { scope }),
  }
}
