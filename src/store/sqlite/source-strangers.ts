import { contentAuthorIdentitySql } from "../../domain/content.js"
import { documentAccountProvidersSql } from "../../domain/providers.js"
import { MARKED } from "./person-ties.js"

/**
 * An identity a tracker, code source, content site or documents account named: its user, actor, author or a page's
 * person. Such a source names people it never talked to, so its name alone says little.
 */
const OF_SOURCE = (identity: string) => `(EXISTS (SELECT 1 FROM accounts sa JOIN tracker_items su
      ON su.account_id = sa.id AND su.kind = 'user' AND su.external_id = ${identity}.external_id
      WHERE sa.provider = ${identity}.provider)
    OR EXISTS (SELECT 1 FROM accounts sa JOIN code_identities sc ON sc.account_id = sa.id
      AND sc.external_id = ${identity}.external_id WHERE sa.provider = ${identity}.provider)
    OR EXISTS (SELECT 1 FROM accounts sa JOIN content_authors sw ON sw.account_id = sa.id
      AND ${contentAuthorIdentitySql("sa.external_id", "sw.external_id")} = ${identity}.external_id
      WHERE sa.provider = ${identity}.provider)
    OR ${identity}.provider IN (${documentAccountProvidersSql()}))`

/**
 * Every identity of the person is a source's, or the mail contact its own address made (which no account has seen),
 * and there is at least one.
 */
export const SOURCE_ONLY = (person: string) => `(EXISTS (SELECT 1 FROM identity_links sl
    JOIN identities si ON si.id = sl.identity_id WHERE sl.person_id = ${person} AND ${OF_SOURCE("si")})
  AND NOT EXISTS (SELECT 1 FROM identity_links sl JOIN identities si ON si.id = sl.identity_id
    WHERE sl.person_id = ${person} AND NOT ${OF_SOURCE("si")}
      AND NOT (si.provider = 'email' AND NOT EXISTS (SELECT 1 FROM account_identities sx WHERE sx.identity_id = si.id))))`

/**
 * A person known only from sources (`SOURCE_ONLY`), with no tie and nothing the owner set by hand: a search's person
 * lane leaves them out, as `people list` does by kind. A mark is on one of their identities or on the person. `kindOf` calls a nameless person `unsorted` before it reads
 * their mark, so the mark is read here.
 */
export const SOURCE_STRANGER = (person: string) => `(${person}.owner = 0
  AND ${person}.kind IN ('stranger', 'automated', 'unsorted') AND ${SOURCE_ONLY(`${person}.id`)}
  AND NOT EXISTS (SELECT 1 FROM identity_links ml WHERE ml.person_id = ${person}.id AND ml.identity_id IN (${MARKED}))
  AND NOT EXISTS (SELECT 1 FROM aliases ma WHERE ma.aliasable_type = 'person' AND ma.aliasable_id = ${person}.id)
  AND NOT EXISTS (SELECT 1 FROM notes mn WHERE mn.notable_type = 'person' AND mn.notable_id = ${person}.id
    AND mn.deleted_at IS NULL))`
