import { linkEvent } from "./events.js"
import { transcriptInput } from "./ingest.js"
import { indexSaved, type RunReport } from "./pull.js"
import type { MeetingInput, MeetingStore, ParticipantInput } from "./store.js"
import { parseTranscriptText } from "./transcript-text.js"
import { parseVtt } from "./vtt.js"

export interface ImportFile {
  meeting: MeetingInput
  content: string
  participants?: ParticipantInput[]
  source?: string
  /** `vtt` (the default) or `text`, the form `parseTranscriptText` reads. */
  format?: "vtt" | "text"
}
/** The caller reads files and supplies provider-neutral occurrence metadata. */
export const importFiles = async (files: ImportFile[], store: MeetingStore, now = Date.now()): Promise<RunReport> => {
  const report: RunReport = { meetings: 0, participants: 0, transcriptRows: 0, summaries: 0, warnings: [] }
  for (const file of files) {
    try {
      const format = file.format ?? "vtt"
      const lines = format === "text" ? parseTranscriptText(file.content).lines : parseVtt(file.content)
      const participants = file.participants ?? []
      const details = await store.saveMeeting({
        meeting: file.meeting,
        participants: file.participants,
        transcripts: [await transcriptInput(lines, participants, file.source ?? "file", file.content, format)],
        now,
        fromFile: true,
      })
      await linkEvent(store, details, now)
      report.meetings++
      report.participants += participants.length
      report.transcriptRows += lines.length
    } catch (error) {
      report.failed = (report.failed ?? 0) + 1
      report.warnings.push({
        externalId: file.meeting.externalId,
        message: error instanceof Error ? error.message : "Meeting import failed",
      })
    }
  }
  await indexSaved(
    store,
    files.map((file) => file.meeting.accountId),
    report,
  )
  const zones = new Set(
    files.map((file) => file.meeting.timezone).filter((zone) => zone !== null && zone !== undefined),
  )
  const [zone] = zones
  if (zones.size === 1 && zone) report.timezone = zone
  return report
}
