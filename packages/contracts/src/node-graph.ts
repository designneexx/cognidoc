/** Настройки применяются лишь к явному запуску --node-graph. */
export type NodeGraphSettings = {
  projectId?: string;
  documentAll?: boolean;
  retainStructure?: boolean;
  maxDepth?: number;
  maxIterations?: number;
  /** Доступные снимки других проектов или явно указанные файлы контрактов. */
  projects?: { projectId: string; graph?: string; contracts?: string[] }[];
};

export type AtomicNode = {
  id: string;
  projectId: string;
  relPath: string;
  name: string;
  kind: string;
  owner?: string;
  language?: string;
  fromLine: number;
  toLine: number;
  declaration: string;
  hash: string;
  incomplete: boolean;
  parentId?: string;
  external?: boolean;
};

export type ExplicitRelation = {
  from: string;
  to?: string;
  kind: 'contains' | 'imports' | 'exports' | 'calls' | 'uses' | 'extends' | 'implements';
  status: 'resolved' | 'unresolved' | 'ambiguous' | 'external';
  reference: string;
  form?: string;
  line: number;
  candidates?: string[];
};

export type NodeEvidence = {
  projectId: string;
  nodeId: string;
  relPath: string;
  fromLine: number;
  toLine: number;
  excerpt: string;
  method: string;
  direction: 'support' | 'contradict';
  reliability: 'strong' | 'weak';
  /** Сигналы одного происхождения учитываются как одно свидетельство. */
  origin: string;
  detail: string;
};

type Review = {
  status: 'supported' | 'refuted' | 'unverified' | 'insufficient_evidence';
  reason: string;
  checkedBy: 'machine' | 'critic' | 'none';
};

export type NodeHypothesis = {
  id: string;
  from: string;
  to?: string;
  type:
    | 'http'
    | 'websocket'
    | 'event'
    | 'queue'
    | 'rpc'
    | 'registration'
    | 'di'
    | 'config'
    | 'dynamic-import'
    | 'federation'
    | 'contract'
    | 'unknown';
  detail: string;
  status: 'unresolved' | 'ambiguous' | Review['status'];
  candidates?: string[];
  evidence: NodeEvidence[];
  confidence: number;
  reasons: string[];
  verdict?: Review;
  basis?: 'route+method' | 'protocol' | 'type-similarity' | 'path-string';
};

/** Источники описания и адреса переходов ссылаются на узлы этого же снимка. */
export type NodeDocument = {
  id: string;
  description: string;
  significance: 'standalone' | 'context';
  /** Для детали указывает на основной узел или на модуль, если он её ближайший владелец. */
  contextOf?: string;
  source: 'model' | 'structure';
  sources: string[];
  questions: string[];
  /** Дополнения, проверенные на соответствие исходным строкам. */
  answers?: {
    question: string;
    answer: string;
    sources: string[];
    evidence?: { relPath: string; fromLine: number; toLine: number }[];
  }[];
};

export type NodeGraph = {
  version: 1;
  projectId: string;
  nodes: AtomicNode[];
  explicit: ExplicitRelation[];
  hypotheses: NodeHypothesis[];
  interfaces?: NodeEvidence[];
  documentation: NodeDocument[];
  limitations: string[];
};
