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

export type ChatTurn = {
  role: 'user' | 'assistant';
  content: string;
  sources?: readonly string[];
  /** Процесс: что искали, что читали, чего не хватило. Остаётся после ответа. */
  process?: Process;
  plan?: PlanResult;
  streaming?: boolean;
};
