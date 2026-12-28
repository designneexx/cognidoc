/** Координаты в конкретном снимке. Цитата может быть сокращена для карточки. */
export type AnomalyEvidence = {
  id: string;
  projectId: string;
  nodeId: string;
  relPath: string;
  fromLine: number;
  toLine: number;
  excerpt: string;
  role: 'observation' | 'expectation' | 'counterexample' | 'context';
  fingerprint: string;
};

/** Статическое наблюдение не является ни диагнозом, ни результатом прогона. */
export type AnomalySignal = {
  id: string;
  kind: 'arithmetic' | 'http-method' | 'manual';
  limited?: boolean;
  title: string;
  observation: string;
  expectation: string;
  basis: 'naming' | 'contract' | 'usage';
  alternatives: string[];
  missing: string[];
  evidence: AnomalyEvidence[];
};

export type AnomalyFinding = {
  statement: string;
  status: 'supported' | 'refuted' | 'insufficient_evidence' | 'unverified';
  evidence: string[];
  reason: string;
};

export type AnomalyReport = {
  id: string;
  generatedAt: string;
  checkedAt: string;
  question?: string;
  requirement?: string;
  status: 'inconclusive' | 'refuted' | 'intentional' | 'confirmed';
  behavior: AnomalyFinding;
  expectation: AnomalyFinding;
  defect: AnomalyFinding;
  cause: AnomalyFinding;
  evidence: (AnomalyEvidence & {
    freshness: 'current' | 'stale' | 'unavailable' | 'unknown';
  })[];
  missing: string[];
  alternatives: string[];
  calls: number;
  elapsedMs: number;
  tokenCeiling: number;
};

/** Один этап поиска. Метки S действуют только внутри этого этапа и галактики. */
export type AnomalySearchStep = {
  stage: 'route' | 'inspect' | 'reread' | 'retry';
  outcome: 'ok' | 'budget' | 'unavailable' | 'truncated' | 'invalid';
  calls: number;
  elapsedMs: number;
  fragments: {
    id: string;
    path: string;
    node: string;
    fromLine: number;
    toLine: number;
    chars: number;
    partial: boolean;
  }[];
  reads: {
    path: string;
    status: 'read' | 'unavailable' | 'stale' | 'empty' | 'outside' | 'repeat' | 'limit' | 'rounds';
    via: 'selection' | 'request' | 'graph';
  }[];
  /** supported/refuted оценивают отдельное наблюдение по коду, а не наличие дефекта. */
  checks: {
    status: 'supported' | 'refuted' | 'unknown' | 'hypothesis' | 'rejected';
    statement: string;
    reason: string;
    evidence?: { source: string; quote: string; fromLine: number; toLine: number };
  }[];
};

/** Поиск предлагает проверяемые гипотезы. Отдельное расследование даёт AnomalyReport. */
export type AnomalySearchResult = {
  galaxyName?: string;
  projectId: string;
  generatedAt: string;
  summary: string;
  paths: string[];
  signals: AnomalySignal[];
  partial: boolean;
  /** Отсутствует в старой истории и при невозможности начать поиск. */
  audit?: {
    maxFiles: number;
    maxRounds: number;
    steps: AnomalySearchStep[];
  };
};

export type AnomalyTurn = {
  question: string;
  createdAt: string;
  results: AnomalySearchResult[];
  elapsedMs: number;
  tokenCeiling: number;
  calls: number;
};
