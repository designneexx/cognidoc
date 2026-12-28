import type { NodeGraph } from '@cognidoc/contracts';

/**
 * Форма опубликованной документации и страницы корпуса.
 *
 * Типы повторяют `documentation.json` один в один, но без обязательности:
 * корпус читает файл, который пишет другой пакет, и жёсткая схема здесь
 * означала бы падение на первой же добавленной возможности core. Отсутствие
 * поля — не ошибка чтения, а «этого ещё нет».
 */

export type Usage = { relPath: string; line: number; text: string };
export type HypothesisLink = { from: string; to: string; via: string; confidence: number };

/** Сторона перехода через границу: адрес в коде. */
export type RawBoundarySide = {
  name: string;
  relPath: string;
  fromLine: number;
  toLine: number;
  declaration?: string;
};

/**
 * Переход между пакетами или сервисами, каким его опубликовал core.
 *
 * Поля необязательные у всей цепочки: документация могла быть собрана до того,
 * как core научился их считать, и падать на её отсутствии нельзя. Отсутствие
 * перехода — не ошибка чтения, а «этого в этой сборке нет».
 */
export type RawBoundary = {
  from: RawBoundarySide;
  to: RawBoundarySide;
  match: { basis: string; detail: string };
  callerEvidence: { relPath: string; fromLine: number; toLine: number };
  handlerEvidence?: { relPath: string; fromLine: number; toLine: number };
  /** Статус проверки: supported | insufficient_evidence | unverified | refuted. */
  verdict: { status: string; reason: string; checkedBy: string };
  /** Уверенность посчитана кодом при генерации. RAG её не меняет. */
  confidence: { value: number; because: string[] };
};

/** Направленная связь между сущностями с участком кода, подтверждающим её. */
export type EntityRelation = {
  name: string;
  relPath: string;
  fromLine: number;
  toLine: number;
  usages?: Usage[];
  description?: string;
  declaration?: string;
  selfDescriptveness?: number;
  /** Заполнено, только если связь пересекает границу пакета или сервиса. */
  boundary?: RawBoundary;
};

export type RawNode = {
  /** Постоянный адрес сущности в узловом снимке. */
  id?: string;
  name: string;
  /** Класс метода: `Bench` для `Bench.run`. У прочих сущностей пусто. */
  owner?: string;
  kind: string;
  description: string;
  /**
   * Смысловое имя: что сущность делает, на языке читателя.
   *
   * Проставляется Аналитиком роли и приходит в documentation.json. Поле
   * необязательное: у сущностей, до которых разбор не дошёл, его нет,
   * и подставлять вместо него `name` должен вызывающий, а не схема.
   */
  label?: string;
  relPath: string;
  fromLine: number;
  toLine: number;
  declaration?: string;
  selfDescriptveness?: number;
  dependencies?: EntityRelation[];
  dependents?: EntityRelation[];
  usages?: Usage[];
  detail?: string;
  tags?: string[];
  /** Возможности системы: по ним находятся неявные связи между частями. */
  capabilities?: string[];
};

export type Neighbour = { relPath: string; purpose: string };

export type RawPage = {
  relPath: string;
  name?: string;
  title?: string;
  groups?: string[];
  kind?: string;
  layer?: number;
  purpose?: string;
  responsibilities?: string[];
  entities?: string[];
  placement?: string;
  whyDepends?: string;
  howUsed?: string;
  whatPresupposed?: string;
  dependsOn?: Neighbour[];
  usedBy?: Neighbour[];
  externals?: string[];
  claims?: {
    statement: string;
    evidence: { relPath: string; fromLine: number; toLine: number }[];
  }[];
  connections?: { question: string; answer: string }[];
  nodes?: RawNode[];
};

export type RawCategory = {
  name: string;
  rationale?: string;
  parent?: string;
  children?: string[];
  summary?: string;
  keyPoints?: string[];
  constraints?: string[];
  parts?: string[];
  coveredParts?: string[];
  /** Сущности возможности. Категория задаётся ими, а не файлами. */
  nodes?: {
    key?: string;
    name: string;
    /** Класс метода: `Bench` для `Bench.run`. */
    owner?: string;
    relPath: string;
    fromLine?: number;
    toLine?: number;
  }[];
};

export type RawDocumentation = {
  project: string;
  nodeGraph?: NodeGraph;
  generation?: {
    nodeGraph?: true;
    structuralOnly?: true;
    mode: 'fast' | 'full';
    complete: boolean;
    dryRun: boolean;
    customProvider?: boolean;
    providerFingerprint?: string;
    fileFingerprints?: Record<string, string>;
    sourceFingerprint: string;
    configFingerprint: string;
    rulesVersion: string;
  };
  /**
   * ISO-время генерации. Единственный признак, по которому индексация решает,
   * что артефакт уже опубликован: сравнение содержимого дороже и хрупче.
   */
  generatedAt?: string;
  /**
   * Корень, от которого считались `relPath` при генерации.
   *
   * Необязателен: документация старых прогонов его не несёт, и тогда корень
   * остаётся за вызывающим. Новые прогоны записывают его всегда — без него
   * сервис не может отличить «файла нет» от «читаю не тот каталог».
   */
  rootDir?: string;
  purpose?: string;
  overview?: string;
  categories?: RawCategory[];
  pages: Record<string, RawPage>;
};

/**
 * Единица корпуса — то, что читатель может открыть: часть системы,
 * возможность или обзор.
 *
 * Часть остаётся главной единицей, потому что она привязана к файлу и к
 * строкам. Возможность нужна отдельно: вопрос «что у нас отвечает за X»
 * чаще относится к назначению, чем к конкретному файлу, и готовый ответ
 * на него уже написан Синтетиком.
 */
export type CorpusPage = {
  /** Путь исходника или `возможность: Имя`. Он же идентификатор. */
  readonly path: string;
  readonly title: string;
  /** Строка для оглавления: назначение, а не пересказ. */
  readonly summary: string;
  /** Полный текст для ответчика. */
  readonly text: string;
  /**
   * Короткое описание: назначение, возможности и перечень сущностей с одной
   * строкой смысла. Полный текст нужен, чтобы ответить; краткий — чтобы
   * упомянуть. В быстром режиме подробно показываются единицы, а остальные
   * присутствуют кратко, иначе один вопрос стоит 90 тыс. знаков контекста.
   */
  readonly brief: string;
  /** Исходник читается лениво: в контекст попадают единицы, а корпус — весь. */
  readonly raw?: string;
  /**
   * Исход чтения исходника. `undefined` — единица не привязана к файлу
   * (обзор, возможность), и пометки о недоступности у неё быть не может.
   */
  readonly rawState?: SourceStatus;
  /**
   * Что лежит в `raw`: файл целиком или участок, прочитанный по имени.
   *
   * Различие нужно читателю: «исходник приведён» о теле метода и о файле
   * означает разное, и без пометки фрагмент выглядел бы всем содержимым.
   */
  readonly rawMode?: 'full' | 'fragment';
  /** Объём всего файла для графа ответа, в том числе при выдаче фрагмента. */
  readonly codeLines?: number;
  readonly nodes: RawNode[];
  /**
   * Прямые связи уровня файла из документации.
   *
   * У тестов узлов почти нет — связи лежат на странице: тест импортирует
   * проверяемый модуль. Без этих полей карта видела только связи сущностей
   * и теряла ровно тот случай, ради которого тесты и нужны.
   */
  readonly dependsOn?: string[];
  readonly usedBy?: string[];
  /** В тексте уже есть отобранные пояснения и свидетельства для текущего вопроса. */
  readonly nodeEvidence?: true;
  /** Гипотезы из узлового снимка используются для навигации отдельно от импортов. */
  readonly hypotheses?: HypothesisLink[];
  /** Возможности, которым служит эта единица корпуса. */
  readonly capabilities: string[];
  readonly kind: CorpusKind;
};

export type CorpusKind = 'overview' | 'category' | 'page';

/**
 * Исход чтения исходника.
 *
 * `missing` и `unreadable` — сбой чтения, а не факт о проекте; `empty` — файл
 * есть, но пуст; `capped` — прочитан не целиком. Материал модели различает их
 * пометкой, иначе отсутствие файла выглядит как отсутствие кода.
 */
export type SourceStatus = 'ok' | 'empty' | 'missing' | 'unreadable' | 'capped';

/** Материал текущего исследования; заметки модели не заменяют проверку по исходнику. */
export type ResearchEvidence = {
  /** Выводы исследователя с путями использованных источников. */
  findings: { text: string; sources: string[] }[];
  /** Описания для текущего вопроса, отдельно от сохранённой документации. */
  fileDescriptions: { path: string; description: string }[];
  /** Адресно выбранные строки снимка, которые нельзя потерять при новом отборе текста. */
  excerpts: { path: string; fromLine: number; toLine: number; text: string }[];
};

export type CorpusSource = {
  pages: CorpusPage[];
  /** Передача материала от исследователя ответчику без повторного анализа файлов. */
  research?: ResearchEvidence;
  /** Только у локального снимка. Имена для уточнения ещё не являются свидетельствами. */
  review?: {
    candidates: string[];
    /** Разрешить относительные импорты, которых ещё нет в опубликованном каталоге. */
    discover?: () => Promise<void>;
    read: (path: string) => Promise<string[] | undefined>;
  };
  /** Строки файла по пути: одно чтение на файл за прогон. */
  lines(relPath: string): string[];
  /** Участок кода по номерам строк, 1-based включительно. */
  slice(relPath: string, fromLine: number, toLine: number): string;
};
