/**
 * События одного диалога.
 *
 * Прежде режимов было два, и у каждого свой транспорт: быстрый отдавал готовый
 * JSON, углублённый — потоком с планом и разделами. Читатель не мог видеть,
 * что происходит: пока не пришёл ответ, экран был пуст, а причина пустоты —
 * ищет ли система, думает или уже пишет — оставалась неизвестной.
 *
 * Здесь один поток на всё: и на «быстрый» вопрос, и на разбор, который
 * подключается сам. События делятся на три вида по назначению — что делает
 * система, что она нашла и что пишет. Первые два нужны панели процесса,
 * третий — самому ответу.
 */

import type { SourceStatus } from '../corpus/types';

export type ChatStage = 'understand' | 'plan' | 'search' | 'gate' | 'shape' | 'write' | 'sections';

export type Hit = { path: string; score: number; kind: 'overview' | 'category' | 'page' };

export type MissingItem = {
  /** Что именно не нашлось: «команда запуска», «где хранится ключ». */
  what: string;
  /** Единицы, откуда это можно взять. Уже проверены по корпусу. */
  candidates: string[];
  /** Дополнительные слова для поиска, если путь не помог. */
  queries: string[];
};

export type ChatUsage = {
  elapsedMs?: number;
  /** Оценка с запасом на вход и со всем разрешённым выводом всех вызовов. */
  tokenCeiling?: number;
  estimated?: boolean;
  sourceChecks?: import('../research/freshness').SourceCheck[];
  unstable?: boolean;
  /** Сколько обращений к модели стоило: главная статья цены разговора. */
  calls: number;
  chars: number;
  pages: number;
  rounds: number;
};

/**
 * Узел графа пайплайна.
 *
 * Только то, что действительно исполняется: функции и методы. Типы, константы
 * и интерфейсы на такой граф не попадают — они описывают форму данных, а не
 * порядок работы, и в «что происходит, когда я нажимаю кнопку» им места нет.
 */
export type PipelineNode = {
  id: string;
  /**
   * Имя в коде: `runChat`, `buildPipeline`.
   *
   * Именно имя, а не смысловое описание. На графе пайплайна читатель ищет
   * шаг в файле и по нему строит порядок работы; «сообщает, что сервис
   * временно недоступен» — подпись, по которой ничего не найти.
   */
  label: string;
  /** Смысловое имя одной фразой — подпись под именем, а не вместо него. */
  title: string;
  kind: string;
  relPath: string;
  fromLine: number;
  toLine: number;
  description: string;
  /** Слой: 0 — самые самодостаточные, дальше по возрастанию зависимости. */
  layer: number;
};

export type PipelineEdge = { id: string; source: string; target: string };

/**
 * Узел дерева вызовов.
 *
 * Это шаг по связям документации: `AskWiki` зависит от `runChat`, тот — от
 * `drain`. В отличие от графа пайплайна, здесь есть подпись из документации:
 * читателю нужен смысл шага, а имя в коде он найдёт по строке.
 *
 * Локальные функции, которые есть в коде, но не описаны в документации
 * (`onSubmit`, `send`), сюда не попадают: подпись для них взять негде.
 */
export type CallFlowNode = {
  id: string;
  /** Имя в коде: `AskWiki`, `runChat`. */
  name: string;
  /** Смысловая подпись из документации — то, что показывает карточка. */
  label?: string;
  /** Вид сущности для отрисовки: функция, тип, константа, прочее. */
  kind: 'function' | 'type' | 'constant' | 'other';
  /** Вид в терминах документации: «функция», «компонент», «константа». */
  rawKind: string;
  relPath: string;
  fromLine: number;
  toLine: number;
  /** Строка объявления: сигнатуру видно, не открывая файл. */
  declaration?: string;
  /** Описание сущности из документации для объяснения трассы. */
  description?: string;
  /** Это точка входа, с которой начали обход. */
  root: boolean;
};

export type CallFlowEdge = {
  id: string;
  source: string;
  target: string;
  /** Строка, где связь подтверждена: по ней открывается использование. */
  line: number;
  /** Использование или переход через границу. */
  kind: 'call' | 'boundary';
  /** Для перехода: основание, статус и уверенность из генерации. */
  boundary?: { basis: string; detail: string; status: string; confidence: number };
};

export type ChatEvent =
  | { type: 'answer-reset' }
  | ({ type: 'world' } & import('../world/search').WorldResult)
  | ({ type: 'research-questions' } & import('../research/questions').QuestionsSnapshot)
  | { type: 'research-focus'; selectedIds: string[]; note: string; revision: number }
  | { type: 'run'; runId: string; controlToken: string }
  | { type: 'run-state'; state: import('./control').RunState }
  /** Материал конкретного ответа: описание получено при чтении или из проверенного кеша. */
  | {
      type: 'research-file';
      path: string;
      codeLines?: number;
      round: number;
      stage: 'source' | 'documentation' | 'cache';
      description: string;
      descriptionKind?: 'pending' | 'metadata' | 'analysis' | 'research';
      edges: { from: string; to: string; reason: string }[];
    }
  | {
      type: 'research';
      kind?: 'source' | 'finding';
      round: number;
      note: string;
      paths: string[];
      edges: { from: string; to: string; reason: string }[];
      fingerprints: Record<string, string>;
    }
  /** Что происходит прямо сейчас. Одна строка для индикатора. */
  | { type: 'stage'; stage: ChatStage; note: string }
  /** По каким словам ищем: видно, что система вообще поняла вопрос. */
  | { type: 'queries'; queries: string[] }
  /** Что нашлось по одному запросу, с числом просмотренных единиц. */
  | { type: 'hits'; query: string; scanned: number; hits: Hit[] }
  /**
   * Что попало в контекст: читатель видит, какие файлы модель читает.
   *
   * `source` отделён от `chars`: `chars` — сколько знаков материала ушло,
   * `source` — прочитан ли сам исходник. Без второго «прочитано» означало
   * и файл целиком, и пустоту вместо удалённого файла.
   */
  | {
      type: 'reading';
      path: string;
      chars: number;
      truncated: boolean;
      source: { state: SourceStatus; chars: number; codeLines?: number };
    }
  /** Чего не хватило и откуда это взять. Повод для добирающего круга. */
  | { type: 'missing'; round: number; items: MissingItem[] }
  /** Выбранная форма ответа и её причина — решение, а не догадка. */
  | {
      type: 'shape';
      kind: 'single' | 'sections';
      why: string;
      thesis?: string;
      sections?: { title: string; question: string }[];
    }
  /** Начало и конец раздела. Текст раздела идёт обычными delta. */
  | { type: 'section'; index: number; title: string; phase: 'start' | 'end' }
  /**
   * Суть раздела, готовая раньше тела.
   *
   * Модель пишет раздел начиная с одного предложения-выжимки, затем пустая
   * строка, затем подробности. Как только первый абзац закрыт, сервер отдаёт
   * его отдельным событием: карточка раздела показывает суть сразу, а тело
   * остаётся свёрнутым, пока читатель не раскроет.
   */
  | { type: 'section-summary'; index: number; summary: string }
  /**
   * Готовый раздел целиком: суть и тело отдельно.
   *
   * Нужен, потому что поток отдаёт сырой текст, а карточке нужны две части.
   * Разделение делает сервер — по тому же правилу, что и при потоке, — чтобы
   * фронт не разбирал markdown и не расходился с сервером в трактовке.
   */
  | { type: 'section-done'; index: number; title: string; summary: string; body: string }
  /**
   * Сводка всего разбора.
   *
   * Приходит последней — по всем готовым разделам, — а показывается первой:
   * читатель сначала получает ответ на свой вопрос, потом подробности.
   * Отдельное событие, потому что сводка не раздел: у неё нет ни номера,
   * ни вопроса, и в списке разделов ей места нет.
   */
  | { type: 'answer-summary'; summary: string; truncated: string[] }
  /**
   * Граф пайплайна: части системы в порядке работы.
   *
   * Строится кодом по связям из документации, а не моделью: порядок вызовов —
   * факт, и спрашивать о нём модель значит получать правдоподобный, но
   * произвольный список.
   */
  | { type: 'pipeline'; nodes: PipelineNode[]; edges: PipelineEdge[] }
  /**
   * Дерево вызовов: как исполнение идёт от точки входа до сервера.
   *
   * В отличие от `pipeline` это не «из чего состоит система», а «что
   * выполняется по порядку»: подтверждённые вызовы, подписки на события и
   * переход через HTTP. Строится разбором исходников, а не моделью.
   */
  | {
      type: 'call-flow';
      nodes: CallFlowNode[];
      edges: CallFlowEdge[];
      /** С чего начали: идентификаторы точек входа. */
      roots: string[];
      /** Сколько связей не показано: обрыв по лимиту или неописанные сущности. */
      truncated: number;
      /** Связное объяснение порядка работы, составленное по описаниям узлов. */
      explanation: string;
    }
  /** Текст ответа. Один растущий поток, как в чате с моделью. */
  | { type: 'delta'; text: string; section?: number }
  /** Окончательный одиночный ответ после дочитывания: заменяет накопленные delta. */
  | { type: 'answer-done'; text: string }
  | {
      type: 'done';
      sources: string[];
      truncated: string[];
      usage: ChatUsage;
      partial?: boolean;
      failures?: import('../world/search').WorldFailure[];
    }
  | { type: 'error'; message: string };

export type Emit = (event: ChatEvent) => void;
