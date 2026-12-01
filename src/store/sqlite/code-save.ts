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
import { checkCodeRecord, identityOf, queueTask, repositoryRowOf, upsertRow, type Values } from "./code-rows.js"

/** Where a pointer of each kind of target lives, and how a stored one is found by its provider id. */
const TARGETS = {
  change: { type: "code_change", find: "SELECT id FROM code_changes WHERE account_id = ? AND external_id = ?" },
  revision: {
    type: "code_revision",
    find: "SELECT id FROM code_revisions WHERE account_id = ? AND repository_id = ? AND external_id = ?",
  },
  release: { type: "code_release", find: "SELECT id FROM code_releases WHERE account_id = ? AND external_id = ?" },
  comment: { type: "code_comment", find: "SELECT id FROM code_comments WHERE account_id = ? AND external_id = ?" },
  review: { type: "code_review", find: "SELECT id FROM code_reviews WHERE account_id = ? AND external_id = ?" },
  identity: { type: "code_identity", find: "SELECT id FROM code_identities WHERE account_id = ? AND external_id = ?" },
  tracker_item: { type: "tracker_item", find: undefined },
} as const

type Target = keyof typeof TARGETS

/** A text's searchable copy, or `undefined` when a part of it was left out and the stored copy must stay. */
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
  const accountId = account.id
  const scope = stream === "repositories" ? undefined : repositoryRowOf(database, accountId, repository)
  const repositoryId = scope?.id as number
  const who = (actor: Parameters<typeof identityOf>[2]) => identityOf(database, accountId, actor, now)
  const find = (target: Target, externalId: string): number | null => {
    const { find: sql } = TARGETS[target]
    if (!sql) return null
    const params = target === "revision" ? [accountId, repositoryId, externalId] : [accountId, externalId]
    const row = database.prepare(sql).get(...params)
    return row ? Number(row.id) : null
  }
  const pointAt = (target: Target, externalId: string, id: number) => {
    const type = TARGETS[target].type
    database
      .prepare(
        "UPDATE code_comments SET commentable_id = ? WHERE account_id = ? AND commentable_type = ? " +
          "AND commentable_external_id = ? AND commentable_id IS NULL",
      )
      .run(id, accountId, type, externalId)
    database
      .prepare(
        "UPDATE code_relations SET to_id = ? WHERE account_id = ? AND to_type = ? AND target_external_ref = ? " +
          "AND to_id IS NULL",
      )
      .run(id, accountId, type, externalId)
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
        database
          .prepare(
            "INSERT INTO code_ref_heads (ref_id, revision_external_id, revision_id, observed_at, created_at) " +
              "VALUES (?, ?, ?, ?, ?)",
          )
          .run(saved.id, one.head, find("revision", one.head), now, now)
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
      // A revision's parents never change: written with its first read, kept after.
      const hasParents = database.prepare("SELECT 1 FROM code_revision_parents WHERE revision_id = ?").get(saved.id)
      if (!hasParents)
        for (const [position, parent] of one.parents.entries())
          database
            .prepare(
              "INSERT INTO code_revision_parents (revision_id, position, repository_id, parent_external_id, parent_id) " +
                "VALUES (?, ?, ?, ?, ?)",
            )
            .run(saved.id, position, repositoryId, parent, find("revision", parent))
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
          normalized_text: textOf(one.tagName, one.name, one.body),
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
      pointAt("release", one.externalId, saved.id)
    }

    if (stream === "relations") {
      const one = record as CodeRelation
      const from = find(one.from.type, one.from.externalId)
      // A relation is kept by its source row; one whose source is not stored yet comes again with it.
      if (from === null) continue
      const saved = upsertRow(
        database,
        "code_relations",
        ["from_type", "from_id", "kind", "to_type", "target_external_ref"],
        common({
          kind: one.kind,
          from_type: TARGETS[one.from.type].type,
          from_id: from,
          to_type: TARGETS[one.to.type].type,
          target_external_ref: one.to.ref,
          to_id: find(one.to.type, one.to.ref),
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
  checkCodeRecord("reviews", one)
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

const ON: Record<CodeComment["on"]["type"], Target> = { change: "change", revision: "revision", release: "release" }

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
  checkCodeRecord("comments", one)
  const target = ON[one.on.type]
  const parentSql = TARGETS[target].find as string
  const parent = database
    .prepare(parentSql)
    .get(...(target === "revision" ? [accountId, repositoryId, one.on.externalId] : [accountId, one.on.externalId]))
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
      commentable_type: TARGETS[target].type,
      commentable_external_id: one.on.externalId,
      commentable_id: parent ? Number(parent.id) : null,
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
