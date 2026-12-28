import type { FileContent, FileReport, FileStatus, PlanResult, PlanStep } from './api';
import type {
  ChatUsage,
  ResearchFinding,
  ResearchQuestions,
  RunCredentials,
  RunState,
} from './chat';
import type { AnswerVerification } from './verification';

/**
 * Типы того, что видит читатель в диалоге.
 *
 * Отдельный модуль, потому что эти типы нужны и ленте (AskWiki), и реплике
 * (AskParts), и панели процесса (ProcessPanel). Пока они жили в AskWiki,
 * AskParts импортировал их оттуда — и получался цикл: AskWiki тянет AskParts,
 * AskParts тянет AskWiki. TypeScript цикл типов переживает, но порядок
 * инициализации модулей от такого соседства зависит молча.
 */

export type ReadMark = {
  path: string;
  status: FileStatus;
  content: FileContent;
  editable: boolean;
};

export type ProcLine =
  | { kind: 'stage'; note: string; done: boolean; verification?: boolean }
  | { kind: 'search'; query: string; scanned: number; hits: import('./chat').Hit[] }
  | { kind: 'missing'; round: number; items: import('./chat').MissingItem[] }
  | {
      kind: 'reading';
      paths: string[];
      chars: number;
      unavailable: string[];
      /**
       * Состояние по каждому файлу: прочитан, частями, недоступен, новый.
       * Необязательно: старые события разговора приходят без него, и строка
       * всё равно должна отрисоваться.
       */
      files?: ReadMark[];
    }
  | { kind: 'shape'; note: string };

export type Process = {
  lines: ProcLine[];
  working: boolean;
  error: boolean;
  usage?: ChatUsage;
};

/**
 * Раздел ответа: суть и подробное тело.
 *
 * Интерфейс сразу показывает тело раздела; краткое содержание остаётся
 * частью данных ответа, но не заменяет подробное описание.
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

/**
 * Дерево вызовов в ответе: порядок исполнения от точки входа.
 *
 * Отдельно от `AnswerPipeline`, а не вместо него: граф отвечает «из чего
 * состоит система», дерево — «что выполняется по порядку». Второй вопрос
 * из первого не выводится: в документации связи построены по упоминаниям
 * имён, а не по вызовам.
 */
export type AnswerCallFlow = {
  nodes: import('./chat').CallFlowNode[];
  edges: import('./chat').CallFlowEdge[];
  roots: string[];
  /** Сколько связей не показано: обрыв по лимиту или неописанные сущности. */
  truncated: number;
  explanation: string;
};

/**
 * План, который ещё пишется.
 *
 * Отдельно от готового `PlanResult`: у него нет ни ссылки, ни операций, ни
 * diff — только то, что сервис успел прислать. Разрезать эти два состояния
 * по одному типу значило бы держать в готовом плане десяток необязательных
 * полей и в каждом месте проверять, заполнены ли они.
 *
 * Diff здесь не появляется по частям: он считается по всему файлу целиком,
 * когда ответ модели уже получен. До этого показывать нечего.
 */
export type PlanDraft = {
  summary: string;
  steps: PlanStep[];
  /** Какие файлы отобраны: по ним видно, что план не наугад. */
  edit: string[];
  read: string[];
  missing: string[];
  /** Состояние файлов по мере чтения: прочитан, частями, недоступен. */
  files: FileReport[];
  writing: boolean;
};

export type ChatTurn = {
  /** Отчёт отделён от текста. Адреса дочитывания передаём только при продолжении. */
  verification?: AnswerVerification;
  worldResult?: import('../world/api').WorldResult;
  truncatedSources?: string[];
  role: 'user' | 'assistant';
  content: string;
  run?: RunCredentials & { state: RunState };
  research?: ResearchFinding[];
  /** Только прочитанные материалы этого ответа, в порядке первого чтения. */
  answerGraph?: import('./researchGraph').AnswerResearchGraph;
  questions?: ResearchQuestions;
  error?: string;
  sources?: readonly string[];
  /** Процесс: что искали, что читали, чего не хватило. Остаётся после ответа. */
  process?: Process;
  plan?: PlanResult;
  plans?: PlanResult[];
  galaxies?: string[];
  planCoverage?: import('../world/api').Coverage;
  planDrafts?: (PlanDraft & { galaxyName: string })[];
  /** План, который ещё составляется: шаги дописываются по мере готовности. */
  planDraft?: PlanDraft;
  streaming?: boolean;
  /**
   * Разделы ответа, когда их больше одного.
   *
   * Отдельно от `content`: разделы приходят событиями с сутью и телом,
   * и склеивать их в один markdown значит потерять границу между тем,
   * что видно сразу, и тем, что раскрывается.
   */
  sections?: AnswerSection[];
  /**
   * Краткая сводка всего разбора.
   *
   * Собирается по всем разделам и стоит над ними: сначала ответ на вопрос,
   * потом подробности. Отдельно от `content`, потому что при разделах
   * `content` — это поток первого раздела, а не ответ целиком.
   */
  summary?: string;
  /** Граф пайплайна, если вопрос был про порядок работы. */
  pipeline?: AnswerPipeline;
  /** Дерево вызовов: что исполняется по порядку, от обработчика до сервера. */
  callFlow?: AnswerCallFlow;
};
