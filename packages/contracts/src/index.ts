// Расширения обязательны: в опубликованных декларациях путь без `.js`
// не разрешится у потребителя с `moduleResolution: NodeNext`.
export type { CachedResponse, ResponseCache } from './cache.js';
export type {
  FileCategory,
  FileClassification,
  FileSource,
  LoadedSource,
  ScanOptions,
  ScannedProject,
  SourceChunk,
  SourceFile,
} from './file-source.js';
export type { LlmProvider, LlmRequest, LlmResponse, LlmUsage } from './llm.js';
export type {
  DocumentationReceipt,
  FailureDump,
  OutputSink,
  PublishedDocumentation,
  TraceEntry,
} from './output.js';
export type { CorePorts } from './ports.js';
export type {
  CodeExcerpt,
  CodeReference,
  QuestionAnswer,
  QuestionMaterial,
  QuestionResolver,
} from './questions.js';
export type { SearchHit, SearchProvider, SearchRequest } from './search.js';
export type {
  Fingerprint,
  Provenance,
  SaveResult,
  Snapshot,
  SnapshotKind,
  SnapshotQuery,
  SnapshotStatus,
  StorageProvider,
} from './storage.js';
