/**
 * Общий словарь системы. Здесь нет логики — только то, о чём договорились
 * SystemModels и AuthorModels, чтобы они могли передавать друг другу данные,
 * не завися от внутренностей друг друга.
 */

// ─────────────────────────────────────────────────────────────────── Бытие ──

import type { FileClassification } from '@cognidoc/contracts';

export type FileNode = {
  /** Стабильный идентификатор от relPath: переживает перезапуски. */
  id: string;
  /** Путь от корня проекта, всегда через прямой слэш. */
  relPath: string;
  /** Абсолютный путь. Единственное, чем читают файл. */
  absPath: string;
  name: string;
  ext: string;
  sizeBytes: number;
  /** Двоичный файл в LLM не отправляется никогда. */
  isBinary: boolean;
  /** Дата последнего изменения (ISO 8601). Не гарантируется (может быть undefined в старых снимках). */
  lastModified?: string;
  /**
   * Грубая классификация: к чему относится файл.
   * Детерминированная (по пути/расширению) + гипотеза Архитектора.
   */
  classification?: FileClassification;
};

export type Being = {
  rootDir: string;
  files: FileNode[];
  /** Текстовое дерево — то единственное, что видит Архитектор на первом шаге. */
  tree: string;
  skipped: { relPath: string; reason: string }[];
};

// ─────────────────────────────────────────────────────── Граф зависимостей ──

export type DependencyEdge = {
  from: string; // id файла
  to: string; // id файла
  /** Как записана зависимость в исходнике: './core/scanner', 'fmt', 'react'. */
  specifier: string;
  /** Статус разрешения импорта. */
  status: ImportStatus;
  /**
   * Почему не разрешён (если status !== 'resolved').
   * Например: 'путь не найден', 'внешний пакет', 'неподдерживаемый синтаксис'.
   */
  reason?: string;
};

/** Статус разрешения импорта. */
export type ImportStatus =
  | 'resolved' // Разрешён в файл проекта
  | 'external' // Внешний пакет (node_modules)
  | 'unresolved' // Относительный путь, но файл не найден
  | 'ambiguous' // Несколько кандидатов, выбрать нельзя
  | 'unsupported'; // Динамический импорт или неизвестный синтаксис

/**
 * Точность извлечения зависимостей для языка/расширения.
 *
 * high: статичный анализ надёжен (TypeScript, Go, Rust)
 * medium: парсер есть, но есть динамика (JavaScript, Python require)
 * low: эвристика по regex (CSS @import, Markdown links)
 */
export type ExtractionFidelity = 'high' | 'medium' | 'low';

export type DependencyGraph = {
  edges: DependencyEdge[];
  /** id → id файлов, от которых он зависит (только resolved). */
  dependencies: Map<string, Set<string>>;
  /** id → id файлов, которые зависят от него (только resolved). */
  dependents: Map<string, Set<string>>;
  /** Внешние пакеты по файлу: не рёбра графа, но важный признак для Инженера. */
  externals: Map<string, string[]>;
  /**
   * Метрики качества извлечения по файлу.
   * Fidelity влияет на уверенность: low fidelity → граф может быть неполным.
   */
  quality: Map<string, { fidelity: ExtractionFidelity; extractedCount: number }>;
};

/**
 * Компонента сильной связности. Для ациклического файла — один элемент.
 * Цикл A→B→A схлопывается в одну компоненту и идёт в LLM как единая сущность:
 * порознь такие файлы объяснить нельзя, они и в коде живут только вместе.
 */
export type Component = {
  id: string;
  fileIds: string[];
  isCycle: boolean;
};

export type Topology = {
  components: Component[];
  /** Слои снизу вверх: слой 0 ни от чего не зависит. Внутри слоя — параллельно. */
  layers: Component[][];
};

// ────────────────────────────────────────────────────────── Представления ──

export type Evidence = {
  relPath: string;
  /** Строки, на которых основано утверждение. Проверяются кодом. */
  fromLine: number;
  toLine: number;
};

/**
 * Итог проверки утверждения. Четыре состояния, и ни одно не сводится к другому.
 *
 * Различать их обязательно: утверждение, которое не удалось проверить, попав
 * в документацию наравне с проверенным, вреднее отсутствующего — читатель
 * не может отличить установленное от правдоподобного и потому не может
 * доверять ни тому, ни другому.
 */
export type ClaimStatus =
  /** Проверено: утверждение следует из процитированных строк. */
  | 'supported'
  /** Проверено и отвергнуто: строки говорят другое либо ссылка ведёт в никуда. */
  | 'refuted'
  /** Проверять нечего: утверждение не подкреплено ни одной ссылкой на код. */
  | 'insufficient_evidence'
  /** Проверка не состоялась: сбой, бюджет, либо утверждение не попало в выборку. */
  | 'unverified';

export type ClaimVerdict = {
  status: ClaimStatus;
  /** Почему именно такой статус. Для unverified — что именно помешало. */
  reason: string;
  /** Кто установил: код, Критик, или никто — проверки не было вовсе. */
  checkedBy: 'machine' | 'critic' | 'none';
};

export type Claim = {
  statement: string;
  confidence: number;
  evidence: Evidence[];
  /**
   * Проставляется фазой проверки. Отсутствие означает «не проверялось»,
   * а не «подтверждено», поэтому читать это поле следует только через
   * statusOf из system/claims: прямое чтение даёт undefined, которое
   * слишком легко принять за согласие.
   */
  verdict?: ClaimVerdict;
};

/**
 * Вопрос, оставшийся после разбора кода.
 *
 * Адрес — не украшение. Разрешитель получает вопрос уже с указанием, откуда
 * взять ответ, и не собирает материалы по соседям в графе наугад. Путь
 * проверяется по Бытию: выдуманный отбрасывается, как и любая ссылка.
 */
export type OpenQuestion = {
  question: string;
  /** Пути к файлам или имена сущностей, где ответ может быть. */
  candidates?: string[];
};

/**
 * Вопрос Инженера, доведённый до ответа или до явной границы.
 *
 * Инженер разбирает файл снизу вверх и потому не может ответить сам ни на
 * «где это используется» (зависимые ещё не разобраны), ни на «что делает
 * зависимость» (он видел только её назначение одной строкой). Ответ ищется
 * отдельной фазой, когда разобрано всё.
 */
export type ResolvedQuestion = {
  question: string;
  /** Ответ найден в коде проекта и подтверждён ссылкой. */
  answered: boolean;
  /**
   * При answered — объяснение. При !answered — утверждение о границе разбора:
   * что именно определяет это поведение и почему из кода проекта не выводится.
   */
  answer: string;
  /** project — ответ внутри проекта, outside — за его пределами. */
  scope: 'project' | 'outside';
  evidence: Evidence[];
};

/**
 * На чём держится сопоставление сторон межпакетной связи.
 *
 * Порядок — от сильного признака к слабому, и он же порядок уверенности:
 * совпавший маршрут с методом не оставляет места для второго обработчика,
 * а совпавшая строка пути может оказаться общим словом в двух несвязанных
 * местах. Различать это обязательно: связь, найденная по одной строке пути,
 * и связь, подтверждённая обработчиком, выглядят в документации одинаково,
 * если не назвать основание.
 */
export type RelationBasis = 'route+method' | 'protocol' | 'type-similarity' | 'path-string';

/** Сторона связи: адрес в коде, по которому её нашли. */
export type RelationSide = {
  name: string;
  relPath: string;
  fromLine: number;
  toLine: number;
  /** Строка объявления: видно сигнатуру, не открывая файл. */
  declaration?: string;
};

/**
 * Переход через границу: вызов с одной стороны и обработчик с другой.
 *
 * Пара `callerEvidence`/`handlerEvidence` — это два разных места в коде, и
 * связь имеет место только когда есть оба. Одна ссылка не подтверждает
 * перехода: она подтверждает лишь то, что в одном из концов написана строка.
 */
export type CrossBoundaryRelation = {
  from: RelationSide;
  to: RelationSide;
  match: { basis: RelationBasis; detail: string };
  callerEvidence: Evidence;
  handlerEvidence?: Evidence;
  verdict: ClaimVerdict;
  /**
   * Уверенность считает код по основанию и вердикту, модель её не называет.
   * `because` перечисляет, из чего она сложилась, — чтобы читатель видел,
   * что именно сделало связь слабой, а не принимал число на веру.
   */
  confidence: { value: number; because: string[] };
};

export type EntityRelation = {
  name: string;
  relPath: string;
  fromLine: number;
  toLine: number;
  declaration: string;
  usages: { relPath: string; line: number; text: string }[];
  /** Переход через HTTP/сокет, если связь оказалась межпакетной. */
  boundary?: CrossBoundaryRelation;
};

/**
 * Верхнеуровневая сущность файла: экспортируемая функция, тип, класс,
 * константа. Единица, которой читатель пользуется, — в отличие от файла,
 * который лишь единица хранения.
 *
 * Попадает в документацию только пройдя машинную проверку ссылки на строки:
 * узел, которого в коде нет, отбрасывается вместе со своим описанием.
 */
export type EntityNode = {
  name: string;
  /**
   * Класс, которому принадлежит метод.
   *
   * Нужен, потому что `run` в `Bench` и `run` в `Task` — разные сущности
   * с одинаковым именем. Граф по-прежнему ищет по `name`, а навигация
   * и описание показывают `owner.name`.
   */
  owner?: string;
  kind: string;
  description: string;
  /** Развёрнутое описание роли в системе. Проставляется Аналитиком роли. */
  detail?: string;
  /** Метки назначения: по ним сопоставляются узлы со схожим функционалом. */
  tags?: string[];
  /**
   * Возможности, которым служит узел. Имена из закрытого словаря проекта.
   * Пусто — ни одна не подошла; это утверждение, а не пропуск.
   */
  capabilities?: string[];
  /**
   * Итоговая категория после проверки оснований.
   *
   * Отличается от `capabilities` тем, что здесь уже учтён тип файла: сущность
   * из `package.json` или из теста в продуктовую категорию не попадёт, даже
   * если модель её туда отнесла. Заполняется кодом при публикации, а не моделью.
   */
  category?: string;
  /** На чём держится отнесение: путь, содержание или имя от модели. */
  categoryBasis?: 'path' | 'content' | 'model' | 'insufficient';
  /** Совпавшие признаки: читатель должен видеть, откуда взялась категория. */
  categoryEvidence?: string[];
  /**
   * Смысловое имя: что сущность делает, а не как называется в коде.
   * В навигации показывается оно, а исходное имя — рядом, мелким шрифтом.
   */
  label?: string;
  relPath: string;
  fromLine: number;
  toLine: number;
  /** Возможные связи, найденные эвристически. */
  dependencies: EntityRelation[];
  dependents: EntityRelation[];
  declaration: string;
  selfDescriptveness: number; // 0-1, насколько описание самодостаточно: 0 — без контекста не понять, 1 — всё ясно из описания
};

/** Направленная связь между сущностями и подтверждающий участок кода. */
export type EntityEdge = {
  from: EntityNode;
  to: EntityNode;
  kind: string;
  evidence: Evidence;
  /** Заполнено, только если связь пересекает границу пакета или сервиса. */
  boundary?: CrossBoundaryRelation;
};

/** Что Программист-инженер понял про один файл (или про один цикл). */
export type FileRepresentation = {
  componentId: string;
  relPaths: string[];
  /**
   * Человеческое имя части: «Автор-инженер», а не `authors/engineer.ts`.
   * Путь к файлу — адрес, а не название: по нему видно, где лежит код,
   * и не видно, что это такое.
   */
  title: string;
  purpose: string;
  responsibilities: string[];
  entities: string[];
  claims: Claim[];
  confidence: number;
  /**
   * Что осталось непонятным после разбора этого кода.
   *
   * С кандидатами, а не голым текстом: без адреса материалы под вопрос
   * собирались по соседям в графе, то есть наугад. Путь проверяется по Бытию —
   * выдуманный отбрасывается, — и поиск идёт туда, где ответ действительно есть.
   */
  openQuestions: OpenQuestion[];
  /** Проставляется Дирижёром после разбора Анатомом. Только прошедшие проверку. */
  nodes?: EntityNode[];
  /** Зачем файлу его зависимости. От Аналитика роли. */
  whyDepends?: string;
  /** Как файлом пользуются другие части системы. От Аналитика роли. */
  howUsed?: string;
  /** Что нужно понимать до этого файла и почему. От Аналитика роли. */
  whatPresupposed?: string;
  /** Проставляется Дирижёром, если пришлось звать Методолога. */
  escalated?: boolean;
  /** Проставляется Дирижёром после фазы разрешения вопросов. */
  resolved?: ResolvedQuestion[];
};

/** Чем Философ-эпистемолог дополняет готовый граф. */
export type EpistemicVerdict = {
  componentId: string;
  primacy: number;
  kind: 'foundation' | 'contract' | 'mechanism' | 'composition' | 'periphery';
  reason: string;
  presupposes: string[];
};

export type Group = {
  name: string;
  rationale: string;
  /** Имя более общей группы. Пусто у верхнеуровневых. */
  parent?: string;
  /**
   * Компоненты группы. Один компонент может входить в несколько групп:
   * часть системы нередко служит нескольким назначениям сразу, и выбор
   * одного из них был бы произволом, а не классификацией.
   */
  componentIds: string[];
};

export type Classification = {
  groups: Group[];
};

/**
 * Возможность системы: то, ради чего написана часть кода, а не то, где она
 * лежит. Узлы со схожим назначением из разных файлов собираются под одно имя,
 * и страница возможности показывает их вместе.
 *
 * Словарь закрытый: узел выбирает имя из перечня, а не придумывает своё. Иначе
 * «кэширование» и «кэш» становятся разными возможностями, и навигация
 * распадается на осколки — это и произошло с сырыми тегами.
 */
export type Capability = {
  /** Устойчивый адрес: по нему связываются прогоны. */
  id: string;
  name: string;
  /** Признак, по которому узлы отнесены сюда. */
  rationale: string;
  /** Прочие написания того же: синонимы из черновика и тегов. */
  aliases: string[];
  /** Имя более общей возможности. Пусто у верхнеуровневых. */
  parent?: string;
  /** draft — от Архитектора по структуре; final — уточнён по отчётам. */
  origin: 'draft' | 'final';
  confidence: number;
};

/**
 * Черновик возможности. Архитектор на первом заходе видит только файловую
 * структуру, поэтому его перечень — догадка о направлениях проекта, а не
 * таксономия кода. Явно помечен как черновик, чтобы никто не принял его
 * за проверенный список.
 */
export type CapabilityDraft = {
  name: string;
  rationale: string;
  confidence: number;
  parent?: string;
};

/** Узел дерева синтеза. Листья — представления файлов, корни — целые группы. */
export type SynthesisNode = {
  id: string;
  groupName: string;
  level: number;
  title: string;
  summary: string;
  keyPoints: string[];
  /** Ограничения и риски возможности: где граница и что за ней ломается. */
  constraints: string[];
  coveredPaths: string[];
};

export type ArchitectView = {
  projectName: string;
  purpose: string;
  architecture: string;
  layers: { name: string; role: string; paths: string[] }[];
  technologies: string[];
  claims: Claim[];
  confirmed: string[];
  refuted: string[];
  unknowns: string[];
};

export type ArchitectSketch = {
  projectName: string;
  guess: string;
  hypotheses: { statement: string; confidence: number }[];
  unknowns: string[];
  /**
   * Черновой перечень возможностей проекта — по одной структуре, без кода.
   * Помечен как черновик и по имени поля, и в самом ответе автора: это
   * направления, которые ещё предстоит подтвердить отчётами Инженера.
   */
  capabilityDraft: CapabilityDraft[];
};

export type CriticVerdict = {
  statement: string;
  supported: boolean;
  reason: string;
};
