/** Параметры режима --node-graph или enabled: true в конфигурации. */
export type NodeGraphSettings = {
  /** Включить узловую генерацию и без флага --node-graph. */
  enabled?: boolean;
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
  /** Собственный объём кода для визуализации. У старых снимков отсутствует. */
  codeLines?: number;
  declaration: string;
  hash: string;
  incomplete: boolean;
  parentId?: string;
  external?: boolean;
  /** Роль при отборе до обращения к модели. У старых снимков её нет. */
  role?: 'primary' | 'context' | 'aggregate' | 'excluded';
  aggregateOf?: string;
  test?: boolean;
};

export type ExplicitRelation = {
  from: string;
  to?: string;
  kind: 'contains' | 'imports' | 'exports' | 'calls' | 'uses' | 'extends' | 'implements';
  status: 'resolved' | 'unresolved' | 'ambiguous' | 'external';
  reference: string;
  form?: string;
  /** У импорта `to` самого ребра указывает на модуль, а у имени — на объявление.
   * Для импорта пространства имён (*) целью остаётся сам модуль. */
  bindings?: {
    imported: string;
    local: string;
    typeOnly?: boolean;
    status: ExplicitRelation['status'];
    to?: string;
  }[];
  /** Исходное имя экспорта и путь реэкспорта. Публичное имя хранится в reference. */
  local?: string;
  specifier?: string;
  typeOnly?: boolean;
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
  /** Релевантные связи или фрагменты были показаны выборочно. */
  contextLimited?: boolean;
  /** Дополнения, проверенные на соответствие исходным строкам. */
  answers?: {
    question: string;
    answer: string;
    sources: string[];
    evidence?: { relPath: string; fromLine: number; toLine: number }[];
  }[];
};

/** Наблюдение в тесте. Даже прямой вызов не доказывает поведение в рабочей среде. */
export type NodeTestLink = {
  productionId: string;
  testId: string;
  relPath: string;
  fromLine: number;
  toLine: number;
  title: string;
  method: string;
  reliability: NodeEvidence['reliability'];
  confidence: number;
};

export type NodeGraph = {
  anomalies?: import('./anomalies.js').AnomalySignal[];
  version: 1;
  projectId: string;
  nodes: AtomicNode[];
  explicit: ExplicitRelation[];
  hypotheses: NodeHypothesis[];
  interfaces?: NodeEvidence[];
  testLinks?: NodeTestLink[];
  documentation: NodeDocument[];
  limitations: string[];
};
