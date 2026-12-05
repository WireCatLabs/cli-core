import { hasGlobalItemIds, holdsKind } from "../domain/providers.js"
import { type CodeRefKind, formatReference } from "../domain/references.js"
import type { AccountKey, CodeHit, MessageStore } from "../store/store.js"
import type { SearchAllRecordItem } from "./search-all.js"
import { contentWords, oneHitPerItem, titleWords } from "./search-all-rank.js"

/** A code hit's kind beside a tracker's: a comment is named for the code domain, apart from an issue's. */
export type CodeHitKind = "change" | "review" | "code_comment" | "release"

const HIT_KINDS: Record<CodeHit["kind"], CodeHitKind> = {
  change: "change",
  review: "review",
  comment: "code_comment",
  release: "release",
}

/** Why the code lane never searches by meaning yet: no chunks or vectors are cut from code texts. */
export const CODE_WORDS_ONLY = "pull requests, reviews, comments and releases are searched by words only"

/** The `code:` ref of a hit: a comment by its kind, each kind its own id space. */
export const codeHitRef = (hit: CodeHit): string =>
  formatReference({
    type: "code",
    provider: hit.account.provider,
    account: hit.account.account,
    kind: (hit.kind === "comment" ? `${hit.commentKind}-comment` : hit.kind) as CodeRefKind,
    repository: hit.repository.externalId,
    id: hit.externalId,
  })

/** `org/app#431 <title>` for a change and what is on it, as people name a pull request; `org/app <name>` a release. */
export const codeHitTitle = (hit: CodeHit): string =>
  hit.change === undefined
    ? `${hit.repository.fullName} ${hit.name ?? ""}`.trim()
    : `${hit.repository.fullName}#${hit.change.number} ${hit.change.title}`

/** The accounts of every code host the store holds copies of. */
export const codeAccounts = async (store: MessageStore): Promise<AccountKey[]> =>
  (await store.accounts.accounts()).filter(({ provider }) => holdsKind(provider, "code"))

interface CodeLaneRequest {
  text: string
  /** Absent: every code host account the store holds. */
  accounts?: AccountKey[] | undefined
  depth: number
  discover: boolean
  exact?: boolean
  /** No nearest spellings of a word no row holds, for `--quick`. */
  quick?: boolean
  cosines: Map<string, number>
}
/**
 * Changes, reviews, change comments and releases by their words, each kind ranked by its own index and merged by
 * reciprocal rank (docs/dev/CODE.md, "The code lane in `search all`"). A query naming a field no code record has is a
 * `validation_error`, so `search all` skips the lane with the reason. `undefined` when no account holds a code copy.
 */
export const codeLane = async (
  store: MessageStore,
  { text, accounts: given, depth, discover, exact, quick, cosines }: CodeLaneRequest,
) => {
  const accounts = given ?? (await codeAccounts(store))
  if (!accounts.length) return undefined
  const { words, anyWord, without } = contentWords(
    titleWords(
      text,
      "pull requests, reviews, comments and releases are found by the words of their title and text only",
    ),
    discover,
  )
  // Two sign-ins hold each pull request twice and the copies fold into one hit: read deep enough to fill the page.
  const found = await store.code.find({
    words,
    anyWord: anyWord || discover,
    without,
    ...(exact ? { exact: true } : {}),
    ...(quick ? { respell: false } : {}),
    limit: Math.min(depth * accounts.length, 500),
    accounts,
  })
  const items = new Map<string, string>()
  const records = new Map<string, CodeHit>()
  const hits = found.items.map((hit): SearchAllRecordItem => {
    const ref = codeHitRef(hit)
    records.set(ref, hit)
    // A GitHub Enterprise host numbers its own ids, so the host is part of what names one row.
    if (hasGlobalItemIds(hit.account.provider))
      items.set(
        ref,
        JSON.stringify([
          hit.account.provider,
          hit.repository.host,
          hit.kind,
          hit.repository.externalId,
          hit.externalId,
        ]),
      )
    return {
      kind: HIT_KINDS[hit.kind],
      ref,
      provider: hit.account.provider,
      account: hit.account.account,
      ...(hit.url ? { url: hit.url } : {}),
      title: codeHitTitle(hit),
      timestamp: hit.at === null ? null : new Date(hit.at).toISOString(),
      text: hit.excerpt,
      ...(hit.author ? { from: { name: hit.author, ref: null } } : {}),
      foundBy: ["words"],
    }
  })
  return {
    hits: oneHitPerItem(hits, cosines, items),
    records,
    read: accounts,
    hasMore: found.hasMore,
    code: { by: "words" as const, meaningSkipped: CODE_WORDS_ONLY },
  }
}
