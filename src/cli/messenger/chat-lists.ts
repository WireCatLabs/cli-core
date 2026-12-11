import { type Predicate, queryError } from "@wirecat/cli-base/query"
import type { Services } from "../../services/index.js"
import { listOf } from "../envelope.js"
import {
  LIST_QUERY_GUIDE,
  listQuery,
  nativeTerms,
  type QueryWords,
  searchText,
  timeBounds,
  typedQuery,
} from "../list-query.js"
import { nextStep } from "../steps.js"
import {
  auditAnswer,
  chatAnswer,
  chatEventAnswer,
  inviteLinkAnswer,
  joinRequestAnswer,
  memberAnswer,
  memberEventAnswer,
  pageOf,
  scoreFloor,
  wholeList,
} from "./chat-answers.js"
import { AUDIT_QUERY, CHATS_QUERY, EVENTS_QUERY, HISTORY_QUERY, LINKS_QUERY, REQUESTS_QUERY } from "./chat-queries.js"

/**
 * The chat lists as the CLI and MCP both answer them: the query read against the list's fields, the source
 * asked only what it answers, the rows as entities. `query` is the words typed after the arguments.
 */
export interface Paging {
  limit: number
  page: number
  all?: boolean
}

const typed = (query: QueryWords) => typedQuery(query).trim() || undefined

/** A chat list saved longer ago than this may miss a chat joined or renamed since. */
const LIST_STALE_MS = 86_400_000

export const chatsList = async (services: Services, query: QueryWords, paging: Paging, now = Date.now()) => {
  const ast = listQuery(typedQuery(query), CHATS_QUERY, "chats list", { defaultField: "title" })
  const { limit, page, all } = paging
  const found = await services.chats.list(all ? { offset: 0 } : { limit, offset: (page - 1) * limit }, ast)
  const account = await services.chats.account()
  const listedAt = found.stored?.listedAt
  return listOf("chats list", {
    items: found.items.map((one) => chatAnswer(account, one)),
    ...pageOf(paging, found),
    args: { query: typed(query) },
    ...(found.stored
      ? {
          meta: {
            ...(listedAt ? { as_of: listedAt } : {}),
            stale: !listedAt || now - Date.parse(listedAt) > LIST_STALE_MS,
          },
        }
      : {}),
  })
}

/** What a query answered online from the store says about its age, for the terminal. */
export const storedListNote = (meta: { as_of?: string; stale?: boolean } | undefined, refresh: string) => {
  if (meta?.stale === undefined) return undefined
  const saved = meta.as_of
    ? `the chat list saved ${meta.as_of}`
    : "chats the store has seen; it never saved a whole list"
  return `answered from the local store (${saved}) — a chat joined or renamed since is missing; \`${refresh}\` refreshes it`
}

export const chatEvents = async (services: Services, chat: string, query: QueryWords) => {
  const terms = nativeTerms(listQuery(typedQuery(query), EVENTS_QUERY, "chats events"), "chats events")
  const { since, meta } = timeBounds(terms.get("time"))
  const found = await services.chats.events(chat, since === undefined ? {} : { since })
  return wholeList(
    "chats events",
    found.events.map((one) => chatEventAnswer(found.chatId, one)),
    {
      meta: { ...meta, ...(found.more ? { truncated: true } : {}) },
    },
  )
}

export const membersList = async (services: Services, chat: string, paging: Paging) => {
  const { limit, page, all } = paging
  const found = await services.chats.members(chat, all ? { offset: 0 } : { limit, offset: (page - 1) * limit })
  return listOf("chats members list", {
    items: found.items.map(memberAnswer),
    ...pageOf(paging, found),
    args: { chat },
  })
}

export const membersHistory = async (services: Services, chat: string, query: QueryWords) => {
  const terms = nativeTerms(
    listQuery(typedQuery(query), HISTORY_QUERY, "chats members history"),
    "chats members history",
  )
  const { since, meta } = timeBounds(terms.get("time"))
  const found = await services.chats.memberHistory(chat, since === undefined ? {} : { since })
  return wholeList(
    "chats members history",
    found.events.map((one) => memberEventAnswer(found.chatId, one)),
    {
      ...(found.events.length === 0
        ? { next: [nextStep("chats.members-fetch", { args: { chat: found.chatId, track: true } })] }
        : {}),
      ...(meta ? { meta } : {}),
    },
  )
}

export const membersAudit = async (
  services: Services,
  chat: string,
  query: QueryWords,
  options: Omit<Parameters<Services["chats"]["audit"]>[1], "minScore">,
) => {
  const minScore = scoreFloor(listQuery(typedQuery(query), AUDIT_QUERY, "chats members check"))
  const audit = await services.chats.audit(chat, { ...options, minScore })
  return { audit, body: auditAnswer(audit) }
}

/** The source takes a count but no offset, so page n reads n pages and shows the last. */
export const inviteLinks = async (services: Services, chat: string, query: QueryWords, { limit, page }: Paging) => {
  const terms = nativeTerms(listQuery(typedQuery(query), LINKS_QUERY, "chats links list"), "chats links list")
  const revoked = terms.get("revoked")?.value.toLowerCase() === "true"
  const found = await services.admin.links(chat, { limit: limit * page, revoked })
  return listOf("chats links list", {
    items: found.items.slice((page - 1) * limit).map(inviteLinkAnswer),
    limit,
    has_more: found.hasMore,
    page,
    args: { chat, query: typed(query) },
  })
}

export const joinRequests = async (services: Services, chat: string, query: QueryWords, { limit, page }: Paging) => {
  const terms = nativeTerms(listQuery(typedQuery(query), REQUESTS_QUERY, "chats requests list"), "chats requests list")
  if (terms.has("name") && terms.has("username"))
    queryError("query.unsupported-placement", (terms.get("username") as Predicate).span, "name or username, not both", {
      command: "chats requests list",
      guide: LIST_QUERY_GUIDE,
    })
  const search = searchText(terms.get("name") ?? terms.get("username"))
  const link = terms.get("link")?.value
  const found = await services.admin.requests(chat, {
    limit: limit * page,
    ...(search === undefined ? {} : { search }),
    ...(link === undefined ? {} : { link }),
  })
  return listOf("chats requests list", {
    items: found.items.slice((page - 1) * limit).map(joinRequestAnswer),
    limit,
    has_more: found.hasMore,
    page,
    args: { chat, query: typed(query) },
  })
}
