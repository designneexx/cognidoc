import type { Capability } from '../../types';
import { isTechnicalCategory, technicalCategoryOf, TEST_CATEGORY } from '../graph/technical';
import type { CategoryNode, DocCategory } from './categories';

/**
 * SystemModel. Служебные группы навигации.
 *
 * Вынесено из сборки категорий, потому что это отдельное решение: словарь
 * описывает возможности продукта, а тесты и конфигурация в нём не описаны
 * и не должны быть. Их группы рождаются из самих сущностей — по пути файла,
 * где они объявлены, — и без этого шага такие сущности оказались бы вне
 * навигации: страница на них ссылается, а категории, где их видно, нет.
 */

/** Обоснование служебной группы: читателю нужно понимать, почему её нет в словаре. */
export function technicalRationale(name: string): string {
  if (name === TEST_CATEGORY) {
    return 'Проверяют поведение остальных частей, сами возможностей не добавляют';
  }
  if (isTechnicalCategory(name)) {
    return 'Обслуживают сборку, запуск и настройку, а не работу продукта';
  }

  return 'Сущности, отнесённые по содержанию вне словаря возможностей';
}

/**
 * Возможности, которых нет в словаре, но которые назвали сами узлы.
 *
 * Это ровно служебные группы после проверки оснований: путь отменил
 * продуктовую возможность, и узел получил «Тесты» или «Конфигурацию».
 */
export function technicalCapabilities(
  nodes: CategoryNode[],
  vocabulary: Capability[],
): Capability[] {
  const known = new Set(vocabulary.map((capability) => capability.name));
  const used = new Set(nodes.flatMap((node) => node.capabilities));

  return [...used]
    .filter((name) => !known.has(name))
    .map((name) => ({
      id: name.toLowerCase(),
      name,
      rationale: technicalRationale(name),
      aliases: [],
      origin: 'final' as const,
      confidence: 1,
    }));
}

export type TechnicalSplit = { categories: DocCategory[]; rest: string[] };

/**
 * Части, у которых вообще нет сущностей: dotfiles, лицензии, сгенерированные.
 *
 * Их роль видна из пути и решается кодом, а не суждением. На узлы это не
 * переносится: узлов там нет, и классифицировать нечего.
 *
 * Группа с таким же именем могла уже возникнуть из узлов — «Тесты» приходят
 * двумя путями: от сущностей в тестовых файлах и от самих файлов без сущностей.
 * Это одна категория, и сливать её надо здесь: две записи с одним именем
 * дали бы в навигации два одинаковых пункта, один из которых пустой.
 */
export function withTechnicalParts(categories: DocCategory[], allParts: string[]): TechnicalSplit {
  const covered = new Set(categories.flatMap((category) => category.parts));
  const orphans = allParts.filter((part) => !covered.has(part)).sort();
  const byTechnical: Record<string, string[]> = {};
  const rest: string[] = [];

  for (const part of orphans) {
    const technical = technicalCategoryOf([part]);
    if (technical) (byTechnical[technical] ??= []).push(part);
    else rest.push(part);
  }

  const merged: DocCategory[] = categories.map((category) => {
    const extra = byTechnical[category.name];
    if (!extra) return category;

    const parts = [...new Set([...category.parts, ...extra])].sort();
    delete byTechnical[category.name];

    return { ...category, parts, coveredParts: parts };
  });

  const added = Object.entries(byTechnical).map(([name, parts]): DocCategory => ({
    name,
    rationale: technicalRationale(name),
    children: [],
    summary: '',
    keyPoints: [],
    constraints: [],
    parts,
    coveredParts: parts,
    nodes: [],
  }));

  return { categories: [...merged, ...added], rest };
}
