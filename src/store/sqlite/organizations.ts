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

export interface OrganizationsStore {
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
}

export const organizationsStoreOver = (context: StoreContext): OrganizationsStore => ({
  eraseOrganization: async (organization, by, { apply }) =>
    write(context.database, () => {
      const id = Number(/([1-9]\d*)$/u.exec(organization.trim())?.[1])
      // Read before the erase takes the addresses; kept only if the erase goes through.
      if (apply && Number.isInteger(id)) refuseDomainsOf(context.database, id, context.now())
      return eraseOrganization(context, organization, by, apply)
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

const liveOrganization = (database: StoreContext["database"], organization: string): number => {
  const thing = thingOf(database, organization.includes(":") ? organization : `organization:${organization}`)
  const live =
    thing?.type === "organization" &&
    database.prepare("SELECT id FROM organizations WHERE id = ? AND deleted_at IS NULL").get(thing.id)
  if (!live) throw new CliError("not_found", `no organization ${organization}`, { reason: "organization.not-found" })
  return Number(live.id)
}

const organizationsReadsOver = ({ database, now }: StoreContext): Omit<OrganizationsStore, "eraseOrganization"> => ({
  organizations: async (query, filter = {}) => {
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
        .slice(0, 500)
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
          "ORDER BY name, id LIMIT 500",
      )
      .all(...(where?.params ?? []), ...(category?.params ?? []))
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
