import type { Command } from "commander"
import { honoursDryRun } from "../dry-run-guard.js"
import { sharedCommand } from "../shared-contracts.js"
import { addDocumentCatalogCommands, type DocumentCatalogCommands } from "./catalog.js"
import { addLocalDocumentCommands, type LocalDocumentCommands } from "./documents.js"
import { fileMirrorsCommand as fileMirrorsCommandDefinition } from "./file-mirrors.js"
import { addDocumentFolderCommands, type DocumentFolderCommands } from "./folders.js"
import { addDocumentHistoryCommands, type DocumentHistoryCommands } from "./history.js"
import { addDocumentKnowledgeCommands, type DocumentKnowledgeCommands } from "./knowledge.js"
import { addDocumentMirrorCommands, type DocumentMirrorCommands } from "./mirrors.js"
import { addDocumentSearchCommand, type DocumentSearchCommands } from "./search.js"
import { addDocumentSyncCommands, type DocumentSyncCommands } from "./sync.js"
import type { DocumentWords } from "./words.js"

export {
  API_UNTRUSTED,
  DOCUMENT_CONTEXT_UNTRUSTED,
  DOCUMENT_UNTRUSTED,
  IDENTITY_UNTRUSTED,
  KNOWLEDGE_UNTRUSTED,
  marksUntrusted,
} from "../untrusted-marks.js"
export {
  addDocumentCatalogCommands,
  CATALOG_FIELDS,
  type CatalogTree,
  type CatalogTreeSource,
  catalogId,
  catalogOutput,
  catalogSource,
  catalogTree,
  type DocumentCatalog,
  type DocumentCatalogCommands,
  type DocumentCatalogStores,
} from "./catalog.js"
export { addLocalDocumentCommands, type ImportedDocument, type LocalDocumentCommands } from "./documents.js"
export { type FileConflictCommands, type FileConflictConnection, fileConflictsCommand } from "./file-conflicts.js"
export { addFileEditCommands, type FileEditCommands } from "./file-edit.js"
export type { FileMirrorCommands, FileMirrorRemote, FileMirrorWrite } from "./file-mirrors.js"
export { addFileUpdateCommand, type FileUpdateCommands, type FileUpdatePort } from "./file-update.js"
export { addDocumentFolderCommands, type DocumentFolderCommands } from "./folders.js"
export {
  addDocumentHistoryCommands,
  DOCUMENT_HISTORY_SETTINGS,
  type DocumentHistoryCommands,
  type DocumentHistoryPort,
  keepVersionsForDays,
} from "./history.js"
export {
  addDocumentKnowledgeCommands,
  type DocumentKnowledgeCommands,
  type DocumentKnowledgePort,
} from "./knowledge.js"
export { addDocumentMirrorCommands, type DocumentMirrorCommands, type DocumentMirrorConnection } from "./mirrors.js"
export {
  documentQueries,
  FACT_QUERY,
  factItem,
  folderRow,
  IDENTITY_ROLES,
  identityRow,
  linkRow,
  MEMORY_QUERY,
  MEMORY_SEARCH_QUERY,
  memoryItem,
  memorySearch,
  mirrorRow,
  tagRow,
} from "./queries.js"
export { rekeySyncedDocument, type SyncedDocumentRekey } from "./rekey.js"
export { addDocumentSearchCommand, type DocumentSearchCommands, type DocumentSearchOptions } from "./search.js"
export {
  addDocumentSyncCommands,
  type DocumentSyncArgs,
  type DocumentSyncCommands,
  embedSyncedDocuments,
} from "./sync.js"
export { ageOf, type CopyAge, type DocumentTexts, type DocumentWords, staleCopy } from "./words.js"

type Group<T> = Omit<T, "words" | "output">

/** Every shared group at once, for a CLI with nothing of its own between them. */
export interface DocumentCommands<S> {
  words: DocumentWords
  output: DocumentKnowledgeCommands["output"]
  folders: Group<DocumentFolderCommands>
  sync: Group<DocumentSyncCommands>
  documents: Group<LocalDocumentCommands>
  search: Group<DocumentSearchCommands>
  catalog: Group<DocumentCatalogCommands>
  knowledge: Group<DocumentKnowledgeCommands>
  mirrors?: Group<DocumentMirrorCommands<S>>
  /** `documents history` and `changes`, over the local history; left out, a CLI has neither. */
  history?: Group<DocumentHistoryCommands>
}

/**
 * `folders`, `sync`, `status`, `documents list|show|export|context`, when given `documents history` and `changes`,
 * `search`, `catalog`, the knowledge groups and, when given, `mirrors`, in that order. Answers the `documents` group, for the CLI's live subcommands.
 */
export const addDocumentCommands = <S>(program: Command, options: DocumentCommands<S>): Command => {
  const shared = { words: options.words, output: options.output }
  addDocumentFolderCommands(program, { ...shared, ...options.folders })
  addDocumentSyncCommands(program, { ...shared, ...options.sync })
  const documents = addLocalDocumentCommands(program, { ...shared, ...options.documents })
  if (options.history) addDocumentHistoryCommands(program, { ...shared, ...options.history })
  addDocumentSearchCommand(program, { ...shared, ...options.search })
  addDocumentCatalogCommands(program, { ...shared, ...options.catalog })
  addDocumentKnowledgeCommands(program, { ...shared, ...options.knowledge })
  if (options.mirrors) addDocumentMirrorCommands(program, { ...shared, ...options.mirrors })
  return documents
}
export {
  claimDocumentAccount,
  DOCUMENT_SCAN_SETTINGS,
  type DocumentLibraryOptions,
  type DocumentLibraryTools,
  type DocumentSourceRun,
  type DocumentSyncOutcome,
  type DocumentSyncStep,
  type DocumentWarning,
  documentLibrary,
  documentLibraryCommands,
  documentProfile,
} from "./library.js"
export {
  type DocumentCall,
  type DocumentFileMap,
  type DocumentManifest,
  parseDocumentManifest,
} from "./manifest/manifest.js"
export {
  type DocumentManifestSourceOptions,
  type DocumentManifestTools,
  type DocumentSlots,
  documentSourceFromManifest,
  type ManifestDocumentSource,
} from "./manifest/source.js"

export const fileMirrorsCommand = honoursDryRun(sharedCommand(fileMirrorsCommandDefinition))
