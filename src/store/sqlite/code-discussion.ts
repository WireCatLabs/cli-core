import type { CodeComment, CodeReview } from "../../domain/code.js"
import type { CacheDatabase } from "../driver.js"

/** A review as a change's page shows it: the author by login, else by name. */
export interface CodeReviewView {
  externalId: string
  status: CodeReview["status"]
  author: string | null
  body: string | null
  submittedAt: number | null
  url: string | null
}

export interface CodeCommentView {
  externalId: string
  kind: CodeComment["kind"]
  author: string | null
  body: string
  path: string | null
  line: number | null
  /** The review it was submitted with, by its id. */
  review: string | null
  replyTo: string | null
  createdAt: number
  updatedAt: number | null
  url: string | null
}

/** What was said on a change, as last read: its author, live reviews and live comments, oldest first. */
export interface CodeDiscussion {
  author: string | null
  reviews: CodeReviewView[]
  comments: CodeCommentView[]
}

/** A release as stored; `name` falls back to the tag. */
export interface CodeReleaseView {
  externalId: string
  repository: string
  tagName: string
  name: string
  body: string | null
  prerelease: boolean
  author: string | null
  publishedAt: number | null
  url: string | null
  deletedAt: number | null
}

const text = (value: unknown) => (value === null || value === undefined ? null : String(value))
const time = (value: unknown) => (value === null || value === undefined ? null : Number(value))
const AUTHOR = "(SELECT coalesce(i.login, i.name) FROM code_identities i WHERE i.id = x.author_identity_id) AS author"

export const codeDiscussion = (database: CacheDatabase, changeId: number): CodeDiscussion => ({
  author: text(database.prepare(`SELECT ${AUTHOR} FROM code_changes x WHERE x.id = ?`).get(changeId)?.author ?? null),
  reviews: database
    .prepare(
      `SELECT x.*, ${AUTHOR} FROM code_reviews x WHERE x.change_id = ? AND x.deleted_at IS NULL ` +
        "ORDER BY x.submitted_at, x.id",
    )
    .all(changeId)
    .map((row) => ({
      externalId: String(row.external_id),
      status: String(row.status) as CodeReview["status"],
      author: text(row.author),
      body: text(row.body),
      submittedAt: time(row.submitted_at),
      url: text(row.url),
    })),
  comments: database
    .prepare(
      `SELECT x.*, ${AUTHOR}, (SELECT external_id FROM code_reviews WHERE id = x.review_id) AS review ` +
        "FROM code_comments x WHERE x.commentable_type = 'code_change' AND x.commentable_id = ? " +
        "AND x.deleted_at IS NULL ORDER BY x.external_created_at, x.id",
    )
    .all(changeId)
    .map((row) => ({
      externalId: String(row.external_id),
      kind: String(row.kind) as CodeComment["kind"],
      author: text(row.author),
      body: String(row.body),
      path: text(row.path),
      line: time(row.line),
      review: text(row.review),
      replyTo: text(row.reply_to_external_id),
      createdAt: Number(row.external_created_at),
      updatedAt: time(row.external_updated_at),
      url: text(row.url),
    })),
})

/** The change a review or a change comment is on, by its id, in the account's repository. */
export const codeParentChange = (
  database: CacheDatabase,
  accountId: number,
  repository: string,
  item: { review: string } | { comment: string; kind: CodeComment["kind"] },
): string | undefined => {
  const row =
    "review" in item
      ? database
          .prepare(
            "SELECT c.external_id FROM code_reviews x JOIN code_changes c ON c.id = x.change_id " +
              "JOIN code_repositories r ON r.id = c.repository_id " +
              "WHERE x.account_id = ? AND x.external_id = ? AND r.external_id = ?",
          )
          .get(accountId, item.review, repository)
      : database
          .prepare(
            "SELECT c.external_id FROM code_comments x JOIN code_changes c ON c.id = x.commentable_id " +
              "JOIN code_repositories r ON r.id = x.repository_id WHERE x.account_id = ? AND x.kind = ? " +
              "AND x.external_id = ? AND x.commentable_type = 'code_change' AND r.external_id = ?",
          )
          .get(accountId, item.kind, item.comment, repository)
  return row ? String(row.external_id) : undefined
}

export const codeRelease = (
  database: CacheDatabase,
  accountId: number,
  repository: string,
  id: string,
): CodeReleaseView | undefined => {
  const row = database
    .prepare(
      `SELECT x.*, r.full_name, ${AUTHOR} FROM code_releases x JOIN code_repositories r ON r.id = x.repository_id ` +
        "WHERE x.account_id = ? AND x.external_id = ? AND r.external_id = ?",
    )
    .get(accountId, id, repository)
  return row
    ? {
        externalId: String(row.external_id),
        repository: String(row.full_name),
        tagName: String(row.tag_name),
        name: text(row.name) ?? String(row.tag_name),
        body: text(row.body),
        prerelease: Number(row.prerelease) === 1,
        author: text(row.author),
        publishedAt: time(row.published_at),
        url: text(row.url),
        deletedAt: time(row.deleted_at),
      }
    : undefined
}
