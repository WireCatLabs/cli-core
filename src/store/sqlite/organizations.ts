import { CliError } from "@wirecat/cli-base"
import { evaluate, type QueryAst, timezoneOf, walkQuery } from "@wirecat/cli-base/query"
import type { Sector } from "../../domain/organization-sectors.js"
import type { Decider } from "../decisions.js"
import { ORGANIZATIONS_QUERY } from "../knowledge-query.js"
import { refuseDomainsOf } from "./domain-organizations.js"
import type { ORGANIZATION_KINDS, SCOPES } from "./knowledge.js"
import type { StoreContext } from "./open.js"
import { categorySql, type OrganizationFilter } from "./organization-categories.js"
import { companyDomain, holdDomains, releaseDomains } from "./organization-domains.js"
import { eraseOrganization, type OrganizationErasure } from "./organization-erase.js"
import { matchOrganizations, type OrganizationMatching, type OrganizationMergePayload } from "./organization-matcher.js"
import {
  mergeOrganizationInto,
  ORGANIZATION_MERGE_KIND,
  type OrganizationMerge,
  organizationMerges,
  undoOrganizationMerge,
} from "./organization-merges.js"
import { ownerOnly } from "./person-merges.js"
import { proposalOperationsOver } from "./proposed-actions.js"
import { queryFilter } from "./query-filter.js"
import { thingOf } from "./things.js"
import { write } from "./transaction.js"

type Row = Record<string, unknown>

export interface Organization {
  id: string
  ref: string
  kind: (typeof ORGANIZATION_KINDS)[number]
  name: string
  scope: (typeof SCOPES)[number]
  /** What it does, from the company domains it holds (`domain-organizations.ts`); none for most. */
  sector: Sector | null
  /** One of the owner's own companies: his mark, else a CRM's own-company flag. */
  own: boolean
  /** Who said whether it is own: the owner, whose word a CRM never changes, or a CRM; `null` when nobody did. */
  ownBy: "owner" | "crm" | null
  createdAt: string
}

export const organizationOf = (row: Row): Organization => {
  const metadata = JSON.parse(String(row.metadata ?? "{}")) as { sector?: Sector; own?: unknown; own_by?: unknown }
  return {
    id: String(row.id),
    ref: `organization:${row.id}`,
    kind: row.kind as Organization["kind"],
    name: String(row.name),
    scope: row.scope as Organization["scope"],
    sector: metadata.sector ?? null,
    own: metadata.own === true,
    ownBy: metadata.own_by === "owner" || metadata.own_by === "crm" ? metadata.own_by : null,
    createdAt: new Date(Number(row.created_at)).toISOString(),
  }
}

/** An organization as search by company reads it: what identifies it and how much hangs on it. */
export interface OrganizationIndexRow {
  ref: string
  name: string
  createdAt: string
  /** Its website and company e-mail domains, tax ids and registration numbers, as held. */
  identifiers: string[]
  /** People `member-of` it now. */
  people: number
  /** Its deals still open. */
  openDeals: number
  /** The source accounts (`<provider>:<account>`) whose records are this organization: one per CRM or import it joins. */
  sources: string[]
}

/** A person's current `member-of` an organization, with the role and position the link holds. */
export interface OrganizationMember {
  person: string
  personName: string | null
  organization: string
  organizationName: string
  role: string | null
  position: string | null
}

export interface OrganizationsStore {
  /**
   * Every live organization with its identifiers, counts and sources, for search by company and the companies list;
   * with `refs`, only those.
   */
  organizationIndex(refs?: readonly string[]): Promise<OrganizationIndexRow[]>
  /** Every current `member-of` an organization; with `people`, only theirs. */
  organizationMembers(people?: readonly string[]): Promise<OrganizationMember[]>
  /** At most 500, by name; with `filter.category`, only that category's, chosen in SQL. */
  organizations(query?: QueryAst, filter?: OrganizationFilter): Promise<Organization[]>
  /** Renames an organization given as `organization:<id>` or by its id; its kind and scope stay. */
  updateOrganization(organization: string, input: { name: string }): Promise<Organization>
  /**
   * The owner says whether an organization is one of his own; a CRM sync never changes his word. `null` hands it back
   * to the CRM's own-company flag.
   */
  setOwnOrganization(organization: string, own: boolean | null): Promise<{ ref: string; own: boolean }>
  /** The owner's own companies: the owner's mark, else a CRM's own-company flag (`metadata.own`). */
  ownOrganizations(): Promise<Organization[]>
  /**
   * The owner gives an organization its website domains, as `domain` identities. Free mail is refused
   * (`organization.domain-free-mail`), and so is a domain another organization holds (`organization.domain-held`,
   * naming it); nothing is written then. Answers all its domains.
   */
  addOrganizationDomains(organization: string, domains: readonly string[]): Promise<{ ref: string; domains: string[] }>
  /** The owner takes website domains back from an organization; one it does not hold is skipped. Answers its domains. */
  removeOrganizationDomains(
    organization: string,
    domains: readonly string[],
  ): Promise<{ ref: string; domains: string[] }>
  /**
   * Deletes an organization and what memo knows of it alone; see `eraseOrganization`. `apply: false` answers what
   * would go and changes nothing. The owner's alone; refused for the owner's own companies.
   */
  eraseOrganization(organization: string, by: Decider, options: { apply: boolean }): Promise<OrganizationErasure>
  /** The owner merges `other` into `keep`; recorded, and undone by `unmergeOrganization`. */
  mergeOrganizations(keep: string, other: string, by: Decider): Promise<OrganizationMerge>
  /** Takes back the merge that took `merged` (`organization:<id>`); the pair is apart from then on. The owner's alone. */
  unmergeOrganization(merged: string, by: Decider): Promise<OrganizationMerge>
  /** The merges into an organization and the one that took it, newest first; a merged one is named by its old ref. */
  organizationMerges(organization: string): Promise<OrganizationMerge[]>
  /**
   * Merges organizations that share a strong identifier, or a name plus a shared person or phone; proposes a merge for
   * a name alone. CRM sync and imports run it at their end.
   */
  matchOrganizations(): Promise<OrganizationMatching>
  /**
   * The owner's word on an `organization_merge` proposal: confirmed merges the pair, rejected keeps it apart for good.
   * Refused when either organization is gone or merged since.
   */
  decideOrganizationMerge(
    id: string,
    decision: { confirm: boolean; by: Decider; reason?: string },
  ): Promise<{ merge: OrganizationMerge | null }>
}

const organizationId = (database: StoreContext["database"], organization: string): number => {
  const asked = /^(?:organization:)?([1-9]\d*)$/u.exec(organization.trim())?.[1]
  const row = asked && database.prepare("SELECT id FROM organizations WHERE id = ?").get(Number(asked))
  if (!row) throw new CliError("not_found", `no organization ${organization}`, { reason: "organization.not-found" })
  return Number(row.id)
}

export const organizationsStoreOver = (context: StoreContext): OrganizationsStore => ({
  eraseOrganization: async (organization, by, { apply }) =>
    write(context.database, () => {
      const id = Number(/([1-9]\d*)$/u.exec(organization.trim())?.[1])
      // Read before the erase takes the addresses; kept only if the erase goes through.
      if (apply && Number.isInteger(id)) refuseDomainsOf(context.database, id, context.now())
      return eraseOrganization(context, organization, by, apply)
    }),
  mergeOrganizations: async (keep, other, by) =>
    write(context.database, () => {
      ownerOnly(by, "merges organizations")
      const kept = liveOrganization(context.database, keep)
      const merged = liveOrganization(context.database, other)
      return mergeOrganizationInto(context, kept, merged, {
        method: "owner",
        reason: "the owner merged them",
        author: "owner",
      })
    }),
  unmergeOrganization: async (merged, by) =>
    write(context.database, () => {
      ownerOnly(by, "undoes a merge of organizations")
      return undoOrganizationMerge(context, organizationId(context.database, merged), "owner")
    }),
  organizationMerges: async (organization) =>
    organizationMerges(context.database, organizationId(context.database, organization)),
  matchOrganizations: async () => write(context.database, () => matchOrganizations(context)),
  decideOrganizationMerge: async (id, { confirm, by, reason }) =>
    write(context.database, () => {
      ownerOnly(by, "decides whether two organizations are one")
      const operations = proposalOperationsOver(context)
      const action = operations.get(id)
      if (action.kind !== ORGANIZATION_MERGE_KIND)
        throw new CliError("validation_error", `${id} is not a proposed merge of organizations`, {
          reason: "proposal.wrong-kind",
        })
      if (action.status !== "proposed")
        throw new CliError("validation_error", `${id} is already ${action.status}`, { reason: "proposal.wrong-state" })
      if (!confirm) {
        operations.reject(id, "owner", reason?.trim() ? { reason: reason.trim() } : undefined)
        return { merge: null }
      }
      const [keep, other] = (action.payload as OrganizationMergePayload).organizations
      const merge = mergeOrganizationInto(context, keep, other, {
        method: "owner",
        reason: `the owner confirmed: ${action.reason ?? "same name"}`,
        author: "owner",
      })
      operations.approve(id, { organization: merge.organization, merged: merge.merged }, "owner")
      return { merge }
    }),
  ...organizationsReadsOver(context),
})

/** The owner's word that an organization is his own, or not; `null` hands it back to a CRM's flag. */
export const markOwn = (
  { database, now }: Pick<StoreContext, "database" | "now">,
  id: number,
  own: boolean | null,
): { ref: string; own: boolean } | undefined => {
  const set =
    own === null
      ? "json_remove(coalesce(metadata, '{}'), '$.own', '$.own_by')"
      : `json_set(coalesce(metadata, '{}'), '$.own', json('${own}'), '$.own_by', 'owner')`
  const row = database
    .prepare(
      `UPDATE organizations SET metadata = ${set}, updated_at = ? WHERE id = ? AND deleted_at IS NULL RETURNING id, metadata`,
    )
    .get(now(), id)
  if (!row) return undefined
  const metadata = JSON.parse(String(row.metadata ?? "{}")) as { own?: unknown }
  return { ref: `organization:${row.id}`, own: metadata.own === true }
}

/** A CRM's own-company flag on its company's organization. The owner's mark (`own_by: "owner"`) is his: the CRM sets
 * and clears only its own. */
export const markOwnByCrm = (
  database: StoreContext["database"],
  id: number,
  own: boolean,
  was: { own: boolean; record: number | null },
  at: number,
) => {
  if (own)
    database
      .prepare(
        "UPDATE organizations SET metadata = json_set(coalesce(metadata, '{}'), '$.own', json('true'), " +
          "'$.own_by', 'crm'), updated_at = ? WHERE id = ? " +
          "AND json_extract(coalesce(metadata, '{}'), '$.own_by') IS NOT 'owner' " +
          "AND json_extract(coalesce(metadata, '{}'), '$.own') IS NOT 1",
      )
      .run(at, id)
  else if (was.own)
    // A merged organization may hold another CRM's company that still says own: that CRM's word stands.
    database
      .prepare(
        "UPDATE organizations SET metadata = json_remove(metadata, '$.own', '$.own_by'), updated_at = ? " +
          "WHERE id = ? AND json_extract(metadata, '$.own_by') IS 'crm' AND NOT EXISTS (SELECT 1 FROM records r " +
          "WHERE r.type = 'organization' AND r.entity_type = 'organization' AND r.entity_id = ? " +
          "AND r.deleted_at IS NULL AND r.id IS NOT ? AND json_extract(r.fields, '$.own') = 1)",
      )
      .run(at, id, id, was.record)
}

const liveOrganization = (database: StoreContext["database"], organization: string): number => {
  const thing = thingOf(database, organization.includes(":") ? organization : `organization:${organization}`)
  const live =
    thing?.type === "organization" &&
    database.prepare("SELECT id FROM organizations WHERE id = ? AND deleted_at IS NULL").get(thing.id)
  if (!live) throw new CliError("not_found", `no organization ${organization}`, { reason: "organization.not-found" })
  return Number(live.id)
}

type Writes =
  | "eraseOrganization"
  | "mergeOrganizations"
  | "unmergeOrganization"
  | "organizationMerges"
  | "matchOrganizations"
  | "decideOrganizationMerge"

const organizationsReadsOver = ({ database, now }: StoreContext): Omit<OrganizationsStore, Writes> => ({
  // The unary plus keeps each organization's member count on the links' to_id index: led by from_type, SQLite read
  // every person's link for each organization (1 s per `search all` on 5,000 organizations and 66,000 links, 10 ms
  // after).
  organizationIndex: async (refs) =>
    database
      .prepare(
        `SELECT o.id, o.name, o.created_at,
          (SELECT json_group_array(DISTINCT CASE WHEN i.provider IN ('email', 'org-email')
              THEN substr(i.external_id, instr(i.external_id, '@') + 1) ELSE i.external_id END)
            FROM organization_identities oi JOIN identities i ON i.id = oi.identity_id
            WHERE oi.organization_id = o.id AND (i.provider IN ('domain', 'org-email')
              OR i.provider LIKE 'tax-id:%' OR i.provider LIKE 'registration:%'
              OR (i.provider = 'email' AND oi.method <> 'domain'))) AS identifiers,
          (SELECT count(DISTINCT l.from_id) FROM links l WHERE l.kind = 'member-of' AND +l.from_type = 'person'
            AND l.to_type = 'organization' AND l.to_id = o.id AND l.deleted_at IS NULL
            AND (l.ends_at IS NULL OR l.ends_at > ?)) AS people,
          (SELECT count(*) FROM deals d WHERE d.organization_id = o.id AND d.deleted_at IS NULL
            AND ifnull(d.status, 'open') = 'open') AS open_deals,
          (SELECT json_group_array(DISTINCT a.provider || ':' || a.external_id) FROM records r
            JOIN accounts a ON a.id = r.account_id WHERE r.entity_type = 'organization' AND r.entity_id = o.id
            AND r.deleted_at IS NULL) AS sources
        FROM organizations o WHERE o.deleted_at IS NULL
          AND (? IS NULL OR o.id IN (SELECT value FROM json_each(?))) ORDER BY o.name, o.id LIMIT 5000`,
      )
      .all(
        now(),
        refs === undefined ? null : 1,
        JSON.stringify(refs?.map((ref) => Number(/([1-9]\d*)$/u.exec(ref)?.[1])).filter(Number.isInteger) ?? []),
      )
      .map((row) => ({
        ref: `organization:${row.id}`,
        name: String(row.name),
        createdAt: new Date(Number(row.created_at)).toISOString(),
        identifiers: (JSON.parse(String(row.identifiers ?? "[]")) as string[]).filter(Boolean),
        people: Number(row.people),
        openDeals: Number(row.open_deals),
        sources: (JSON.parse(String(row.sources ?? "[]")) as (string | null)[]).filter((one) => one !== null).sort(),
      })),
  organizationMembers: async (people) => {
    const ids = people?.map((ref) => Number(/([1-9]\d*)$/u.exec(ref)?.[1])).filter(Number.isInteger)
    return database
      .prepare(
        `SELECT l.from_id AS person, p.name AS person_name, o.id AS organization, o.name, l.role,
          json_extract(l.metadata, '$.position') AS position
          FROM links l JOIN organizations o ON o.id = l.to_id AND o.deleted_at IS NULL JOIN persons p ON p.id = l.from_id
          WHERE l.kind = 'member-of' AND l.from_type = 'person' AND l.to_type = 'organization' AND l.deleted_at IS NULL
          AND (l.ends_at IS NULL OR l.ends_at > ?) AND (? IS NULL OR l.from_id IN (SELECT value FROM json_each(?)))
          ORDER BY l.from_id, o.name, l.id LIMIT 20000`,
      )
      .all(now(), ids === undefined ? null : 1, JSON.stringify(ids ?? []))
      .map((row) => ({
        person: `person:${row.person}`,
        personName: row.person_name == null ? null : String(row.person_name),
        organization: `organization:${row.organization}`,
        organizationName: String(row.name),
        role: row.role == null ? null : String(row.role),
        position: row.position == null ? null : String(row.position),
      }))
  },
  organizations: async (query, filter = {}) => {
    const limit = Math.min(500, Math.max(1, Math.trunc(filter.limit ?? 500)))
    const offset = Math.max(0, Math.trunc(filter.offset ?? 0))
    const category = categorySql(filter, now())
    const inCategory = category ? ` AND ${category.sql}` : ""
    // `lower()` folds ASCII only and an organization has no folded copy, so a name filter runs on the rows.
    if (query && walkQuery(query.root).some((node) => node.field === "name"))
      return (
        database
          .prepare(`SELECT * FROM organizations o WHERE deleted_at IS NULL${inCategory} ORDER BY name, id`)
          .all(...(category?.params ?? [])) as Row[]
      )
        .map(organizationOf)
        .filter((one) => evaluate(query, ORGANIZATIONS_QUERY.fields, { ...one, created_at: one.createdAt }))
        .slice(offset, offset + limit)
    const where =
      query &&
      queryFilter(
        query,
        {
          id: { type: "kw", sql: "CAST(id AS TEXT)" },
          kind: { type: "enum", sql: "kind" },
          scope: { type: "enum", sql: "scope" },
          own: { type: "bool", sql: "coalesce(json_extract(metadata, '$.own'), 0)" },
          created_at: { type: "time", sql: "created_at" },
        },
        { zone: timezoneOf() },
      )
    return database
      .prepare(
        `SELECT * FROM organizations o WHERE deleted_at IS NULL${where ? ` AND (${where.sql})` : ""}${inCategory} ` +
          "ORDER BY name, id LIMIT ? OFFSET ?",
      )
      .all(...(where?.params ?? []), ...(category?.params ?? []), limit, offset)
      .map(organizationOf)
  },
  ownOrganizations: async () =>
    database
      .prepare(
        "SELECT * FROM organizations WHERE deleted_at IS NULL AND json_extract(metadata, '$.own') = 1 ORDER BY name, id",
      )
      .all()
      .map(organizationOf),
  updateOrganization: async (organization, { name }) =>
    write(database, () => {
      const title = name.trim()
      if (!title || title.length > 200) throw new CliError("validation_error", "text takes 1–200 characters")
      const thing = thingOf(database, organization.includes(":") ? organization : `organization:${organization}`)
      const row =
        thing?.type === "organization" &&
        database
          .prepare("UPDATE organizations SET name = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL RETURNING *")
          .get(title, now(), thing.id)
      if (!row) throw new CliError("not_found", `no organization ${organization}`)
      return organizationOf(row)
    }),
  setOwnOrganization: async (organization, own) =>
    write(database, () => {
      const thing = thingOf(database, organization.includes(":") ? organization : `organization:${organization}`)
      const row = thing?.type === "organization" && markOwn({ database, now }, thing.id, own)
      if (!row) throw new CliError("not_found", `no organization ${organization}`)
      return row
    }),
  addOrganizationDomains: async (organization, domains) =>
    write(database, () => {
      const wanted = domains.map(companyDomain)
      const id = liveOrganization(database, organization)
      return { ref: `organization:${id}`, domains: holdDomains({ database, now }, id, wanted) }
    }),
  removeOrganizationDomains: async (organization, domains) =>
    write(database, () => {
      // A domain kept before a free-mail pack or a suffix list named it is refused by `companyDomain`, yet still listed.
      const wanted = domains.map((domain) => {
        try {
          return companyDomain(domain)
        } catch {
          return domain.trim().toLowerCase()
        }
      })
      const id = liveOrganization(database, organization)
      return { ref: `organization:${id}`, domains: releaseDomains(database, id, wanted) }
    }),
})
