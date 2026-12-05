import type { WarmEmbedders } from "../embeddings/embed.js"
import { runEmbedders } from "../embeddings/embed.js"
import { skipsMeaning } from "../embeddings/engine.js"
import { questionLookup, questionText } from "../search/question-plan.js"
import type { AccountKey, ContentItem, ContentNearest, MessageStore } from "../store/store.js"
import { nearestContent } from "./content-meaning.js"
import { excerpt, WHOLE_HIT_CHARS } from "./excerpt.js"
import type { SearchAllRecordItem } from "./search-all.js"
import { fusedLane, meaningWordsOf, QUICK_WORDS_ONLY } from "./search-all-rank.js"

/** The store's word search reads at most this many posts. */
const POSTS_DEPTH = 500

const plain = (text: string) => text.replace(/\s+/gu, " ").trim().slice(0, 240)

/** One post found, as the store keeps it and with the account that holds it. */
export interface ContentSearchHit {
  account: AccountKey
  item: ContentItem<"post">
  /** The words around the match, or the start of the post for one found by meaning alone. */
  excerpt: string
  foundBy: SearchAllRecordItem["foundBy"]
}

interface PostsLaneRequest {
  /** The query as typed: what meaning reads. */
  text: string
  words: { words: string[]; anyWord?: boolean; without?: string[] }
  /** Absent: every content account's. */
  accounts?: AccountKey[]
  depth: number
  exact?: boolean
  /** Words only, and a word no post holds stays as typed. */
  quick?: boolean
  /** Filled with each hit found by meaning, by its cosine. */
  cosines: Map<string, number>
  embedders?: Pick<WarmEmbedders, "get">
  command?: string
  env?: NodeJS.ProcessEnv
}

export interface PostsLaneFound {
  items: SearchAllRecordItem[]
  posts: Map<string, ContentSearchHit>
  hasMore: boolean
  meaning: { by: "words" | "words and meaning"; meaningSkipped?: string }
  /** `model.not-downloaded`, or `content.no-vectors` when the model is there but no post has a vector of it. */
  meaningReason?: string
}

const postRef = (account: AccountKey, item: ContentItem<"post">) =>
  `content:${account.provider}/${account.account}/post/${item.record.externalId}`

/**
 * Posts and pages by the words of their title and text, and outside quick and exact by meaning once their vectors are
 * built, fused by rank as the tracker's lane fuses its two lists.
 */
export const postsLane = async (
  store: MessageStore,
  { text, words, accounts, depth, exact, quick, cosines, embedders, command, env }: PostsLaneRequest,
): Promise<PostsLaneFound> => {
  const deep = Math.min(depth, POSTS_DEPTH)
  const found = await store.content.find({
    words: words.words,
    ...(words.anyWord ? { anyWord: true } : {}),
    ...(words.without?.length ? { without: words.without } : {}),
    ...(exact ? { exact: true } : {}),
    ...(quick ? { respell: false } : {}),
    ...(accounts === undefined ? {} : { accounts }),
    limit: deep,
  })
  const posts = new Map<string, ContentSearchHit>()
  const hitOf = (
    account: AccountKey,
    item: ContentItem<"post">,
    shown: string,
    foundBy: SearchAllRecordItem["foundBy"],
  ): SearchAllRecordItem => {
    const ref = postRef(account, item)
    const post = item.record
    const held = posts.get(ref)
    posts.set(ref, { account, item, excerpt: held?.excerpt ?? shown, foundBy })
    return {
      kind: "post",
      ref,
      provider: account.provider,
      account: account.account,
      ...(post.url ? { url: post.url } : {}),
      title: post.title ?? null,
      timestamp: new Date(post.updatedAt ?? post.publishedAt ?? item.syncedAt).toISOString(),
      text: plain(held?.excerpt ?? shown),
      foundBy,
    }
  }
  const byWords = found.items.map(({ account, item, excerpt: shown }) => hitOf(account, item, shown, ["words"]))
  const discover = questionLookup(text) !== undefined
  const asked = meaningWordsOf(discover ? questionText(text) : text)
  let near: ContentNearest[] | undefined
  let meaningSkipped: string | undefined
  let meaningReason: string | undefined
  if (exact) meaningSkipped = "--exact searches words as written"
  else if (quick) meaningSkipped = QUICK_WORDS_ONLY
  else if (asked === undefined) meaningSkipped = "the query uses a field or an operator, which meaning cannot follow"
  else
    try {
      near = await nearestContent(store, asked, {
        limit: deep,
        ...(accounts === undefined ? {} : { accounts }),
        ...(embedders === undefined ? {} : { embedders }),
        ...(command === undefined ? {} : { command }),
        ...(env === undefined ? {} : { env }),
      })
    } catch (error) {
      if (!skipsMeaning(error)) throw error
      meaningSkipped = error.message
      const { reason } = error.details as { reason?: unknown }
      if (typeof reason === "string") meaningReason = reason
    }
  const skipped = meaningSkipped === undefined ? {} : { meaningSkipped }
  const reason = meaningReason === undefined ? {} : { meaningReason }
  if (near === undefined)
    return { items: byWords, posts, hasMore: found.hasMore, meaning: { by: "words", ...skipped }, ...reason }
  const byMeaning = near.map(({ account, item, score }) => {
    const shown = excerpt([item.record.title, item.record.body].filter(Boolean).join("\n"), text, 240, {
      whole: WHOLE_HIT_CHARS,
    })
    return { hit: hitOf(account, item, shown, ["meaning"]), score }
  })
  const items = fusedLane(byWords, byMeaning, discover, cosines)
  for (const one of items) {
    const held = posts.get(one.ref)
    if (held) held.foundBy = one.foundBy
  }
  return { items, posts, hasMore: found.hasMore, meaning: { by: "words and meaning", ...skipped }, ...reason }
}

export interface ContentSearchFound {
  items: ContentSearchHit[]
  hasMore: boolean
  by: "words" | "words and meaning"
  /** Why meaning was not searched, when it was not. */
  meaningSkipped?: string
  /** `model.not-downloaded`, or `content.no-vectors` when the model is there but no post has a vector of it. */
  meaningReason?: string
}

/**
 * A content CLI's own `posts search` over its accounts' copies, ranked as the posts lane of `search all` ranks them:
 * words, and meaning once `wcat sync` built the vectors.
 */
export const searchContent = async (
  store: MessageStore,
  request: {
    text: string
    words: { words: string[]; anyWord?: boolean; without?: string[] }
    accounts: AccountKey[]
    limit: number
    offset?: number
    exact?: boolean
    command?: string
    env?: NodeJS.ProcessEnv
  },
): Promise<ContentSearchFound> => {
  const offset = request.offset ?? 0
  const window = offset + request.limit
  // The fused list holds the first 500 posts at most; words alone page through every one, as before meaning.
  if (request.exact || window > POSTS_DEPTH) {
    const found = await store.content.find({
      words: request.words.words,
      ...(request.words.anyWord ? { anyWord: true } : {}),
      ...(request.words.without?.length ? { without: request.words.without } : {}),
      ...(request.exact ? { exact: true } : {}),
      accounts: request.accounts,
      limit: request.limit,
      offset,
    })
    return {
      items: found.items.map((hit) => ({ ...hit, foundBy: ["words"] })),
      hasMore: found.hasMore,
      by: "words",
      meaningSkipped: request.exact
        ? "--exact searches words as written"
        : `posts past the first ${POSTS_DEPTH} are found by words only`,
    }
  }
  const embedders = runEmbedders()
  try {
    const found = await postsLane(store, {
      text: request.text,
      words: request.words,
      accounts: request.accounts,
      depth: window,
      cosines: new Map(),
      embedders,
      ...(request.command === undefined ? {} : { command: request.command }),
      ...(request.env === undefined ? {} : { env: request.env }),
    })
    return {
      items: found.items.slice(offset, window).flatMap(({ ref }) => {
        const hit = found.posts.get(ref)
        return hit ? [hit] : []
      }),
      hasMore: found.hasMore || found.items.length > window,
      by: found.meaning.by,
      ...(found.meaning.meaningSkipped === undefined ? {} : { meaningSkipped: found.meaning.meaningSkipped }),
      ...(found.meaningReason === undefined ? {} : { meaningReason: found.meaningReason }),
    }
  } finally {
    await embedders.close()
  }
}
