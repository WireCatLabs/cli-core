import type { CrmRelationIssue } from "./crm.js"

/** What one save of CRM rows noted about their relations, told back with its count. */
export interface Tally {
  issues: CrmRelationIssue[]
  skippedOwnerRejected: number
  /** Deal owners who are CRM users the source cannot list, so nothing waits for them. */
  unlistedUsers: number
  droppedPending: number
}

export const tallied = (): Tally => ({ issues: [], skippedOwnerRejected: 0, unlistedUsers: 0, droppedPending: 0 })

export const relationNotes = ({ issues, skippedOwnerRejected, unlistedUsers, droppedPending }: Tally) => ({
  ...(issues.length ? { issues } : {}),
  ...(skippedOwnerRejected ? { skippedOwnerRejected } : {}),
  ...(unlistedUsers ? { unlistedUsers } : {}),
  ...(droppedPending ? { droppedPending } : {}),
})
