/**
 * Модель сгенерированной документации.
 *
 * Типы повторяют `documentation.json` один в один, без сокращений: сервер только
 * читает файл, который пишет core, и любое расхождение здесь означало бы, что
 * поле молча теряется. Лучше упасть на несуществующем поле, чем отдать модели
 * неполный срез и не сказать об этом.
 */

/** Место использования сущности в чужом файле. */
export type DocUsage = {
  relPath: string;
  line: number;
  text: string;
};

/** Сторона перехода через границу: адрес в коде. */
export type DocBoundarySide = {
  name: string;
  relPath: string;
  fromLine: number;
  toLine: number;
  declaration?: string;
};

/**
 * Переход между пакетами или сервисами.
 *
 * Здесь важно не потерять статус: связь, найденная по совпадению строки пути,
 * и связь, подтверждённая обработчиком, — разные вещи, и в ответе модели они
 * не должны сливаться. Уверенность посчитана генератором и не пересчитывается.
 */
export type DocBoundary = {
  from: DocBoundarySide;
  to: DocBoundarySide;
  match: { basis: string; detail: string };
  callerEvidence: { relPath: string; fromLine: number; toLine: number };
  handlerEvidence?: { relPath: string; fromLine: number; toLine: number };
  verdict: { status: string; reason: string; checkedBy: string };
  confidence: { value: number; because: string[] };
};

/**
 * Направленная связь между сущностями с подтверждающим участком кода.
 *
 * `relPath`/`fromLine`/`toLine` указывают на объявление связанной сущности, а не
 * на место, откуда на неё сослались: это адрес самой сущности в коде.
 */
export type DocRelation = {
  name: string;
  relPath: string;
  fromLine: number;
  toLine: number;
  description?: string;
  declaration?: string;
  /** 0–1: насколько описание понятно без чтения кода. */
  selfDescriptveness?: number;
  usages?: DocUsage[];
  /** Заполнено, только если связь пересекает границу пакета или сервиса. */
  boundary?: DocBoundary;
};

/** Сущность: функция, тип, константа, компонент — всё, что core нашёл в коде. */
export type DocNode = {
  name: string;
  /** Вид сущности по-русски: «функция», «тип», «константа». */
  kind: string;
  description: string;
  /** Файл, где сущность **объявлена**. Может не совпадать с путём страницы. */
  relPath: string;
  fromLine: number;
  toLine: number;
  declaration?: string;
  selfDescriptveness?: number;
  /** Развёрнутое описание роли в системе. Есть не у всех. */
  detail?: string;
  tags?: string[];
  /**
   * Возможности, которым служит сущность. Главная ось навигации: назначение
   * сущности не совпадает с назначением файла, и вопрос «где у нас управление
   * бюджетом» отвечается по ней, а не по пути.
   */
  capabilities?: string[];
  dependencies?: DocRelation[];
  dependents?: DocRelation[];
};

/** Утверждение, проверенное против кода, с участками-доказательствами. */
export type DocClaim = {
  statement: string;
  evidence: { relPath: string; fromLine: number; toLine: number }[];
};

/** Вопрос и разобранный ответ про связь файлов. Заполнен у меньшинства страниц. */
export type DocConnection = {
  question: string;
  answer: string;
};

export type DocNeighbour = { relPath: string; purpose: string };

/** Страница представления: один файл проекта, разобранный по существу. */
export type DocPage = {
  relPath: string;
  name: string;
  title: string;
  groups: string[];
  kind: string;
  layer: number;
  purpose: string;
  responsibilities?: string[];
  entities?: string[];
  whyDepends?: string;
  howUsed?: string;
  whatPresupposed?: string;
  placement?: string;
  presupposes?: string[];
  dependsOn?: DocNeighbour[];
  usedBy?: DocNeighbour[];
  externals?: string[];
  claims?: DocClaim[];
  connections?: DocConnection[];
  cycleWith?: string[];
  nodes?: DocNode[];
};

/** Сущность в составе категории: адрес, имя, назначение. */
export type DocCategoryNode = {
  key: string;
  name: string;
  kind: string;
  description: string;
  relPath: string;
  fromLine: number;
  toLine: number;
  tags?: string[];
};

/**
 * Категория — возможность системы, а не папка.
 *
 * Именно ради неё документация и переделывается: `parts` называет файлы,
 * но категорию задают `nodes` — сущности. Одна и та же сущность может
 * принадлежать другой возможности, чем файл, в котором она объявлена.
 */
export type DocCategory = {
  name: string;
  rationale?: string;
  parent?: string;
  children?: string[];
  summary?: string;
  keyPoints?: string[];
  parts?: string[];
  coveredParts?: string[];
  /** Сущности возможности. По ним и видно, ради чего категория существует. */
  nodes?: DocCategoryNode[];
};

export type DocSummary = {
  files: number;
  groups: number;
  layers: number;
  verifiedClaims: number;
};

/** Корень `documentation.json`. */
export type Doc = {
  project: string;
  purpose: string;
  /** ISO-время генерации. Единственный признак, по которому ловится устаревание. */
  generatedAt: string;
  overview: string;
  summary?: DocSummary;
  categories?: DocCategory[];
  roots?: string[];
  pages: Record<string, DocPage>;
};
