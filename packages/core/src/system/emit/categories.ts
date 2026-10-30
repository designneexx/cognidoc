import type { Classification, SynthesisNode } from '../../types';

/**
 * SystemModel. Категории как единица документации.
 *
 * Прежде категория была ярлыком на списке файлов, и документация оставалась
 * файловой: читатель видел каталог под другим именем. Категория здесь —
 * самостоятельная вещь: у неё есть описание, признак объединения, место в
 * иерархии и перечень того, из чего она составлена.
 *
 * Описание не выдумывается заново: его уже написал Синтетик, свернув части
 * группы в связный текст. Оно просто доходило только до артефактов прогона.
 */

export type DocCategory = {
  name: string;
  /** Признак, по которому части объединены. От Классификатора. */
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
};

export type CategoryInput = {
  classification: Classification;
  synthesis: SynthesisNode[];
  /** relPath всех файлов компоненты: категория собирается из файлов, не из id. */
  pathsOfComponent: Map<string, string[]>;
  /** Все опубликованные части: по ним находятся те, кого не взяла ни одна категория. */
  allParts: string[];
};

const UNGROUPED = 'Прочее';

function partsOf(input: CategoryInput, componentIds: string[]): string[] {
  const paths = componentIds.flatMap((id) => input.pathsOfComponent.get(id) ?? []);

  return [...new Set(paths)].sort();
}

/** Потомки каждого узла по ссылкам на родителя. */
function childrenByParent(input: CategoryInput): Map<string, string[]> {
  const children = new Map<string, string[]>();

  for (const group of input.classification.groups) {
    if (!group.parent) continue;
    children.set(group.parent, [...(children.get(group.parent) ?? []), group.name]);
  }

  return children;
}

/**
 * Охват категории вместе с потомками.
 *
 * Считается обходом вниз с защитой от повторного посещения: циклы родителей
 * разрывает Классификатор, но полагаться здесь на чужую проверку нельзя —
 * цена ошибки не неверный ответ, а зависший обход.
 */
function coverage(
  name: string,
  own: Map<string, string[]>,
  children: Map<string, string[]>,
  seen: Set<string> = new Set(),
): string[] {
  if (seen.has(name)) return [];
  seen.add(name);

  const nested = (children.get(name) ?? []).flatMap((child) =>
    coverage(child, own, children, seen),
  );

  return [...new Set([...(own.get(name) ?? []), ...nested])].sort();
}

/**
 * Части, которых не взяла ни одна категория, собираются в служебную.
 *
 * Без неё страница такой части ссылалась бы на категорию, которой нет в
 * навигации: читатель видит ярлык и не может по нему перейти. Пустой она
 * не создаётся — корзина без содержимого только засоряет меню.
 */
function withUngrouped(categories: DocCategory[], allParts: string[]): DocCategory[] {
  const covered = new Set(categories.flatMap((category) => category.parts));
  const orphans = allParts.filter((part) => !covered.has(part)).sort();

  if (orphans.length === 0) return categories;

  const existing = categories.find((category) => category.name === UNGROUPED);
  if (existing) {
    const merged = [...new Set([...existing.parts, ...orphans])].sort();

    return categories.map((category) =>
      category === existing ? { ...category, parts: merged, coveredParts: merged } : category,
    );
  }

  return [
    ...categories,
    {
      name: UNGROUPED,
      rationale: 'Части, которых классификатор не отнёс ни к одной категории',
      children: [],
      summary: '',
      keyPoints: [],
      constraints: [],
      parts: orphans,
      coveredParts: orphans,
    },
  ];
}

export function buildCategories(input: CategoryInput): DocCategory[] {
  const synthesisByGroup = new Map(input.synthesis.map((node) => [node.groupName, node]));
  const children = childrenByParent(input);

  const own = new Map(
    input.classification.groups.map((group) => [group.name, partsOf(input, group.componentIds)]),
  );

  const categories = input.classification.groups.map((group) => {
    const node = synthesisByGroup.get(group.name);

    return {
      name: group.name,
      rationale: group.rationale,
      parent: group.parent,
      children: (children.get(group.name) ?? []).sort(),
      summary: node?.summary ?? '',
      keyPoints: node?.keyPoints ?? [],
      constraints: node?.constraints ?? [],
      parts: own.get(group.name) ?? [],
      coveredParts: coverage(group.name, own, children),
    };
  });

  return withUngrouped(categories, input.allParts);
}

/** Категории верхнего уровня: с них начинается навигация. */
export function rootCategories(categories: DocCategory[]): string[] {
  return categories.filter((category) => !category.parent).map((category) => category.name);
}

/** Какие категории назвали эту часть своей. Пусто — значит ни одна. */
export function categoriesOfPart(categories: DocCategory[], relPath: string): string[] {
  const names = categories
    .filter((category) => category.parts.includes(relPath))
    .map((category) => category.name);

  return names.length > 0 ? names : [UNGROUPED];
}
