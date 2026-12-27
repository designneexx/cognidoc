import type { CoreSettings } from '@cognidoc/contracts';
import type { RunControl } from '../chat/control';
import type { ChatEvent } from '../chat/events';
import type { RagConfig } from '../config';
import type { CorpusSource, RawDocumentation } from '../corpus/types';
import type { ResearchRun, ResearchStore } from '../index-store/research-store';
import type { Llm } from '../llm';
import type { ResearchFile } from './cache';
import type { SourceCheck } from './freshness';
import type { QuestionGuidance } from './questions';

export type Edge = { from: string; to: string; reason: string };
export type ExploreOptions = {
  rootDir: string;
  store: ResearchStore;
  settings: CoreSettings;
  initial?: RawDocumentation;
  /** Поиск по каталогу чат-моделью, когда индекс работает без эмбеддингов. */
  assistedSearch?: boolean;
  search?: (query: string, signal?: AbortSignal) => Promise<string[]>;
};
export type ExploreRequest = {
  question: string;
  llm: Llm;
  config: RagConfig;
  control: RunControl;
  emit: (event: ChatEvent) => void;
  parent?: ResearchRun;
  approved?: ResearchRun[];
  guidance?: QuestionGuidance;
};
export type Explored = {
  source: CorpusSource;
  paths: string[];
  rounds: number;
  calls: number;
  chars: number;
  limitation?: string;
  sourceChecks?: SourceCheck[];
  recheck?: () => Promise<boolean>;
  refresh?: () => Promise<Explored>;
};
export type Exploration = {
  files: Map<string, ResearchFile>;
  unavailable?: Set<string>;
  changedDuring?: Set<string>;
  known: Set<string>;
  directories: Map<string, string[]>;
  edges: Edge[];
  errors: string[];
  rounds: number;
  calls: number;
  chars: number;
  analysisEvidence: Map<string, Record<string, string>>;
  /** Только в режиме узловой публикации. Маршруты относятся к этому вопросу. */
  nodeAnalyses?: Map<string, string>;
  attempts: Set<string>;
  queries: Set<string>;
  findings: { text: string; sources: string[] }[];
  /** Заметки текущего вопроса; не заменяют универсальную документацию файла. */
  fileDescriptions?: Map<string, string>;
  excerpts: Map<
    string,
    { path: string; fromLine: number; toLine: number; text: string; fullyShown?: boolean }
  >;
  enough: boolean;
  discoveries: string[];
  newFiles: number;
};
