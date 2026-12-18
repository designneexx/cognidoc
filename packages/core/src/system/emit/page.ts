import type {
  Claim,
  Component,
  DependencyGraph,
  EpistemicVerdict,
  Evidence,
  FileNode,
  FileRepresentation,
} from '../../types';
import { isEstablished } from '../claims';
import type { TracedBoundary } from '../orchestration/run/boundary';
import { attachBoundaries } from './boundaries';
import { nodeKey } from './capabilities';
import { categoriesOfNode, UNGROUPED_CATEGORY, type DocCategory } from './categories';
import type { DocClaim, DocConnection, DocEvidence, DocNeighbour, DocPage } from './documentation';

/**
 * SystemModel. Одна часть системы как страница документации.
 *
 * Вынесено из documentation.ts, потому что сборка страницы — отдельное дело:
 * здесь решается, что о файле вообще можно утверждать, а там — как из страниц
 * складывается публикация. Пока это лежало в одном файле, правило «в публикацию
 * идёт только проверенное» приходилось искать между объявлениями типов.
 */

export type PageInput = {
  nodeGraph?: boolean;
  file: FileNode;
  graph: DependencyGraph;
  representations: Map<string, FileRepresentation>;
  verdicts: Map<string, EpistemicVerdict>;
  componentByFile: Map<string, Component>;
  fileById: Map<string, FileNode>;
  layerOfFile: Map<string, number>;
  categories: DocCategory[];
  /** Переходы между пакетами и сервисами, уже проверенные критиком. */
  boundaries: TracedBoundary[];
};

function toEvidence(items: Evidence[]): DocEvidence[] {
  return items.map((item) => ({
    relPath: item.relPath,
    fromLine: item.fromLine,
    toLine: item.toLine,
  }));
}

/** Только подтверждённое: опровергнутое и непроверенное в публикацию не идут. */
function publishableClaims(claims: Claim[]): DocClaim[] {
  return claims
    .filter(isEstablished)
    .map((claim) => ({ statement: claim.statement, evidence: toEvidence(claim.evidence) }));
}

function neighbours(input: PageInput, direction: 'dependencies' | 'dependents'): DocNeighbour[] {
  const byPath = new Map<string, string>();

  for (const otherId of input.graph[direction].get(input.file.id) ?? []) {
    const other = input.fileById.get(otherId);
    if (!other || other.relPath === input.file.relPath) continue;

    const component = input.componentByFile.get(otherId);
    const representation = component ? input.representations.get(component.id) : undefined;
    byPath.set(other.relPath, representation?.purpose ?? '');
  }

  return [...byPath]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([relPath, purpose]) => ({ relPath, purpose }));
}

/**
 * Категории страницы — объединение категорий её сущностей.
 *
 * Страница принадлежит категории не потому, что в неё попал файл, а потому,
 * что в ней есть сущности этой категории. У файла без сущностей (конфигурация
 * сборки, тесты, dotfile) объединять нечего, и тогда остаётся категория,
 * назначенная по пути: роль такого файла видна из его расположения.
 */
function categoriesOfPage(
  categories: DocCategory[],
  relPath: string,
  nodes: { name: string; relPath: string; fromLine: number; toLine: number }[],
): string[] {
  const byNodes = nodes.flatMap((node) => categoriesOfNode(categories, nodeKey(node)));
  if (byNodes.length > 0) return [...new Set(byNodes)];

  const byPath = categories
    .filter((category) => category.nodes.length === 0 && category.parts.includes(relPath))
    .map((category) => category.name);

  return byPath.length > 0 ? byPath : [UNGROUPED_CATEGORY];
}

/**
 * Имя части с проверкой на вменяемость.
 *
 * Модель иногда отвечает на «как называется» целым предложением. В подписи
 * меню это ломает вёрстку и перестаёт быть именем, поэтому слишком длинный
 * ответ отбрасывается в пользу имени файла: хуже читается, но честно
 * выглядит как адрес, а не притворяется названием.
 */
const TITLE_LIMIT = 70;

function titleOf(representation: FileRepresentation | undefined, file: FileNode): string {
  const title = representation?.title?.trim() ?? '';

  return title.length > 0 && title.length <= TITLE_LIMIT ? title : file.name;
}

export function describePage(input: PageInput): DocPage {
  const { file } = input;
  const component = input.componentByFile.get(file.id);
  const representation = component ? input.representations.get(component.id) : undefined;
  const verdict = component ? input.verdicts.get(component.id) : undefined;
  const answered = (representation?.resolved ?? []).filter((item) => item.answered);
  const nodes = attachBoundaries(
    (representation?.nodes ?? [])
      .filter((node) => !input.nodeGraph || node.relPath === file.relPath)
      .map((node) => ({
        ...node,
        tags: node.tags ?? [],
        capabilities: node.capabilities ?? [],
      })),
    input.boundaries,
  );

  const local = input.nodeGraph
    ? nodes.map((node) => node.name + ' — ' + node.description)
    : undefined;
  return {
    relPath: file.relPath,
    name: file.name,
    title: titleOf(representation, file),
    groups: categoriesOfPage(input.categories, file.relPath, nodes),
    kind: verdict?.kind ?? 'unknown',
    layer: input.layerOfFile.get(file.id) ?? 0,
    purpose: local
      ? local.slice(0, 3).join('\n') || 'В структурном графе. Самостоятельные описания не выбраны.'
      : (representation?.purpose ?? ''),
    responsibilities: local ?? representation?.responsibilities ?? [],
    entities: local ? nodes.map((node) => node.name) : (representation?.entities ?? []),
    nodes,
    whyDepends: representation?.whyDepends,
    howUsed: representation?.howUsed,
    whatPresupposed: representation?.whatPresupposed,
    placement: verdict?.reason,
    presupposes: verdict?.presupposes ?? [],
    dependsOn: neighbours(input, 'dependencies'),
    usedBy: neighbours(input, 'dependents'),
    externals: input.graph.externals.get(file.id) ?? [],
    claims: publishableClaims(representation?.claims ?? []),
    connections: answered.map((item): DocConnection => ({
      question: item.question.replace(/\?+$/, ''),
      answer: item.answer,
      evidence: toEvidence(item.evidence),
    })),
    cycleWith:
      component?.isCycle === true
        ? (representation?.relPaths ?? []).filter((relPath) => relPath !== file.relPath)
        : [],
  };
}
