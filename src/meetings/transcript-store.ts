import type { MeetingDetails, MeetingDocumentRole, TranscriptInput, TranscriptRowInput } from "./store.js"

export type UnlinkedTranscriptInput = Omit<TranscriptInput, "rows" | "contentHash"> & {
  contentHash: string
  rows: Omit<TranscriptRowInput, "speakerParticipantPosition">[]
}
export interface TranscriptAppend {
  accountId: number
  externalId: string
  /** Used only when the occurrence does not exist; never replaces existing meeting fields. */
  create?: { title: string | null; startedAt: number; timezone: string | null }
  transcripts: UnlinkedTranscriptInput[]
  now: number
  /**
   * Set by a caller whose fresh result must win, such as a local re-transcription: only the live version counts as a
   * replay, so a result equal to a superseded version becomes live again. A provider's resend leaves it unset.
   */
  latest?: boolean
}

/** Optional adapter capability; the existing MeetingStore contract does not require it. */
export interface MeetingTranscriptStore {
  /**
   * Atomic source/hash append preserving meeting fields and unrelated parts. Historical replays
   * never reactivate superseded versions, unless the append is `latest`. Missing or deleted targets
   * reject with not_found unless create supplies a new occurrence; deleted occurrences are never recreated.
   */
  appendTranscripts(input: TranscriptAppend): Promise<MeetingDetails>
}

export interface TranscriptAppendReceipt {
  meeting: MeetingDetails
  created: boolean
  insertedTranscripts: number
  replayedTranscripts: number
  supersededTranscripts: number
}

/** Counts and writes share one transaction; preflight reads cannot establish these outcomes. */
export interface MeetingTranscriptReceiptStore {
  appendTranscriptsWithReceipt(input: TranscriptAppend): Promise<TranscriptAppendReceipt>
}

/** The meeting a Drive document belongs to, and as what. */
export interface DocumentMeeting {
  meetingId: number
  accountId: number
  role: MeetingDocumentRole
}

/** The meeting whose transcript a Drive document is, by the `driveFileId` the meeting's transcript named. */
export interface MeetingTranscriptDocumentStore {
  /** The meeting each document is a transcript, recording or notes of; a document of two meetings names the first. */
  documentMeetings(documentIds: readonly number[]): Promise<Map<number, DocumentMeeting>>
}
