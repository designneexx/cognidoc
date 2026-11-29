import type { Capability, SynthesisNode } from '../../types';
import { applyClassification } from './classify';
import { technicalCapabilities, withTechnicalParts } from './technicalGroups';

/**
 * SystemModel. Категории как единица документации.
 *
 * Прежде категория была ярлыком на списке файлов, и документация оставалась
 * файловой: читатель видел каталог под другим именем. Категория здесь —
 * самостоятельная вещь: у неё есть описание, признак объединения и перечень
 * того, из чего она составлена.
 *
 * Категорию теперь задают узлы, а не файлы. Один файл нередко содержит
 * сущности разного назначения, поэтому ярлык, поставленный файлу, говорит
 * о нём неверно: на проекте из 682 узлов так получилось, что 123 страницы
 * из 128 попали ровно в одну категорию. Назначение узла известно точнее —
 * его определял автор, видевший места использования, а не только путь.
 *
 * Описание не выдумывается заново: его уже написал Синтетик, свернув части
 * группы в связный текст. Оно просто доходило только до артефактов прогона.
 */

/** Узел в составе категории: адрес, имя, назначение. Достаточно, чтобы показать. */
export type CategoryNode = {
  /** Тот же ключ, что у узла на странице части. */
  key: string;
  name: string;
  /** Класс метода: в категории два `run` иначе неразличимы. */
  owner?: string;
  kind: string;
  description: string;
  relPath: string;
  fromLine: number;
  toLine: number;
  tags: string[];
  /** Категория после проверки оснований. Именно по ней узел и попадает сюда. */
  capabilities: string[];
  /** Что предложила модель — для проверки отнесения, не для навигации. */
  proposed?: string[];
  /** Смысловое имя: в навигации показывается оно, исходное — рядом. */
  label?: string;
  /** На чём держится отнесение: путь, содержание или имя от модели. */
  basis?: 'path' | 'content' | 'model' | 'insufficient';
};

export type DocCategory = {
  name: string;
  /** Признак, по которому части объединены. */
  rationale: string;
  parent?: string;
  children: string[];
  /** Связный текст о том, что это и зачем. От Синтетика. */
  summary: string;
  keyPoints: string[];
  /** Ограничения и риски. От Синтетика. */
  constraints: string[];
  /** Части, отнесённые непосредственно сюда. */
  parts: string[];
  /** Всё, что вошло в категорию, включая части подкатегорий. */
  coveredParts: string[];
  /**
   * Сущности, ради которых категория существует. Это и есть то, что читатель
   * пришёл увидеть: назначение узла не совпадает с назначением файла,
   * поэтому категория собирается из узлов, а файлы — лишь следствие.
   */
  nodes: CategoryNode[];
};

export type CategoryInput = {
  /** Словарь: он задаёт перечень категорий и их обоснование. */
  capabilities: Capability[];
  /**
   * Узлы со своими возможностями. Классификация проставляется здесь же:
   * категория узла — единственный вход для сборки, и второй её копии быть
   * не должно.
   */
  nodes: CategoryNode[];
  synthesis: SynthesisNode[];
  /** Все опубликованные части: по ним находятся те, кого не взяла ни одна категория. */
  allParts: string[];
};

export const UNGROUPED_CATEGORY = 'Прочее';

const UNGROUPED = UNGROUPED_CATEGORY;

function pathsOf(nodes: CategoryNode[]): string[] {
  return [...new Set(nodes.map((node) => node.relPath))].sort();
}

function synthesisByName(input: CategoryInput): Map<string, SynthesisNode> {
  return new Map(input.synthesis.map((node) => [node.groupName, node]));
}

function nodesOf(input: CategoryInput, name: string): CategoryNode[] {
  return input.nodes
    .filter((node) => node.capabilities.includes(name))
    .sort(
      (left, right) => left.relPath.localeCompare(right.relPath) || left.fromLine - right.fromLine,
    );
}

function describeCategory(
  capability: Capability,
  input: CategoryInput,
  synthesis: Map<string, SynthesisNode>,
): DocCategory {
  const nodes = nodesOf(input, capability.name);
  const parts = pathsOf(nodes);
  const text = synthesis.get(capability.name);

  return {
    name: capability.name,
    rationale: capability.rationale,
    children: [],
    summary: text?.summary ?? '',
    keyPoints: text?.keyPoints ?? [],
    constraints: text?.constraints ?? [],
    parts,
    coveredParts: parts,
    nodes,
  };
}

/**
 * Служебная категория для остатка.
 *
 * Без неё часть, которую не взяла ни одна возможность, не видна нигде: страница
 * на неё ссылается, а в навигации её нет. Пустой она не создаётся — корзина
 * без содержимого только засоряет меню.
 */
function ungroupedCategory(nodes: CategoryNode[], parts: string[]): DocCategory {
  const merged = [...new Set([...pathsOf(nodes), ...parts])].sort();

  return {
    name: UNGROUPED,
    rationale:
      'То, что не отнесено ни к одной возможности: сущности без категории и части без сущностей',
    children: [],
    summary: '',
    keyPoints: [],
    constraints: [],
    parts: merged,
    coveredParts: merged,
    nodes,
  };
}

export function buildCategories(input: CategoryInput): DocCategory[] {
  const synthesis = synthesisByName(input);

  /**
   * Классификация проставляется здесь и один раз.
   *
   * Узел приходит с возможностями, которые назвала модель для своей
   * сущности. Проверка оснований — часть сборки категорий, а не разбора:
   * иначе страница части и навигация получили бы разные категории для
   * одного узла, и расхождение заметил бы читатель, а не тест.
   */
  const classified = applyClassification(
    input.nodes.map((node) => ({
      ...node,
      proposed: node.capabilities,
    })),
    input.capabilities,
  ).map((node) => ({
    ...node,
    capabilities: node.category ? [node.category] : [],
  }));

  const nodes: CategoryNode[] = classified.map((node) => ({
    key: node.key,
    name: node.name,
    ...(node.owner ? { owner: node.owner } : {}),
    kind: node.kind,
    description: node.description,
    relPath: node.relPath,
    fromLine: node.fromLine,
    toLine: node.toLine,
    tags: node.tags,
    capabilities: node.capabilities,
    ...(node.proposed ? { proposed: node.proposed } : {}),
    ...(node.label ? { label: node.label } : {}),
    ...(node.categoryBasis ? { basis: node.categoryBasis } : {}),
  }));

  /**
   * Служебные группы рождаются из самих узлов, а не из словаря.
   *
   * Словарь описывает возможности продукта, и «Тестов» в нём нет. Но после
   * проверки оснований узлы из тестов и конфигурации получают именно эти
   * категории — и без этого шага они оказались бы вне навигации: страница
   * на них ссылается, а категории, где их видно, не существует.
   */
  const technical = technicalCapabilities(nodes, input.capabilities);

  const described = [...input.capabilities, ...technical].map((capability) =>
    describeCategory(capability, { ...input, nodes }, synthesis),
  );

  const known = new Set(described.map((category) => category.name));
  const orphans = nodes.filter(
    (node) => !node.capabilities.some((capability) => known.has(capability)),
  );

  const withNodes = orphans.length > 0 ? [...described, ungroupedCategory(orphans, [])] : described;
  const { categories, rest } = withTechnicalParts(withNodes, input.allParts);

  const filled = rest.length === 0 ? categories : mergeRest(categories, rest);

  /**
   * Возможность без своих узлов — это объединяющая группа: она держится
   * подкатегориями. Возможность без узлов, без подкатегорий и без частей
   * не существует: страница из одного заголовка только обещает то, чего нет.
   * Пересчёт вложенности после отсева обязателен — иначе дети осиротевшей
   * группы остались бы с ссылкой на отсутствующего родителя.
   */
  const kept = linkHierarchy(filled, input.capabilities).filter(
    (category) =>
      category.nodes.length > 0 || category.children.length > 0 || category.parts.length > 0,
  );

  return linkHierarchy(kept, input.capabilities);
}

/** Остаток присоединяется к «Прочему», а если его нет — создаёт категорию. */
function mergeRest(categories: DocCategory[], rest: string[]): DocCategory[] {
  const existing = categories.find((category) => category.name === UNGROUPED);
  if (!existing) return [...categories, ungroupedCategory([], rest)];

  const merged = [...new Set([...existing.parts, ...rest])].sort();

  return categories.map((category) =>
    category === existing ? { ...category, parts: merged, coveredParts: merged } : category,
  );
}

/**
 * Вложенность возможностей: потомки по ссылке на родителя и охват с ними.
 *
 * Обход отделён от сборки, потому что ссылки родителей видны только когда
 * собраны сами возможности. Защита от повторного посещения обязательна:
 * словарь приходит от модели, и хотя цикл в нём — описка, цена ошибки здесь
 * не неверный ответ, а зависший прогон.
 */
function linkHierarchy(categories: DocCategory[], vocabulary: Capability[]): DocCategory[];
function linkHierarchy(categories: DocCategory[], vocabulary: Capability[] = []): DocCategory[] {
  const parentOf = new Map(vocabulary.map((capability) => [capability.name, capability.parent]));
  const byName = new Map(categories.map((category) => [category.name, category]));
  const children = new Map<string, string[]>();

  for (const category of categories) {
    const parent = parentOf.get(category.name);
    if (!parent || parent === category.name || !byName.has(parent)) continue;

    children.set(parent, [...(children.get(parent) ?? []), category.name]);
  }

  const coverage = (name: string, seen: Set<string> = new Set()): string[] => {
    if (seen.has(name)) return [];
    seen.add(name);

    const nested = (children.get(name) ?? []).flatMap((child) => coverage(child, seen));
    const category = byName.get(name);

    return [...new Set([...(category?.parts ?? []), ...nested])].sort();
  };

  return categories.map((category) => ({
    ...category,
    parent:
      parentOf.get(category.name) && byName.has(parentOf.get(category.name)!)
        ? parentOf.get(category.name)
        : undefined,
    children: (children.get(category.name) ?? []).sort(),
    coveredParts: coverage(category.name),
  }));
}

/** Категории верхнего уровня: с них начинается навигация. */
export function rootCategories(categories: DocCategory[]): string[] {
  return categories.filter((category) => !category.parent).map((category) => category.name);
}

/**
 * Какие категории назвали эту сущность своей.
 * Пусто — значит ни одна; тогда читателю честно показывается «Прочее».
 */
export function categoriesOfNode(categories: DocCategory[], key: string): string[] {
  const names = categories
    .filter((category) => category.nodes.some((node) => node.key === key))
    .map((category) => category.name);

  return names.length > 0 ? names : [UNGROUPED];
}
