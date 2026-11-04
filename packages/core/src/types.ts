/**
 * Общий словарь системы. Здесь нет логики — только то, о чём договорились
 * SystemModels и AuthorModels, чтобы они могли передавать друг другу данные,
 * не завися от внутренностей друг друга.
 */

// ─────────────────────────────────────────────────────────────────── Бытие ──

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
};

export type DependencyGraph = {
  edges: DependencyEdge[];
  /** id → id файлов, от которых он зависит. */
  dependencies: Map<string, Set<string>>;
  /** id → id файлов, которые зависят от него. */
  dependents: Map<string, Set<string>>;
  /** Внешние пакеты по файлу: не рёбра графа, но важный признак для Инженера. */
  externals: Map<string, string[]>;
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

export type EntityRelation = {
  name: string;
  relPath: string;
  fromLine: number;
  toLine: number;
  declaration: string;
  usages: { relPath: string; line: number; text: string }[];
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
  kind: string;
  description: string;
  /** Развёрнутое описание роли в системе. Проставляется Аналитиком роли. */
  detail?: string;
  /** Метки назначения: по ним сопоставляются узлы со схожим функционалом. */
  tags?: string[];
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
  openQuestions: string[];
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
};

export type CriticVerdict = {
  statement: string;
  supported: boolean;
  reason: string;
};
