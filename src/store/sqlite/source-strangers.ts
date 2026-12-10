/**
 * A person known only as a tracker's or code source's user, or by the mail contact its own address made (which no
 * account has seen), with no tie: a search's person lane leaves them out, as `people list` does by kind.
 */
export const SOURCE_STRANGER = (person: string) => {
  const ofSource = (identity: string) => `(EXISTS (SELECT 1 FROM accounts sa JOIN tracker_items su
      ON su.account_id = sa.id AND su.kind = 'user' AND su.external_id = ${identity}.external_id
      WHERE sa.provider = ${identity}.provider)
    OR EXISTS (SELECT 1 FROM accounts sa JOIN code_identities sc ON sc.account_id = sa.id
      AND sc.external_id = ${identity}.external_id WHERE sa.provider = ${identity}.provider))`
  return `(${person}.owner = 0 AND ${person}.kind IN ('stranger', 'automated', 'unsorted')
  AND EXISTS (SELECT 1 FROM identity_links sl JOIN identities si ON si.id = sl.identity_id
    WHERE sl.person_id = ${person}.id AND ${ofSource("si")})
  AND NOT EXISTS (SELECT 1 FROM identity_links sl JOIN identities si ON si.id = sl.identity_id
    WHERE sl.person_id = ${person}.id AND NOT ${ofSource("si")}
      AND NOT (si.provider = 'email' AND NOT EXISTS (SELECT 1 FROM account_identities sx WHERE sx.identity_id = si.id))))`
}
