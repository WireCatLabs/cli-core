import type { Provider } from "../../domain/models.js"
import type { PersonFacts } from "../types.js"
import { identityPk } from "./identities.js"
import { openIdentityLink } from "./identity-proposals.js"
import type { StoreContext } from "./open.js"
import { joinByAddress, noteAddress } from "./person-links.js"
import { PROPOSAL_SCORE, RULE } from "./person-match-scan.js"

/**
 * People an account's source lists, as identities it has seen: one with an address joins the mail contact of that
 * exact address, and a pair the owner rejected is proposed again. Runs in the caller's write.
 */
export const saveAccountPeople = (
  context: StoreContext,
  accountId: number,
  provider: Provider,
  people: readonly PersonFacts[],
): number[] => {
  const saved: number[] = []
  for (const person of people) {
    saved.push(identityPk(context, accountId, provider, person.id, person.name, person))
    if (person.email) noteAddress(context, { provider, id: person.id }, person.email)
  }
  // Every address of the batch is noted before any joins, so one shared by the whole batch is seen as shared.
  for (const person of people) {
    if (!person.email) continue
    const held = joinByAddress(context, { provider, id: person.id }, person.email, provider)
    if (held)
      openIdentityLink(context, {
        ...held,
        joins: "person",
        signal: "email",
        by: RULE,
        score: PROPOSAL_SCORE.newEvidence,
      })
  }
  return saved
}
