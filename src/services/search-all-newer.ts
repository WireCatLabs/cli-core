import { normalize } from "../store/normalize.js"
import type { SearchAllItem } from "./search-all.js"
import { FAIR_BLOCK, FAIR_DEPTH } from "./search-all-rank.js"

/** A title this short ("Notes", "Plan") names many unrelated records, not one thing kept in versions. */
const TITLE_WORDS = 3
/** Two excerpts this alike say the same thing; shorter ones share too few words to tell. */
const ALIKE = 0.6
const ALIKE_WORDS = 12
/**
 * Events are left out: one title often names a meeting that recurs, and a future one would lead over the past one the
 * query was about.
 */
const TITLED = new Set<SearchAllItem["kind"]>(["document", "note"])

const wordsOf = (text: string) => normalize(text).match(/[\p{L}\p{N}]+/gu) ?? []

const titleKey = (item: SearchAllItem): string | undefined => {
  if (!TITLED.has(item.kind) || !item.title) return undefined
  const words = wordsOf(item.title)
  return words.length >= TITLE_WORDS ? `${item.kind}\u0000${words.join(" ")}` : undefined
}

const threadKey = (item: SearchAllItem): string | undefined =>
  item.kind === "mail" && "email" in item && item.email?.thread ? `thread\u0000${item.email.thread}` : undefined

const alike = (a: Set<string>, b: Set<string>) => {
  if (a.size < ALIKE_WORDS || b.size < ALIKE_WORDS) return false
  let shared = 0
  for (const word of a) if (b.has(word)) shared++
  return shared / (a.size + b.size - shared) >= ALIKE
}

const at = ({ timestamp }: SearchAllItem) => (timestamp === null ? Number.NEGATIVE_INFINITY : Date.parse(timestamp))

/**
 * Hits that are one thing (copies of a document under one title, mails of one thread, records saying the same words)
 * keep the places they hold, newest first: the latest record wins, and the older stays in view with its date for a
 * question about what was true before. Three copies of one document stood oldest first on a page (2026-12-05). Only
 * copies inside one block of ten trade places, so none leaves the page it was found on; the head is as deep as the
 * fair order's, which every lane reads whatever the offset.
 */
export const newerFirst = (ordered: SearchAllItem[]): SearchAllItem[] => {
  const head = ordered.slice(0, FAIR_DEPTH)
  const block = (index: number) => Math.floor(index / FAIR_BLOCK)
  const group = head.map((_, index) => index)
  const root = (index: number): number => {
    let at = index
    while (group[at] !== at) at = group[at] as number
    return at
  }
  const join = (a: number, b: number) => {
    const [x, y] = [root(a), root(b)]
    if (x !== y) group[Math.max(x, y)] = Math.min(x, y)
  }
  const byKey = new Map<string, number>()
  const words = head.map((item) => new Set(wordsOf(item.text)))
  head.forEach((item, index) => {
    for (const key of [titleKey(item), threadKey(item)]) {
      if (key === undefined) continue
      const keyed = `${block(index)}\u0000${key}`
      const first = byKey.get(keyed)
      if (first === undefined) byKey.set(keyed, index)
      else join(first, index)
    }
    for (let other = block(index) * FAIR_BLOCK; other < index; other++)
      if (alike(words[other] as Set<string>, words[index] as Set<string>)) join(other, index)
  })
  const members = new Map<number, number[]>()
  head.forEach((_, index) => {
    members.set(root(index), [...(members.get(root(index)) ?? []), index])
  })
  const out = [...head]
  for (const places of members.values()) {
    if (places.length < 2) continue
    const newest = places.map((index) => head[index] as SearchAllItem).sort((a, b) => at(b) - at(a) || 0)
    places.forEach((place, n) => {
      out[place] = newest[n] as SearchAllItem
    })
  }
  return [...out, ...ordered.slice(FAIR_DEPTH)]
}
