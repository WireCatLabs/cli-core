import { CliError } from "@wirecat/cli-base"
import { getDomain } from "../../bundled/tldts.js"
import type { CacheDatabase } from "../driver.js"
import { companyDomainOf } from "./domain-organizations.js"
import type { StoreContext } from "./open.js"
import { e164Of } from "./person-matcher.js"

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

/**
 * Sites where anyone has a page: a CRM's website field often holds a company's page there, which names the site, not
 * the company, so its domain never identifies a company.
 */
const HOSTED_SITES = new Set([
  "facebook.com",
  "fb.com",
  "instagram.com",
  "linkedin.com",
  "twitter.com",
  "x.com",
  "youtube.com",
  "tiktok.com",
  "t.me",
  "telegram.me",
  "vk.com",
  "ok.ru",
  "wa.me",
  "whatsapp.com",
  "google.com",
  "goo.gl",
  "business.site",
  "blogspot.com",
  "wordpress.com",
  "wixsite.com",
  "wix.com",
  "tilda.ws",
  "notion.site",
  "github.io",
  "github.com",
  "linktr.ee",
  "taplink.cc",
  "avito.ru",
  "2gis.ru",
  "yandex.ru",
  "hh.ru",
  "etsy.com",
  "amazon.com",
  "medium.com",
  "substack.com",
])

/** Whether a domain is a company's own: not free mail or a sending platform, and not a site of everyone's pages. */
export const ownsDomain = (domain: string): boolean =>
  !HOSTED_SITES.has(domain) && companyDomainOf(`x@${domain}`) === domain

const heldIdentity = ({ database, now }: Pick<StoreContext, "database" | "now">, provider: string, value: string) => {
  const at = now()
  database
    .prepare(
      "INSERT INTO identities (provider, external_id, created_at, updated_at) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT (provider, external_id) DO NOTHING",
    )
    .run(provider, value, at, at)
  return Number(
    database.prepare("SELECT id FROM identities WHERE provider = ? AND external_id = ?").get(provider, value)?.id,
  )
}

/**
 * A CRM company's website domain and e-mails become its organization's identifiers (`domain`, `org-email`, and each
 * e-mail's domain), as an import's do; free mail and sending platforms give none. Kept when the CRM drops them.
 */
export const holdCompanyIdentifiers = (
  context: Pick<StoreContext, "database" | "now">,
  organization: number,
  company: { website?: string | null; emails?: readonly string[] | undefined },
  provider: string,
): void => {
  const wanted: [string, string][] = []
  if (company.website) {
    const host = hostOf(company.website)
    const domain = host === undefined ? undefined : companyDomainOf(`x@${host}`)
    if (domain !== undefined && ownsDomain(domain)) wanted.push(["domain", domain])
  }
  for (const email of company.emails ?? []) {
    const address = email.trim().toLowerCase()
    const domain = companyDomainOf(address)
    if (domain === undefined || !ownsDomain(domain)) continue
    wanted.push(["org-email", address], ["domain", domain])
  }
  const at = context.now()
  const hold = context.database.prepare(
    "INSERT OR IGNORE INTO organization_identities (identity_id, organization_id, method, author, created_at, " +
      "updated_at) VALUES (?, ?, 'crm', ?, ?, ?)",
  )
  for (const [kind, value] of wanted) hold.run(heldIdentity(context, kind, value), organization, provider, at, at)
}

/**
 * What a CRM company's record keeps for matching: its website, and its phones in E.164 for the same-name rule (one
 * without a country code is dropped).
 */
export const companyFields = (company: {
  website?: string | null
  phones?: readonly string[] | undefined
}): { website?: string; phones?: string[] } => {
  const phones = [...new Set((company.phones ?? []).flatMap((phone) => e164Of(phone, undefined) ?? []))]
  return { ...(company.website ? { website: company.website } : {}), ...(phones.length ? { phones } : {}) }
}
