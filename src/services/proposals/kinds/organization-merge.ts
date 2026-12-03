import type { MessageStore, ProposedAction } from "../../../store/index.js"
import { ORGANIZATION_MERGE_KIND, type OrganizationMergePayload, proposerOfAction } from "../../../store/index.js"
import type { Decided, ProposalKind, ProposalRow } from "../types.js"
import { actionStatus, kept, pushed, storedStatus } from "./shared.js"

const rowOf = (action: ProposedAction): ProposalRow => {
  const [keep, other] = (action.payload as OrganizationMergePayload).organizations
  return {
    id: action.id,
    kind: ORGANIZATION_MERGE_KIND,
    status: actionStatus(action.status),
    project: null,
    subject: `organization:${other}`,
    object: `organization:${keep}`,
    summary: `organization:${other} may be the same company as organization:${keep} (${action.reason ?? "same name"})`,
    proposedBy: proposerOfAction(action),
    reason: action.reason,
    evidence: [],
    score: null,
    signals: null,
    parts: null,
    createdAt: action.createdAt,
  }
}

/** Two organizations of one name and nothing else in common: only the owner says whether they are one company. */
export const organizationMergeKind = (store: Pick<MessageStore, "knowledge" | "proposedActions">): ProposalKind => ({
  kind: ORGANIZATION_MERGE_KIND,
  stored: [ORGANIZATION_MERGE_KIND],
  ownerOnly: true,
  list: async (filter) => {
    const status = storedStatus(filter)
    const { items } = await store.proposedActions.list({
      kinds: [ORGANIZATION_MERGE_KIND],
      ...(status === undefined ? {} : { status }),
      ...pushed(filter),
    })
    return kept(items.map(rowOf), filter)
  },
  get: async (id) => rowOf(await store.proposedActions.get(id)),
  decide: async (id, { confirm, by, reason }): Promise<Decided> => {
    const { merge } = await store.knowledge.decideOrganizationMerge(id, {
      confirm,
      by,
      ...(reason === undefined ? {} : { reason }),
    })
    return {
      id,
      kind: ORGANIZATION_MERGE_KIND,
      status: confirm ? "confirmed" : "rejected",
      made: merge === null ? [] : [merge.organization],
    }
  },
})
