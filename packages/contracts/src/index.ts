// Расширения обязательны: в опубликованных декларациях путь без `.js`
// не разрешится у потребителя с `moduleResolution: NodeNext`.
export { combineAbortSignals } from './abort.js';
export type { CachedResponse, ResponseCache } from './cache.js';
export { estimateCodeLines } from './code-lines.js';
export type { DeepNodeItem, DeepNodePlan, DeepNodeEvent } from './deep-node.js';
export {
  contextInputTokens,
  contextReserveTokens,
  estimateContextMessagesTokens,
  estimateContextTokens,
  resolveCallBudget,
} from './context-window.js';
export type {
  AnomalySignal,
  AnomalyEvidence,
  AnomalyFinding,
  AnomalyReport,
  AnomalySearchStep,
  AnomalySearchResult,
  AnomalyTurn,
} from './anomalies.js';
export type { CallBudgetDecision, CallBudgetInput, CallBudgetOptions } from './context-window.js';
export type {
  ChatMessage,
  ChatProvider,
  ChatRequest,
  ChatResponse,
  ChatRole,
  ChatStopReason,
} from './chat.js';
export type {
  CustomLlmMessage,
  CustomLlmProvider,
  CustomLlmRequest,
  CustomLlmResponse,
  CustomLlmRole,
} from './custom-llm.js';
export type { EmbeddingProvider } from './embedding.js';
export type {
  CoreSettings,
  LoadedConfig,
  ModelTokenBudget,
  ProjectSettings,
  RagSettings,
  TokenBudget,
  WorldMember,
  WorldSettings,
} from './settings.js';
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
  AtomicNode,
  ExplicitRelation,
  NodeDocument,
  NodeEvidence,
  NodeGraph,
  NodeGraphSettings,
  NodeHypothesis,
  NodeTestLink,
} from './node-graph.js';
export type {
  DocumentationReceipt,
  FailureDump,
  OutputSink,
  PublicationProgress,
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
