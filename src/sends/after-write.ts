import { CliError, isCliError } from "@wirecat/cli-base"

/** A write the service has made, as the error of a step after it names it. */
export interface MadeWrite {
  operationId: string
  /** What was made, as the message opens: "the CRM wrote deal 12". */
  made: string
  /** What the owner does instead of repeating the write. */
  next?: string | undefined
  /** What finds the record at the service, such as its `external_id`. */
  details?: Record<string, unknown>
}

const SYNC = "sync to store it — do not write it again"

/** Marks an error of a write that was made: whatever failed, a repeat could make the write twice. */
export const madeDetails = (error: unknown, operationId: string): Record<string, unknown> => ({
  ...(isCliError(error) ? error.details : {}),
  operation_id: operationId,
  sent: true,
  retryable: false,
})

/**
 * Everything a writer does once the service has made the write: the save, a lookup, the read of the answer. A failure
 * here must not read as a failed write, whatever its own code or `retryable` says, or the owner or an agent repeats it.
 */
export const afterWrite = async <T>(write: MadeWrite, step: () => Promise<T>): Promise<T> => {
  try {
    return await step()
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error)
    throw new CliError(
      "invalid_response",
      `${write.made}, but the local store did not keep it (${why}); ${write.next ?? SYNC}`,
      { ...madeDetails(error, write.operationId), ...write.details },
    )
  }
}
