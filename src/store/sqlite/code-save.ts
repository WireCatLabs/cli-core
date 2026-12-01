import type {
  CodeChange,
  CodeComment,
  CodeRecords,
  CodeRef,
  CodeRelation,
  CodeRelease,
  CodeRepository,
  CodeReview,
  CodeRevision,
  CodeStream,
} from "../../domain/code.js"
import type { CacheDatabase } from "../driver.js"
import { fold, normalize } from "../normalize.js"
import {
  checkCodeRecord,
  identityOf,
  queueTask,
  repositoryRowOf,
  resolveRelations,
  upsertRow,
  type Values,
} from "./code-rows.js"

/** The type a pointer to each kind of row carries. */
const TYPES = {
  change: "code_change",
  revision: "code_revision",
  release: "code_release",
  comment: "code_comment",
  review: "code_review",
  identity: "code_identity",
  tracker_item: "tracker_item",
} as const

type Target = keyof typeof TYPES

/** A change, revision or release of one repository by its provider id. */
const rowIn = (
  database: CacheDatabase,
  target: "change" | "revision" | "release",
  repositoryId: number,
  id: string,
) => {
  const row = database
    .prepare(`SELECT id FROM ${TYPES[target]}s WHERE repository_id = ? AND external_id = ?`)
    .get(repositoryId, id)
  return row ? Number(row.id) : null
}

/** Saves the text's searchable copy from the stored row, when the read left a part of it out. */
const refreshText = (database: CacheDatabase, table: string, id: number, columns: readonly string[]) => {
  const row = database.prepare(`SELECT ${columns.join(", ")} FROM ${table} WHERE id = ?`).get(id)
  const text = columns.map((column) => row?.[column]).filter((part): part is string => typeof part === "string")
  database.prepare(`UPDATE ${table} SET normalized_text = ? WHERE id = ?`).run(normalize(text.join("\n")), id)
}

/** A text's searchable copy, or `undefined` when a part of it was left out and it is made from the stored row. */
const textOf = (...parts: (string | null | undefined)[]) =>
  parts.some((part) => part === undefined) ? undefined : normalize(parts.filter(Boolean).join("\n"))

/** One page of one stream, saved in the caller's transaction; answers how many rows changed. */
export const saveCodeRecords = <S extends CodeStream>(
  database: CacheDatabase,
  account: { id: number; provider: string },
  stream: S,
  repository: string | null,
  records: readonly CodeRecords[S][],
  now: number,
): number => {
  for (const record of records) checkCodeRecord(stream, record)
  // A relation names a code row as `<repository external id>/<external id>`, a comment's id as `<kind>/<id>`.
  const accountId = account.id
  const scope = stream === "repositories" ? undefined : repositoryRowOf(database, accountId, repository)
  const repositoryId = scope?.id as number
  const who = (actor: Parameters<typeof identityOf>[2]) => identityOf(database, accountId, actor, now)
  const repositoryOf = (externalId: string) => {
    const row = database
      .prepare("SELECT id FROM code_repositories WHERE account_id = ? AND external_id = ?")
      .get(accountId, externalId)
    return row ? Number(row.id) : undefined
  }
  const relationTarget = (target: Target, ref: string): number | null => {
    if (target === "tracker_item") return null
    if (target === "identity") {
      const row = database
        .prepare("SELECT id FROM code_identities WHERE account_id = ? AND external_id = ?")
        .get(accountId, ref)
      return row ? Number(row.id) : null
    }
    const slash = ref.indexOf("/")
    const inRepository = slash > 0 ? repositoryOf(ref.slice(0, slash)) : undefined
    if (inRepository === undefined || (target !== "change" && target !== "revision" && target !== "release"))
      return null
    return rowIn(database, target, inRepository, ref.slice(slash + 1))
  }
  const relationSource = (target: CodeRelation["from"]["type"], externalId: string): number | null => {
    if (target === "comment") {
      const [kind, ...rest] = externalId.split("/")
      const row = database
        .prepare("SELECT id FROM code_comments WHERE repository_id = ? AND kind = ? AND external_id = ?")
        .get(repositoryId, kind ?? "", rest.join("/"))
      return row ? Number(row.id) : null
    }
    if (target === "review") {
      const row = database
        .prepare(
          "SELECT v.id FROM code_reviews v JOIN code_changes c ON c.id = v.change_id " +
            "WHERE c.repository_id = ? AND v.external_id = ?",
        )
        .get(repositoryId, externalId)
      return row ? Number(row.id) : null
    }
    return rowIn(database, target, repositoryId, externalId)
  }
  /** Points the comments and relations that named a row before it was stored at it. */
  const pointAt = (target: "change" | "revision" | "release", externalId: string, id: number) => {
    database
      .prepare(
        "UPDATE code_comments SET commentable_id = ? WHERE repository_id = ? AND commentable_type = ? " +
          "AND commentable_external_id = ? AND commentable_id IS NULL",
      )
      .run(id, repositoryId, TYPES[target], externalId)
    resolveRelations(database, accountId, TYPES[target], `${repository}/${externalId}`, id)
  }
  const common = (values: Values): Values => ({ ...values, account_id: accountId, seen_at: now, updated_at: now })
  const options = (extra: Values = {}) => ({ insertOnly: { created_at: now, ...extra }, revive: true })
  let changed = 0

  for (const record of records) {
    if (stream === "repositories") {
      const one = record as CodeRepository
      const text = textOf(one.fullName, one.description)
      const saved = upsertRow(
        database,
        "code_repositories",
        ["account_id", "external_id"],
        common({
          provider: account.provider,
          external_id: one.externalId,
          node_id: one.nodeId,
          host: one.host,
          full_name: one.fullName,
          full_name_folded: fold(one.fullName),
          vcs: one.vcs,
          default_ref: one.defaultRef,
          visibility: one.visibility,
          archived: one.archived,
          fork_of_external_id: one.forkOf,
          description: one.description,
          normalized_text: text,
          language: one.language,
          license: one.license,
          url: one.url,
          external_created_at: one.createdAt,
          external_updated_at: one.updatedAt,
          pushed_at: one.pushedAt,
        }),
        options({ normalized_text: normalize(one.fullName) }),
      )
      changed += Number(saved.changed)
      if (text === undefined && saved.changed)
        refreshText(database, "code_repositories", saved.id, ["full_name", "description"])
      // The repository's own read answered it: readable again, unless the owner took it out of scope.
      changed += Number(
        database
          .prepare(
            "UPDATE code_repositories SET status = 'active', status_changed_at = ?, updated_at = ? " +
              "WHERE id = ? AND status = 'inaccessible'",
          )
          .run(now, now, saved.id).changes,
      )
    }

    if (stream === "refs") {
      const one = record as CodeRef
      const saved = upsertRow(
        database,
        "code_refs",
        ["repository_id", "external_id"],
        common({ repository_id: repositoryId, external_id: one.externalId, kind: one.kind, name: one.name }),
        options(),
      )
      const head = database
        .prepare("SELECT id, revision_external_id FROM code_ref_heads WHERE ref_id = ? AND ended_at IS NULL")
        .get(saved.id)
      if (head?.revision_external_id !== one.head) {
        if (head) database.prepare("UPDATE code_ref_heads SET ended_at = ? WHERE id = ?").run(now, Number(head.id))
        const revision = rowIn(database, "revision", repositoryId, one.head)
        database
          .prepare(
            "INSERT INTO code_ref_heads (ref_id, revision_external_id, revision_id, observed_at, created_at) " +
              "VALUES (?, ?, ?, ?, ?)",
          )
          .run(saved.id, one.head, revision, now, now)
        // A new head the store lacks is where the revisions walk starts; one it holds has its history below it.
        if (revision === null) queueTask(database, accountId, repositoryId, { task: "walk", externalId: one.head }, now)
      }
      changed += Number(saved.changed || head?.revision_external_id !== one.head)
    }

    if (stream === "revisions") {
      const one = record as CodeRevision
      const saved = upsertRow(
        database,
        "code_revisions",
        ["repository_id", "external_id"],
        common({
          repository_id: repositoryId,
          external_id: one.externalId,
          author_identity_id: who(one.author),
          author_name: one.author === undefined ? undefined : (one.author?.name ?? null),
          author_email: one.author === undefined ? undefined : (one.author?.email ?? null),
          authored_at: one.authoredAt,
          committer_identity_id: who(one.committer),
          committer_name: one.committer === undefined ? undefined : (one.committer?.name ?? null),
          committer_email: one.committer === undefined ? undefined : (one.committer?.email ?? null),
          committed_at: one.committedAt,
          title: one.title,
          title_folded: fold(one.title),
          body: one.body,
          normalized_text: textOf(one.title, one.body),
          additions: one.additions,
          deletions: one.deletions,
          files_count: one.filesCount,
          url: one.url,
        }),
        options({ normalized_text: normalize(one.title) }),
      )
      changed += Number(saved.changed)
      if (one.body === undefined && saved.changed) refreshText(database, "code_revisions", saved.id, ["title", "body"])
      // A revision's parents never change: written with its first read, kept after.
      const hasParents = database.prepare("SELECT 1 FROM code_revision_parents WHERE revision_id = ?").get(saved.id)
      if (!hasParents)
        for (const [position, parent] of one.parents.entries())
          database
            .prepare(
              "INSERT INTO code_revision_parents (revision_id, position, repository_id, parent_external_id, parent_id) " +
                "VALUES (?, ?, ?, ?, ?)",
            )
            .run(saved.id, position, repositoryId, parent, rowIn(database, "revision", repositoryId, parent))
      database
        .prepare(
          "UPDATE code_revision_parents SET parent_id = ? WHERE repository_id = ? AND parent_external_id = ? " +
            "AND parent_id IS NULL",
        )
        .run(saved.id, repositoryId, one.externalId)
      database
        .prepare(
          "UPDATE code_ref_heads SET revision_id = ? WHERE revision_external_id = ? AND revision_id IS NULL " +
            "AND ref_id IN (SELECT id FROM code_refs WHERE repository_id = ?)",
        )
        .run(saved.id, one.externalId, repositoryId)
      database
        .prepare(
          "UPDATE code_change_revisions SET revision_id = ? WHERE repository_id = ? AND revision_external_id = ? " +
            "AND revision_id IS NULL",
        )
        .run(saved.id, repositoryId, one.externalId)
      pointAt("revision", one.externalId, saved.id)
      const files = database
        .prepare("SELECT files_status, files_queued FROM code_revisions WHERE id = ?")
        .get(saved.id) as { files_status: string; files_queued: number }
      if (files.files_status === "none" && Number(files.files_queued) === 0) {
        queueTask(
          database,
          accountId,
          repositoryId,
          { task: "files", externalId: one.externalId, orderAt: one.committedAt },
          now,
        )
        database.prepare("UPDATE code_revisions SET files_queued = 1 WHERE id = ?").run(saved.id)
      }
    }

    if (stream === "changes") {
      const one = record as CodeChange
      const saved = upsertRow(
        database,
        "code_changes",
        ["account_id", "external_id"],
        common({
          repository_id: repositoryId,
          external_id: one.externalId,
          node_id: one.nodeId,
          number: one.number,
          title: one.title,
          title_folded: fold(one.title),
          body: one.body,
          normalized_text: textOf(one.title, one.body),
          status: one.status,
          draft: one.draft,
          review_decision: one.reviewDecision,
          author_identity_id: who(one.author),
          source_ref: one.sourceRef,
          source_repository_external_id: one.sourceRepository,
          source_revision_external_id: one.sourceRevision,
          target_ref: one.targetRef,
          target_revision_external_id: one.targetRevision,
          merge_revision_external_id: one.mergeRevision,
          external_created_at: one.createdAt,
          external_updated_at: one.updatedAt,
          merged_at: one.mergedAt,
          closed_at: one.closedAt,
          additions: one.additions,
          deletions: one.deletions,
          files_count: one.filesCount,
          revisions_count: one.revisionsCount,
          url: one.url,
        }),
        options({ normalized_text: normalize(one.title) }),
      )
      changed += Number(saved.changed)
      if (one.body === undefined && saved.changed) refreshText(database, "code_changes", saved.id, ["title", "body"])
      pointAt("change", one.externalId, saved.id)
      if (saved.changed)
        queueTask(database, accountId, repositoryId, { task: "change", externalId: one.externalId }, now)
    }

    if (stream === "reviews") changed += Number(saveReview(database, accountId, record as CodeReview, now, now))

    if (stream === "comments") {
      const saved = saveComment(database, accountId, repositoryId, record as CodeComment, now, now)
      changed += Number(saved.changed)
    }

    if (stream === "releases") {
      const one = record as CodeRelease
      const text = textOf(one.tagName, one.name, one.body)
      // A release deleted and made again for its tag is a new id; the old row keeps its history under a freed tag.
      database
        .prepare(
          "UPDATE code_releases SET tag_name = tag_name || '@' || external_id, deleted_at = coalesce(deleted_at, ?) " +
            "WHERE repository_id = ? AND tag_name = ? AND external_id <> ?",
        )
        .run(now, repositoryId, one.tagName, one.externalId)
      const saved = upsertRow(
        database,
        "code_releases",
        ["account_id", "external_id"],
        common({
          repository_id: repositoryId,
          external_id: one.externalId,
          tag_name: one.tagName,
          name: one.name,
          body: one.body,
          normalized_text: text,
          target_revision_external_id: one.target,
          author_identity_id: who(one.author),
          prerelease: one.prerelease,
          published_at: one.publishedAt,
          external_created_at: one.createdAt,
          url: one.url,
        }),
        options({ normalized_text: normalize(one.tagName) }),
      )
      changed += Number(saved.changed)
      if (text === undefined && saved.changed)
        refreshText(database, "code_releases", saved.id, ["tag_name", "name", "body"])
      pointAt("release", one.externalId, saved.id)
    }

    if (stream === "relations") {
      const one = record as CodeRelation
      const from = relationSource(one.from.type, one.from.externalId)
      // A relation is kept by its source row; one whose source is not stored yet comes again with it.
      if (from === null) continue
      const key = [TYPES[one.from.type], from, one.kind, TYPES[one.to.type], one.to.ref]
      const held = database
        .prepare(
          "SELECT method FROM code_relations WHERE from_type = ? AND from_id = ? AND kind = ? AND to_type = ? " +
            "AND target_external_ref = ?",
        )
        .get(...key)
      // WC-DATA-6: a sync never rewrites a relation the owner or a rule made.
      if (held && held.method !== "provider") continue
      const saved = upsertRow(
        database,
        "code_relations",
        ["from_type", "from_id", "kind", "to_type", "target_external_ref"],
        common({
          kind: one.kind,
          from_type: TYPES[one.from.type],
          from_id: from,
          to_type: TYPES[one.to.type],
          target_external_ref: one.to.ref,
          to_id: relationTarget(one.to.type, one.to.ref),
          method: "provider",
          confidence: 1,
          author: "sync",
          external_created_at: one.createdAt,
        }),
        options(),
      )
      changed += Number(saved.changed)
    }
  }
  return changed
}

/** A review, saved with its change; one whose change is not stored is left for the change's own read. */
export const saveReview = (
  database: CacheDatabase,
  accountId: number,
  one: CodeReview,
  seenAt: number,
  now: number,
): boolean => {
  const change = database
    .prepare("SELECT id FROM code_changes WHERE account_id = ? AND external_id = ?")
    .get(accountId, one.change)
  if (!change) return false
  const saved = upsertRow(
    database,
    "code_reviews",
    ["account_id", "external_id"],
    {
      account_id: accountId,
      change_id: Number(change.id),
      external_id: one.externalId,
      author_identity_id: identityOf(database, accountId, one.author, now),
      status: one.status,
      body: one.body,
      normalized_text: textOf(one.body),
      revision_external_id: one.revision,
      submitted_at: one.submittedAt,
      url: one.url,
      seen_at: seenAt,
      updated_at: now,
    },
    { insertOnly: { created_at: now, normalized_text: "" }, revive: true },
  )
  return saved.changed
}

const ON = { change: "change", revision: "revision", release: "release" } as const

/**
 * A comment, pointed at its parent now or when the parent comes, and at its review when that is stored: a change's
 * reviews are read before its comments.
 */
export const saveComment = (
  database: CacheDatabase,
  accountId: number,
  repositoryId: number,
  one: CodeComment,
  seenAt: number,
  now: number,
) => {
  const target = ON[one.on.type]
  const parent = rowIn(database, target, repositoryId, one.on.externalId)
  const review =
    one.review == null
      ? one.review
      : database
          .prepare("SELECT id FROM code_reviews WHERE account_id = ? AND external_id = ?")
          .get(accountId, one.review)
  return upsertRow(
    database,
    "code_comments",
    ["account_id", "kind", "external_id"],
    {
      account_id: accountId,
      repository_id: repositoryId,
      kind: one.kind,
      external_id: one.externalId,
      commentable_type: TYPES[target],
      commentable_external_id: one.on.externalId,
      commentable_id: parent,
      review_id: review === undefined || review === null ? review : Number((review as { id: unknown }).id),
      thread_external_id: one.thread,
      reply_to_external_id: one.replyTo,
      author_identity_id: identityOf(database, accountId, one.author, now),
      body: one.body,
      normalized_text: normalize(one.body),
      path: one.path,
      side: one.side,
      line: one.line,
      start_line: one.startLine,
      original_line: one.originalLine,
      revision_external_id: one.revision,
      original_revision_external_id: one.originalRevision,
      outdated: one.outdated,
      url: one.url,
      external_created_at: one.createdAt,
      external_updated_at: one.updatedAt,
      seen_at: seenAt,
      updated_at: now,
    },
    { insertOnly: { created_at: now }, revive: true },
  )
}
