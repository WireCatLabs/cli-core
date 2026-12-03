import type { CacheDatabase } from "../driver.js"
import { companyDomainOf } from "./domain-organizations.js"
import type { StoreContext } from "./open.js"
import { ownsDomain } from "./organization-domains.js"
import {
  apartPairs,
  columnsNaming,
  mergeOrganizationInto,
  ORGANIZATION_MERGE_KIND,
  type OrganizationMerge,
  type OrganizationMergeMethod,
  pairKey,
} from "./organization-merges.js"
import { RULE } from "./person-match-scan.js"
import { e164Of } from "./person-matcher.js"
import { proposalOperationsOver } from "./proposed-actions.js"

export interface OrganizationMergePayload {
  /** `[keep, other]`: the one that would stay first. */
  organizations: [number, number]
  name: string
  reason: string
}

export interface OrganizationMatching {
  merged: OrganizationMerge[]
  proposed: { organizations: [string, string]; reason: string }[]
}

/** Legal forms dropped from either end of a name, so `Acme Ltd` and `ACME` are one name. */
const LEGAL_FORMS = new Set([
  "ltd",
  "limited",
  "llc",
  "llp",
  "inc",
  "corp",
  "corporation",
  "co",
  "company",
  "plc",
  "gmbh",
  "ag",
  "kg",
  "sa",
  "sl",
  "slu",
  "sas",
  "sarl",
  "srl",
  "spa",
  "bv",
  "nv",
  "oy",
  "ab",
  "pty",
  "pte",
  "ооо",
  "оао",
  "зао",
  "пао",
  "ао",
  "ип",
  "тов",
])

/** Case, accents, punctuation and a legal form at either end fold away; `undefined` when nothing is left. */
export const foldedOrganizationName = (name: string): string | undefined => {
  const words = name
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replaceAll("ё", "е")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
  while (words.length > 1 && LEGAL_FORMS.has(words[0] as string)) words.shift()
  while (words.length > 1 && LEGAL_FORMS.has(words.at(-1) as string)) words.pop()
  const folded = words.join(" ")
  return folded && !LEGAL_FORMS.has(folded) ? folded : undefined
}

interface Live {
  id: number
  name: string
  own: boolean
  ownByOwner: boolean
}

/** An own company first, the owner's mark before a CRM's, then the oldest. */
const keeperFirst = (a: Live, b: Live) =>
  Number(b.own) - Number(a.own) || Number(b.ownByOwner) - Number(a.ownByOwner) || a.id - b.id

const liveOrganizations = (database: CacheDatabase): Map<number, Live> =>
  new Map(
    database
      .prepare(
        "SELECT id, name, json_extract(metadata, '$.own') AS own, json_extract(metadata, '$.own_by') AS own_by " +
          "FROM organizations WHERE deleted_at IS NULL",
      )
      .all()
      .map((row) => [
        Number(row.id),
        { id: Number(row.id), name: String(row.name), own: Number(row.own) === 1, ownByOwner: row.own_by === "owner" },
      ]),
  )

/** Each live organization's strong identifiers, as `<method>|<value>`: a company e-mail counts as its domain. */
const strongKeys = (
  database: CacheDatabase,
): Map<string, { method: OrganizationMergeMethod; value: string; ids: Set<number> }> => {
  const keys = new Map<string, { method: OrganizationMergeMethod; value: string; ids: Set<number> }>()
  const add = (method: OrganizationMergeMethod, value: string, id: number) => {
    const key = `${method}|${value}`
    const held = keys.get(key) ?? { method, value, ids: new Set<number>() }
    held.ids.add(id)
    keys.set(key, held)
  }
  for (const row of database
    .prepare(
      "SELECT oi.organization_id AS id, i.provider, i.external_id AS value FROM organization_identities oi " +
        "JOIN identities i ON i.id = oi.identity_id JOIN organizations o ON o.id = oi.organization_id " +
        "WHERE o.deleted_at IS NULL AND (i.provider IN ('domain', 'org-email') OR i.provider LIKE 'tax-id:%' " +
        // A plain e-mail an organization holds may be anyone's address a name match attached; only the domain
        // rule's shared mailboxes and the owner's own word count.
        "OR i.provider LIKE 'registration:%' OR (i.provider = 'email' AND oi.method IN ('domain', 'owner')))",
    )
    .all()) {
    const id = Number(row.id)
    const provider = String(row.provider)
    const value = String(row.value).trim().toLowerCase()
    if (provider === "domain") {
      if (ownsDomain(value)) add("domain", value, id)
    } else if (provider === "org-email" || provider === "email") {
      const domain = companyDomainOf(value)
      if (domain !== undefined && ownsDomain(domain)) add("domain", domain, id)
    } else add(provider.startsWith("tax-id:") ? "tax-id" : "registration", `${provider}:${value}`, id)
  }
  return keys
}

/** Accounts of a source that hold each organization's records: two of one CRM account are two companies there. */
const accountsOf = (database: CacheDatabase): Map<number, Set<number>> => {
  const found = new Map<number, Set<number>>()
  for (const row of database
    .prepare(
      "SELECT DISTINCT entity_id AS id, account_id AS account FROM records WHERE type = 'organization' " +
        "AND entity_type = 'organization' AND deleted_at IS NULL",
    )
    .all()) {
    const set = found.get(Number(row.id)) ?? new Set<number>()
    set.add(Number(row.account))
    found.set(Number(row.id), set)
  }
  return found
}

/**
 * People tied to an organization: `member-of` it, or a contact of its deal or lead. Never the owner, a deal's `owner`
 * (a CRM user) or staff of an own company: they touch every client, so they tie nothing together.
 */
const tiedPeople = (database: CacheDatabase, ids: number[]): Map<number, Set<number>> => {
  const list = JSON.stringify(ids)
  const found = new Map<number, Set<number>>()
  const staff =
    "SELECT l.from_id FROM links l JOIN organizations o ON o.id = l.to_id WHERE l.kind = 'member-of' " +
    "AND l.from_type = 'person' AND l.to_type = 'organization' AND l.deleted_at IS NULL " +
    "AND json_extract(o.metadata, '$.own') = 1"
  const rows = database
    .prepare(
      `SELECT org, person FROM (
        SELECT l.to_id AS org, l.from_id AS person FROM links l WHERE l.kind = 'member-of' AND l.from_type = 'person'
          AND l.to_type = 'organization' AND l.deleted_at IS NULL AND l.ends_at IS NULL
          AND l.to_id IN (SELECT value FROM json_each(?))
        UNION
        SELECT d.organization_id, CASE WHEN l.from_type = 'person' THEN l.from_id ELSE l.to_id END FROM links l
          JOIN deals d ON d.id = CASE WHEN l.from_type = 'deal' THEN l.from_id ELSE l.to_id END
          WHERE l.kind = 'related-to' AND l.deleted_at IS NULL AND d.deleted_at IS NULL AND ifnull(l.role, '') <> 'owner'
          AND ((l.from_type = 'deal' AND l.to_type = 'person') OR (l.from_type = 'person' AND l.to_type = 'deal'))
          AND d.organization_id IN (SELECT value FROM json_each(?))
        UNION
        SELECT d.organization_id, CASE WHEN l.from_type = 'person' THEN l.from_id ELSE l.to_id END FROM links l
          JOIN leads d ON d.id = CASE WHEN l.from_type = 'lead' THEN l.from_id ELSE l.to_id END
          WHERE l.kind = 'related-to' AND l.deleted_at IS NULL AND d.deleted_at IS NULL AND ifnull(l.role, '') <> 'owner'
          AND ((l.from_type = 'lead' AND l.to_type = 'person') OR (l.from_type = 'person' AND l.to_type = 'lead'))
          AND d.organization_id IN (SELECT value FROM json_each(?))
      ) WHERE person NOT IN (SELECT id FROM persons WHERE owner = 1) AND person NOT IN (${staff})`,
    )
    .all(list, list, list)
  for (const row of rows) {
    const set = found.get(Number(row.org)) ?? new Set<number>()
    set.add(Number(row.person))
    found.set(Number(row.org), set)
  }
  return found
}

/** Phones on each organization's source records, E.164 only: a number without a country code is no evidence. */
const phonesOf = (database: CacheDatabase, ids: number[]): Map<number, Set<string>> => {
  const found = new Map<number, Set<string>>()
  for (const row of database
    .prepare(
      "SELECT entity_id AS id, fields FROM records WHERE type = 'organization' AND entity_type = 'organization' " +
        "AND deleted_at IS NULL AND entity_id IN (SELECT value FROM json_each(?))",
    )
    .all(JSON.stringify(ids))) {
    const fields = JSON.parse(String(row.fields ?? "{}")) as { phone?: unknown; phones?: unknown }
    const values = [fields.phone, fields.phones].flat().filter((one): one is string => typeof one === "string")
    for (const value of values) {
      const phone = e164Of(value, undefined)
      if (!phone) continue
      const set = found.get(Number(row.id)) ?? new Set<string>()
      set.add(phone)
      found.set(Number(row.id), set)
    }
  }
  return found
}

const shared = <T>(a: Set<T> | undefined, b: Set<T> | undefined): T | undefined =>
  a && b ? [...a].find((one) => b.has(one)) : undefined

/** Merges one run makes at most, so a first run on a large store holds the write lock briefly; the rest wait a sync. */
const MOST_MERGES = 200

/** A same-name group larger than this is a generic name (`Test`, `Clinic`), not one company: no proposals for it. */
const MOST_SAME_NAME = 10

/**
 * NEED-2964 A, extended (WC-DATA-6: a name alone never merges; a name plus an indirect signal may). Organizations that
 * share a strong identifier — a company domain, a company e-mail's domain, a tax id or a registration number — merge.
 * Same folded name merges when they share a person (not the owner, not own staff) or a phone; same name alone is a
 * merge proposal. Never merged by a rule: a pair the owner told apart, and two that each hold a company of one CRM
 * account (a proposal then). Every merge is recorded and can be undone. The caller holds the write lock.
 */
export const matchOrganizations = (context: StoreContext): OrganizationMatching => {
  const { database } = context
  const organizations = liveOrganizations(database)
  const apart = apartPairs(database)
  const accounts = accountsOf(database)
  const proposals = proposalOperationsOver(context)
  const asked = new Set(
    database
      .prepare(
        "SELECT json_extract(payload, '$.organizations[0]') AS a, json_extract(payload, '$.organizations[1]') AS b " +
          `FROM proposed_actions WHERE kind = '${ORGANIZATION_MERGE_KIND}'`,
      )
      .all()
      .map((row) => pairKey(Number(row.a), Number(row.b))),
  )
  const result: OrganizationMatching = { merged: [], proposed: [] }
  const gone = new Set<number>()
  const columns = columnsNaming(database)
  const absorbed = new Map<number, number[]>()
  for (const row of database
    .prepare("SELECT organization_id AS keep, merged_id AS other FROM organization_merges WHERE undone_at IS NULL")
    .all())
    absorbed.set(Number(row.keep), [...(absorbed.get(Number(row.keep)) ?? []), Number(row.other)])
  const lineage = (id: number): number[] => [id, ...(absorbed.get(id) ?? []).flatMap(lineage)]
  // An organization carries what was merged into it: a pair the owner told apart stays apart through any later merge.
  const isApart = (a: number, b: number) => lineage(a).some((x) => lineage(b).some((y) => apart.has(pairKey(x, y))))
  const sameCrmAccount = (a: number, b: number) => shared(accounts.get(a), accounts.get(b)) !== undefined
  const propose = (keep: Live, other: Live, reason: string) => {
    const key = pairKey(keep.id, other.id)
    if (asked.has(key)) return
    asked.add(key)
    const payload: OrganizationMergePayload = { organizations: [keep.id, other.id], name: keep.name, reason }
    proposals.propose({
      kind: ORGANIZATION_MERGE_KIND,
      by: RULE,
      target: `organization:${other.id}`,
      payload,
      reason,
    })
    result.proposed.push({ organizations: [`organization:${keep.id}`, `organization:${other.id}`], reason })
  }
  const carried: Map<number, Set<unknown>>[] = []
  const merge = (keep: Live, other: Live, method: OrganizationMergeMethod, reason: string, evidence: unknown) => {
    result.merged.push(
      mergeOrganizationInto(context, keep.id, other.id, { method, reason, evidence, author: "rules" }, columns),
    )
    gone.add(other.id)
    absorbed.set(keep.id, [...(absorbed.get(keep.id) ?? []), other.id])
    for (const map of [accounts as Map<number, Set<unknown>>, ...carried]) {
      const into = map.get(keep.id) ?? new Set<unknown>()
      for (const one of map.get(other.id) ?? []) into.add(one)
      map.set(keep.id, into)
    }
  }
  const groupMerge = (
    members: Live[],
    decide: (
      keep: Live,
      other: Live,
    ) => { method: OrganizationMergeMethod; reason: string; evidence: unknown } | string | null,
  ) => {
    const sorted = members.filter((one) => !gone.has(one.id)).sort(keeperFirst)
    const names: [Live, Live, string][] = []
    for (const [at, keep] of sorted.entries())
      for (const other of sorted.slice(at + 1)) {
        if (gone.has(keep.id) || gone.has(other.id) || isApart(keep.id, other.id)) continue
        const outcome = decide(keep, other)
        if (outcome === null) continue
        if (typeof outcome === "string") names.push([keep, other, outcome])
        else if (sameCrmAccount(keep.id, other.id))
          propose(keep, other, `${outcome.reason}, but one CRM account holds both as two companies`)
        else if (result.merged.length < MOST_MERGES)
          merge(keep, other, outcome.method, outcome.reason, outcome.evidence)
      }
    // A name alone is asked about only after the signals merged what they could, and only against the first left.
    const first = sorted.find((one) => !gone.has(one.id))
    for (const [keep, other, reason] of names) if (keep === first && !gone.has(other.id)) propose(keep, other, reason)
  }

  for (const { method, value, ids } of strongKeys(database).values()) {
    const members = [...ids].flatMap((id) => organizations.get(id) ?? [])
    if (members.length < 2) continue
    const shown = method === "domain" ? value : value.replace(/^[^:]+:[^:]+:/, "")
    groupMerge(members, () => ({ method, reason: `both hold ${shown}`, evidence: { [method]: value } }))
  }
  const byName = new Map<string, Live[]>()
  for (const one of organizations.values()) {
    if (gone.has(one.id)) continue
    const folded = foldedOrganizationName(one.name)
    if (folded === undefined) continue
    byName.set(folded, [...(byName.get(folded) ?? []), one])
  }
  const groups = [...byName.entries()].filter(([, members]) => members.length > 1)
  const ids = groups.flatMap(([, members]) => members.map(({ id }) => id))
  if (ids.length === 0) return result
  const people = tiedPeople(database, ids)
  const phones = phonesOf(database, ids)
  carried.push(people as Map<number, Set<unknown>>, phones as Map<number, Set<unknown>>)
  for (const [folded, members] of groups) {
    const generic = members.length > MOST_SAME_NAME
    groupMerge(members, (keep, other) => {
      const person = shared(people.get(keep.id), people.get(other.id))
      if (person !== undefined)
        return {
          method: "name+person",
          reason: `same name "${folded}" and person:${person} is tied to both`,
          evidence: { name: folded, person: `person:${person}` },
        }
      const phone = shared(phones.get(keep.id), phones.get(other.id))
      if (phone !== undefined)
        return {
          method: "name+phone",
          reason: `same name "${folded}" and both list ${phone}`,
          evidence: { name: folded, phone },
        }
      return generic ? null : `same name "${folded}", nothing else in common yet`
    })
  }
  return result
}
