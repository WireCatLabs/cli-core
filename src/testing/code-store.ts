import type { CacheDatabase, SqlValue } from "../store/driver.js"
import { fold } from "../store/normalize.js"

/** How big the synthetic code store is. Every row is made up here, from a fixed seed. */
export interface CodeStoreShape {
  revisions: number
  changes: number
  releasesPerRepository: number
}

export const CODE_STORE_SHAPE: CodeStoreShape = { revisions: 5_000, changes: 400, releasesPerRepository: 10 }

/** What the seed made, for the tests to ask about. */
export interface SeededCodeStore {
  accounts: { a: number; b: number }
  repositories: { app: number; web: number; other: number }
  /** The folder a third of all file rows sit under. */
  hotFolder: string
  me: number
  team: number
  trackerItem: number
}

const DAY = 86_400_000
const START = Date.UTC(2025, 11, 1)
const HOT = "src/hot/"
const FOLDERS = ["src/auth/", "src/auth0/", "src/billing/", "src/api/", "docs/", "lib/", "test/"]
const GENERIC = ["fix", "wip", "update", "tweak"]
const AGENTS = ["claude-code", "codex", "copilot"]

const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
}

/**
 * A store with two accounts, three repositories, revisions with a hot folder that holds a third of all file rows,
 * merges, squashes and rebases, changes with their reviews, comments, relations and releases, and the sync queues.
 * Written with plain inserts in one transaction: the store's own save comes later (docs/dev/CODE.md, G4-1 notes).
 */
export const seedCodeStore = (database: CacheDatabase, shape: CodeStoreShape = CODE_STORE_SHAPE): SeededCodeStore => {
  const next = random(20261201)
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T
  const hex = (length: number) => Array.from({ length }, () => Math.floor(next() * 16).toString(16)).join("")
  const insert = (table: string, row: Record<string, SqlValue>): number => {
    const columns = Object.keys(row)
    const sql = `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`
    return Number(database.prepare(`${sql} RETURNING rowid AS n`).get(...Object.values(row))?.n)
  }
  const saved = { seen_at: START, created_at: START, updated_at: START }

  database.exec("BEGIN")
  try {
    const account = (externalId: string) =>
      insert("accounts", { provider: "github", external_id: externalId, created_at: START, updated_at: START })
    const accounts = { a: account("synthetic-a"), b: account("synthetic-b") }
    const trackerItem = insert("tracker_items", {
      account_id: accounts.a,
      kind: "issue",
      external_id: "issue-1",
      title: "Login fails",
      title_folded: "login fails",
      normalized_text: "login fails",
      data: "{}",
      synced_at: START,
    })
    const repository = (accountId: number, fullName: string, externalId: string) =>
      insert("code_repositories", {
        account_id: accountId,
        provider: "github",
        external_id: externalId,
        host: "github.com",
        full_name: fullName,
        full_name_folded: fold(fullName),
        vcs: "git",
        default_ref: "refs/heads/main",
        normalized_text: fold(fullName),
        ...saved,
      })
    const repositories = {
      app: repository(accounts.a, "Acme/App", "101"),
      web: repository(accounts.a, "acme/web", "102"),
      other: repository(accounts.b, "beta/app", "201"),
    }
    const accountOf = new Map([
      [repositories.app, accounts.a],
      [repositories.web, accounts.a],
      [repositories.other, accounts.b],
    ])

    const identities = new Map<number, number[]>()
    for (const accountId of [accounts.a, accounts.b]) {
      const ids: number[] = []
      for (let n = 0; n < 24; n++) {
        const kind = n < 18 ? "user" : n < 21 ? "bot" : "signature"
        const login = `user${n}`
        ids.push(
          insert("code_identities", {
            account_id: accountId,
            external_id: kind === "signature" ? `email:${login}@example.com` : String(1000 + n),
            kind,
            login: kind === "signature" ? null : login,
            login_folded: kind === "signature" ? null : login,
            email: n % 3 === 0 ? `${login}@example.com` : null,
            ...saved,
          }),
        )
      }
      identities.set(accountId, ids)
    }
    const [me] = identities.get(accounts.a) ?? []
    const team = insert("code_identities", {
      account_id: accounts.a,
      external_id: "team:42",
      kind: "team",
      login: "core",
      login_folded: "core",
      ...saved,
    })

    const repositoryOrder = [repositories.app, repositories.app, repositories.web, repositories.other]
    const shas = new Map<number, { id: number; sha: string; at: number; title: string; author: number }[]>()
    for (let n = 0; n < shape.revisions; n++) {
      const repositoryId = repositoryOrder[n % repositoryOrder.length] as number
      const accountId = accountOf.get(repositoryId) as number
      const author = pick(identities.get(accountId) ?? [])
      const at = START + Math.floor((n / shape.revisions) * 365 * DAY)
      const generic = next() < 0.3
      const title = generic ? pick(GENERIC) : `change ${n} in ${pick(FOLDERS)}`
      const agent = next() < 0.05 ? pick(AGENTS) : null
      const sha = hex(40)
      const id = insert("code_revisions", {
        account_id: accountId,
        repository_id: repositoryId,
        external_id: sha,
        author_identity_id: author,
        committer_identity_id: author,
        committed_at: at,
        title,
        title_folded: title,
        body: n % 4 === 0 ? `Why ${n}` : null,
        normalized_text: title,
        files_status: "complete",
        agent,
        ...saved,
      })
      const history = shas.get(repositoryId) ?? []
      const parents = history.length === 0 ? [] : [history.at(-1)]
      if (n % 20 === 0 && history.length > 10) parents.push(history[history.length - 1 - Math.floor(next() * 10)])
      for (const [position, parent] of parents.entries())
        insert("code_revision_parents", {
          revision_id: id,
          position,
          repository_id: repositoryId,
          parent_external_id: parent?.sha ?? "",
          parent_id: n % 50 === 1 ? null : (parent?.id ?? null),
        })
      const files = 1 + Math.floor(next() * 5)
      for (let position = 0; position < files; position++) {
        const folder = next() < 0.34 ? HOT : pick(FOLDERS)
        insert("code_revision_files", {
          revision_id: id,
          position,
          repository_id: repositoryId,
          path:
            n % 97 === 0 && position === 0
              ? "README.md"
              : n % 101 === 0 && position === 0
                ? "src/auth"
                : `${folder}file${Math.floor(next() * 40)}.ts`,
          status: "modified",
          additions: Math.floor(next() * 50),
          deletions: Math.floor(next() * 20),
          committed_at: at,
          author_identity_id: author,
        })
      }
      history.push({ id, sha, at, title, author })
      shas.set(repositoryId, history)
    }

    for (const [repositoryId, history] of shas) {
      const accountId = accountOf.get(repositoryId) as number
      for (const [name, kind] of [
        ["main", "branch"],
        ["feature", "branch"],
        ["v1.0", "tag"],
      ] as const) {
        const ref = insert("code_refs", {
          account_id: accountId,
          repository_id: repositoryId,
          external_id: `refs/${kind === "tag" ? "tags" : "heads"}/${name}`,
          kind,
          name,
          ...saved,
        })
        const older = history[Math.floor(history.length / 2)]
        const head = history.at(-1)
        insert("code_ref_heads", {
          ref_id: ref,
          revision_external_id: older?.sha ?? "",
          revision_id: older?.id ?? null,
          observed_at: START,
          ended_at: START + DAY,
          created_at: START,
        })
        insert("code_ref_heads", {
          ref_id: ref,
          revision_external_id: kind === "tag" ? hex(40) : (head?.sha ?? ""),
          revision_id: kind === "tag" ? null : (head?.id ?? null),
          observed_at: START + DAY,
          created_at: START,
        })
      }
      for (let n = 0; n < shape.releasesPerRepository; n++) {
        const target = history[Math.floor(((n + 1) / shape.releasesPerRepository) * (history.length - 1))]
        const release = insert("code_releases", {
          account_id: accountId,
          repository_id: repositoryId,
          external_id: `${repositoryId}-r${n}`,
          tag_name: `v1.${n}.0`,
          name: `Release 1.${n}`,
          normalized_text: `release 1.${n}`,
          target_revision_external_id: target?.sha ?? null,
          published_at: target?.at ?? START,
          revisions_status: "graph",
          ...saved,
        })
        for (const revision of history.slice(0, 30))
          insert("code_relations", {
            account_id: accountId,
            kind: "contains",
            from_type: "code_release",
            from_id: release,
            to_type: "code_revision",
            target_external_ref: `${repositoryId}/${revision.sha}`,
            to_id: revision.id,
            method: "provider",
            confidence: 1,
            author: "sync",
            ...saved,
          })
        insert("code_comments", {
          account_id: accountId,
          repository_id: repositoryId,
          kind: "release",
          external_id: `${release}-c`,
          commentable_type: "code_release",
          commentable_external_id: `${repositoryId}-r${n}`,
          commentable_id: release,
          body: "Shipped",
          normalized_text: "shipped",
          external_created_at: target?.at ?? START,
          ...saved,
        })
      }
    }

    const methods = ["merge", "squash", "rebase"] as const
    const numbers = new Map<number, number>()
    const lastChange = new Map<number, { id: number; externalId: string }>()
    for (let n = 0; n < shape.changes; n++) {
      const repositoryId = repositoryOrder[n % repositoryOrder.length] as number
      const accountId = accountOf.get(repositoryId) as number
      const history = shas.get(repositoryId) ?? []
      const number = (numbers.get(repositoryId) ?? 0) + 1
      numbers.set(repositoryId, number)
      const roll = next()
      const status = roll < 0.6 ? "merged" : roll < 0.85 ? "open" : "closed"
      const method = status === "merged" ? pick(methods) : null
      const first = Math.floor(next() * (history.length - 6))
      const held = history.slice(first, first + 1 + Math.floor(next() * 5))
      const created = held[0]?.at ?? START
      const merge = status === "merged" ? (method === "squash" ? hex(40) : (held.at(-1)?.sha ?? null)) : null
      const author = pick(identities.get(accountId) ?? [])
      const agent = next() < 0.1 ? pick(AGENTS) : null
      const title = n % 7 === 0 ? `Revert "change ${n - 1}"` : `Change ${n}`
      const change = insert("code_changes", {
        account_id: accountId,
        repository_id: repositoryId,
        external_id: String(50_000 + n),
        number,
        title,
        title_folded: fold(title),
        normalized_text: fold(title),
        status,
        merge_method: method,
        author_identity_id: author,
        merge_revision_external_id: merge ?? null,
        merged_by_identity_id: status === "merged" ? author : null,
        external_created_at: created,
        external_updated_at: created + DAY,
        merged_at: status === "merged" ? created + DAY : null,
        closed_at: status === "open" ? null : created + DAY,
        agent,
        ...saved,
      })
      for (const [position, revision] of held.entries())
        insert("code_change_revisions", {
          change_id: change,
          revision_external_id: revision.sha,
          position,
          repository_id: repositoryId,
          revision_id: revision.id,
          landed_external_id: method === "squash" ? merge : method === "merge" ? revision.sha : null,
          landed_by: method === "squash" ? "squash" : method === "merge" ? "merge" : null,
          read_at: created,
        })
      const paths = new Set<string>()
      for (let k = 0; k < 1 + Math.floor(next() * 4); k++)
        paths.add(`${next() < 0.34 ? HOT : pick(FOLDERS)}file${Math.floor(next() * 40)}.ts`)
      for (const [position, path] of [...paths].entries())
        insert("code_change_files", {
          change_id: change,
          path,
          position,
          repository_id: repositoryId,
          status: "modified",
          read_at: created,
        })
      for (let k = 0; k < 1 + Math.floor(next() * 3); k++) {
        const review = insert("code_reviews", {
          account_id: accountId,
          change_id: change,
          external_id: `${change}-r${k}`,
          author_identity_id: pick(identities.get(accountId) ?? []),
          status: pick(["approved", "changes-requested", "commented"]),
          body: k === 0 ? "Looks fine" : null,
          normalized_text: k === 0 ? "looks fine" : "",
          submitted_at: created + k * 3_600_000,
          ...saved,
        })
        insert("code_comments", {
          account_id: accountId,
          repository_id: repositoryId,
          kind: "line",
          external_id: `${change}-l${k}`,
          commentable_type: "code_change",
          commentable_external_id: String(50_000 + n),
          commentable_id: change,
          review_id: review,
          author_identity_id: pick(identities.get(accountId) ?? []),
          body: "Consider a retry here",
          normalized_text: "consider a retry here",
          path: [...paths][0] ?? null,
          side: "right",
          line: 10 + k,
          external_created_at: created + k * 3_600_000,
          ...saved,
        })
      }
      insert("code_comments", {
        account_id: accountId,
        repository_id: repositoryId,
        kind: "conversation",
        external_id: `${change}-c`,
        commentable_type: "code_change",
        commentable_external_id: String(50_000 + n),
        commentable_id: n % 25 === 0 ? null : change,
        author_identity_id: author,
        body: "Thanks",
        normalized_text: "thanks",
        external_created_at: created,
        ...saved,
      })
      const relation = (kind: string, toType: string, ref: string, toId: number | null) =>
        insert("code_relations", {
          account_id: accountId,
          kind,
          from_type: "code_change",
          from_id: change,
          to_type: toType,
          target_external_ref: ref,
          to_id: toId,
          method: kind === "reverts" ? "rule:revert" : "provider",
          confidence: 1,
          author: "sync",
          ...saved,
        })
      if (status === "open")
        if (accountId === accounts.a)
          relation(
            "review-requested",
            "code_identity",
            n % 2 === 0 ? "1000" : "team:42",
            n % 2 === 0 ? (me ?? null) : team,
          )
        else relation("review-requested", "code_identity", "1000", identities.get(accountId)?.[0] ?? null)
      if (n % 9 === 0 && accountId === accounts.a) relation("closes", "tracker_item", "github/a/issue/1", trackerItem)
      const previous = lastChange.get(repositoryId)
      if (n % 7 === 0 && previous)
        relation("reverts", "code_change", `${repositoryId}/${previous.externalId}`, previous.id)
      lastChange.set(repositoryId, { id: change, externalId: String(50_000 + n) })
      if (n % 31 === 0) relation("closes", "tracker_item", `github/a/issue/${900 + n}`, null)
      insert("code_sync_queue", {
        account_id: accountId,
        repository_id: repositoryId,
        task: n % 3 === 0 ? "files" : "change",
        external_id: String(50_000 + n),
        priority: n % 3 === 0 ? 3 : 0,
        order_at: n % 3 === 0 ? created : null,
        given_up_at: n % 17 === 0 ? created : null,
        queued_at: created,
      })
    }
    for (const { id } of [...shas.values()].flat().slice(0, 50))
      insert("code_mention_pending", { source_type: "code_revision", source_id: id })
    database.exec("COMMIT")
    return { accounts, repositories, hotFolder: HOT, me: me as number, team, trackerItem }
  } catch (error) {
    database.exec("ROLLBACK")
    throw error
  }
}
