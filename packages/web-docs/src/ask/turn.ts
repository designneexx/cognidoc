import type { PlanResult } from './api';

/**
 * Типы того, что видит читатель в диалоге.
 *
 * Отдельный модуль, потому что эти типы нужны и ленте (AskWiki), и реплике
 * (AskParts), и панели процесса (ProcessPanel). Пока они жили в AskWiki,
 * AskParts импортировал их оттуда — и получался цикл: AskWiki тянет AskParts,
 * AskParts тянет AskWiki. TypeScript цикл типов переживает, но порядок
 * инициализации модулей от такого соседства зависит молча.
 */

export type ProcLine =
  | { kind: 'stage'; note: string; done: boolean }
  | { kind: 'search'; query: string; scanned: number; hits: import('./chat').Hit[] }
  | { kind: 'missing'; round: number; items: import('./chat').MissingItem[] }
  | { kind: 'reading'; paths: string[]; chars: number }
  | { kind: 'shape'; note: string };

export type Process = {
  lines: ProcLine[];
  working: boolean;
  error: boolean;
  usage?: { calls: number; chars: number; pages: number; rounds: number } | undefined;
};

/**
 * Раздел ответа: суть и тело отдельно.
 *
 * Читатель уже знает часть системы, и пересказ ему не нужен — нужен ответ.
 * Поэтому по умолчанию видна только суть: одно-два предложения, ближайшие
 * к вопросу. Тело раскрывается по клику, когда подробности действительно
 * требуются. Так длинный разбор перестаёт быть стеной текста, в которой
 * нужное лежит в конце.
 */
export type AnswerSection = {
  index: number;
  title: string;
  summary: string;
  body: string;
  /** Пишется ли раздел прямо сейчас: до первого абзаца показывать нечего. */
  writing: boolean;
};

/** Граф пайплайна в ответе: части системы в порядке работы. */
export type AnswerPipeline = {
  nodes: import('./chat').PipelineNode[];
  edges: import('./chat').PipelineEdge[];
};

export type ChatTurn = {
  role: 'user' | 'assistant';
  content: string;
  sources?: readonly string[];
  /** Процесс: что искали, что читали, чего не хватило. Остаётся после ответа. */
  process?: Process;
  plan?: PlanResult;
  streaming?: boolean;
  /**
   * Разделы ответа, когда их больше одного.
   *
   * Отдельно от `content`: разделы приходят событиями с сутью и телом,
   * и склеивать их в один markdown значит потерять границу между тем,
   * что видно сразу, и тем, что раскрывается.
   */
  sections?: AnswerSection[];
  /** Граф пайплайна, если вопрос был про порядок работы. */
  pipeline?: AnswerPipeline;
};
