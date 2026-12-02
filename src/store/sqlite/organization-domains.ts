import { CliError } from "@wirecat/cli-base"
import { getDomain } from "../../bundled/tldts.js"
import type { CacheDatabase } from "../driver.js"
import { companyDomainOf } from "./domain-organizations.js"
import type { StoreContext } from "./open.js"

/** How the owner's own word on a domain is marked in `organization_identities.method`. */
const BY_OWNER = "owner"

const hostOf = (input: string): string | undefined => {
  const text = input.trim()
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`).hostname.replace(/\.$/, "")
  } catch {
    return undefined
  }
}

/**
 * The domain the owner types, kept as mail groups it: the registrable part (`app.northwind.example` is
 * `northwind.example`), lower case, IDN as punycode. Free mail, throwaway mail and sending platforms are refused: anyone
 * has an address there, so the domain names no company.
 */
export const companyDomain = (input: string): string => {
  const host = hostOf(input)
  if (host === undefined || !host.includes(".") || getDomain(host) === null)
    throw new CliError("validation_error", `${input} is not a domain, such as example.com`, {
      reason: "organization.domain-invalid",
    })
  const domain = companyDomainOf(`x@${host}`)
  if (domain === undefined)
    throw new CliError(
      "validation_error",
      `${host} is a free mail or sending domain: anyone has an address there, so it names no company`,
      { reason: "organization.domain-free-mail" },
    )
  return domain
}

/** Live organizations that hold the domain: as a `domain` identity, or an address at it or a subdomain of it. */
export const domainHolders = (database: CacheDatabase, domain: string): number[] =>
  database
    .prepare(
      "SELECT DISTINCT o.id FROM organizations o JOIN organization_identities oi ON oi.organization_id = o.id " +
        "JOIN identities i ON i.id = oi.identity_id WHERE o.deleted_at IS NULL AND ((i.provider = 'domain' AND " +
        "i.external_id = ?) OR (i.provider IN ('email', 'org-email') AND (substr(lower(i.external_id), -length(?)) = ? " +
        "OR substr(lower(i.external_id), -length(?)) = ?))) " +
        "ORDER BY o.id",
    )
    .all(domain, `@${domain}`, `@${domain}`, `.${domain}`, `.${domain}`)
    .map((row) => Number(row.id))

/** Gives each domain to the organization, refusing one that another organization holds; answers its domains. */
export const holdDomains = (
  { database, now }: Pick<StoreContext, "database" | "now">,
  organization: number,
  domains: readonly string[],
): string[] => {
  for (const domain of domains) {
    const other = domainHolders(database, domain).find((id) => id !== organization)
    if (other !== undefined)
      throw new CliError(
        "conflict",
        `organization:${other} already holds ${domain}; one domain names one company. Merge them, or add the domain ` +
          "to that one",
        { reason: "organization.domain-held", organization: `organization:${other}`, domain },
      )
  }
  const at = now()
  for (const domain of domains) {
    database
      .prepare(
        "INSERT INTO identities (provider, external_id, created_at, updated_at) VALUES ('domain', ?, ?, ?) " +
          "ON CONFLICT (provider, external_id) DO NOTHING",
      )
      .run(domain, at, at)
    database
      .prepare(
        "INSERT INTO organization_identities (identity_id, organization_id, method, author, created_at, updated_at) " +
          "SELECT id, ?, ?, 'owner', ?, ? FROM identities WHERE provider = 'domain' AND external_id = ? " +
          "ON CONFLICT (identity_id, organization_id) DO NOTHING",
      )
      .run(organization, BY_OWNER, at, at, domain)
  }
  return domainsOf(database, organization)
}

export const releaseDomains = (database: CacheDatabase, organization: number, domains: readonly string[]): string[] => {
  const release = database.prepare(
    "DELETE FROM organization_identities WHERE organization_id = ? AND identity_id IN " +
      "(SELECT id FROM identities WHERE provider = 'domain' AND external_id = ?)",
  )
  for (const domain of domains) release.run(organization, domain)
  return domainsOf(database, organization)
}

const domainsOf = (database: CacheDatabase, organization: number): string[] =>
  database
    .prepare(
      "SELECT i.external_id FROM organization_identities oi JOIN identities i ON i.id = oi.identity_id " +
        "WHERE oi.organization_id = ? AND i.provider = 'domain' ORDER BY i.external_id",
    )
    .all(organization)
    .map((row) => String(row.external_id))
