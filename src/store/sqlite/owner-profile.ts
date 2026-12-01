import { ADDED_ACCOUNT, ADDED_PROVIDER } from "../../domain/providers.js"
import { usableLinkSql } from "../../domain/relations.js"
import type { PersonRecord } from "../types.js"
import { ownerPerson } from "./actors.js"
import { linkKind } from "./link-kinds.js"
import type { StoreContext } from "./open.js"
import { organizationOf } from "./organizations.js"
import { personByUid } from "./person-links.js"

type Row = Record<string, unknown>

/** The role of the `about` link that marks the one note or folder telling who a person or company is. */
export const PROFILE_ROLE = "profile"

/** The note of role `profile` about a person or company, whole. */
export interface ProfileText {
  ref: string
  text: string
  revision: number
  updatedAt: string
}

/** A source the owner added by hand about a person or company. */
export interface ProfileFile {
  ref: string
  title: string | null
  kept: "text" | "copy"
}

/** A documents account (a folder import) linked `about` of role `profile` to a person or company. */
export interface ProfileFolder {
  /** `<provider>:<account>`, as `--source` takes it. */
  source: string
  /** The folder on this computer, when the import kept it in the account's settings. */
  path: string | null
  documents: number
  /** When a document of it last changed, else when the account was last written. */
  importedAt: string
}

export interface ProfileCompany {
  ref: string
  name: string
  ownBy: "owner" | "crm" | null
  domains: string[]
  /** The owner's role and position from a usable `member-of` link to it; `null` when none says. */
  role: string | null
  position: string | null
  about: ProfileText | null
  files: ProfileFile[]
  folders: ProfileFolder[]
}

export interface OwnerProfile {
  /** The store's owner row, which every store has, with the identities linked to it so far (often none). */
  person: PersonRecord & { ref: string }
  about: ProfileText | null
  files: ProfileFile[]
  folders: ProfileFolder[]
  /** Every own company, by id. */
  companies: ProfileCompany[]
}

export interface OwnerProfileStore {
  /** Who the owner is and the owner's own companies, with what tells about each: one read for an agent. */
  ownerProfile(): Promise<OwnerProfile>
}

const iso = (value: unknown) => new Date(Number(value)).toISOString()

export const ownerProfileOver = (context: StoreContext): OwnerProfileStore => {
  const { database, now } = context
  const about = (type: string, id: number): ProfileText | null => {
    const row = database
      .prepare(
        "SELECT n.id, n.body, n.revision, n.updated_at FROM links l JOIN notes n ON n.id = l.from_id " +
          `WHERE l.from_type = 'note' AND l.kind = ${linkKind("about")} AND l.role = ? AND l.confirmed = 1 AND l.to_type = ? AND l.to_id = ? ` +
          "AND l.deleted_at IS NULL AND n.deleted_at IS NULL ORDER BY n.updated_at DESC, n.id DESC LIMIT 1",
      )
      .get(PROFILE_ROLE, type, id)
    return row
      ? {
          ref: `note:${row.id}`,
          text: String(row.body ?? ""),
          revision: Number(row.revision),
          updatedAt: iso(row.updated_at),
        }
      : null
  }
  const files = (type: string, id: number): ProfileFile[] =>
    database
      .prepare(
        "SELECT DISTINCT d.id, d.title, d.storage FROM links l JOIN documents d ON d.id = l.from_id " +
          "JOIN accounts a ON a.id = d.account_id AND a.provider = ? AND a.external_id = ? " +
          `WHERE l.from_type = 'document' AND l.kind = ${linkKind("about")} AND l.confirmed = 1 AND l.to_type = ? ` +
          "AND l.to_id = ? AND l.deleted_at IS NULL AND d.deleted_at IS NULL ORDER BY d.id",
      )
      .all(ADDED_PROVIDER, ADDED_ACCOUNT, type, id)
      .map((row: Row) => ({
        ref: `document:${row.id}`,
        title: row.title == null ? null : String(row.title),
        kept: row.storage === "copy" ? "copy" : "text",
      }))
  const folders = (type: string, id: number): ProfileFolder[] =>
    database
      .prepare(
        "SELECT DISTINCT a.id, a.provider, a.external_id, a.settings, " +
          "coalesce((SELECT max(d.updated_at) FROM documents d WHERE d.account_id = a.id), a.updated_at) AS read_at, " +
          "(SELECT count(*) FROM documents d WHERE d.account_id = a.id AND d.deleted_at IS NULL) AS documents " +
          "FROM links l JOIN accounts a ON a.id = l.from_id " +
          `WHERE l.from_type = 'account' AND l.kind = ${linkKind("about")} AND l.role = ? AND l.confirmed = 1 AND l.to_type = ? ` +
          "AND l.to_id = ? AND l.deleted_at IS NULL ORDER BY a.id",
      )
      .all(PROFILE_ROLE, type, id)
      .map((row: Row) => {
        let path: unknown
        try {
          path = (JSON.parse(String(row.settings ?? "{}")) as { path?: unknown }).path
        } catch {}
        return {
          source: `${row.provider}:${row.external_id}`,
          path: typeof path === "string" ? path : null,
          documents: Number(row.documents),
          importedAt: iso(row.read_at),
        }
      })
  const domains = (id: number): string[] =>
    database
      .prepare(
        "SELECT DISTINCT i.external_id FROM organization_identities oi JOIN identities i ON i.id = oi.identity_id " +
          "WHERE oi.organization_id = ? AND i.provider = 'domain' ORDER BY i.external_id",
      )
      .all(id)
      .map((row: Row) => String(row.external_id))
  const membership = (person: number, organization: number) => {
    const row = database
      .prepare(
        `SELECT l.role, json_extract(l.metadata, '$.position') AS position FROM links l WHERE l.kind = ${linkKind("member-of")} ` +
          "AND l.from_type = 'person' AND l.from_id = ? AND l.to_type = 'organization' AND l.to_id = ? " +
          `AND ${usableLinkSql("l", now())} ORDER BY l.account_id IS NOT NULL, l.id LIMIT 1`,
      )
      .get(person, organization)
    return {
      role: row?.role == null ? null : String(row.role),
      position: typeof row?.position === "string" ? row.position : null,
    }
  }
  return {
    ownerProfile: async () => {
      const owner = ownerPerson(database).id
      const record = personByUid(context, String(owner)) ?? { uid: String(owner), name: null, identities: [] }
      const companies = database
        .prepare(
          "SELECT * FROM organizations WHERE deleted_at IS NULL AND json_extract(metadata, '$.own') = 1 ORDER BY id",
        )
        .all()
        .map((row: Row) => {
          const organization = organizationOf(row)
          const id = Number(organization.id)
          return {
            ref: organization.ref,
            name: organization.name,
            ownBy: organization.ownBy,
            domains: domains(id),
            ...membership(owner, id),
            about: about("organization", id),
            files: files("organization", id),
            folders: folders("organization", id),
          }
        })
      return {
        person: { ...record, ref: `person:${owner}` },
        about: about("person", owner),
        files: files("person", owner),
        folders: folders("person", owner),
        companies,
      }
    },
  }
}
