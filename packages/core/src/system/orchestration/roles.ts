import { roleAnalystSpec } from '../../authors/roleAnalyst';
import { consultOrFallback, type AuthorContext } from '../../authors/types';
import type {
  Being,
  DependencyGraph,
  EpistemicVerdict,
  FileNode,
  FileRepresentation,
} from '../../types';
import type { SymbolIndex } from '../being/symbolIndex';
import { usagesOf } from '../graph/usages';
import { itemDone, itemFailed, itemStarted } from '../io/logger';
import { runPool } from './scheduler';

/**
 * SystemModel. Прогон Аналитика роли по файлам.
 *
 * Собирает материал — места использования каждого узла и назначения соседей
 * по графу — и раскладывает ответ обратно по узлам. Имена сверяются: автор
 * описывает только те сущности, которые до него прошли проверку Анатома,
 * и выдумать новую в этом шаге нельзя.
 */

export type RolesInput = {
  representations: Map<string, FileRepresentation>;
  verdicts: Map<string, EpistemicVerdict>;
  index: SymbolIndex;
  being: Being;
  graph: DependencyGraph;
  fileById: Map<string, FileNode>;
  usageLimit: number;
};

export type RolesResult = { described: number; tagged: number };

/** Нормализация тега: словарь и так поплывёт, регистр плодить незачем. */
function normaliseTags(tags: string[]): string[] {
  const cleaned = tags
    .map((tag) => tag.trim().toLowerCase())
    .filter((tag) => tag.length > 1 && tag.length <= 40);

  return [...new Set(cleaned)].slice(0, 6);
}

function neighboursOf(
  representation: FileRepresentation,
  input: RolesInput,
  direction: 'dependencies' | 'dependents',
): { relPath: string; purpose: string }[] {
  const ids = representation.relPaths
    .map((relPath) => input.being.files.find((file) => file.relPath === relPath)?.id)
    .filter((id): id is string => id !== undefined);

  const related = new Set(ids.flatMap((id) => [...(input.graph[direction].get(id) ?? [])]));

  return [...related]
    .map((id) => input.fileById.get(id)?.relPath)
    .filter((relPath): relPath is string => relPath !== undefined)
    .map((relPath) => ({
      relPath,
      purpose:
        [...input.representations.values()].find((item) => item.relPaths.includes(relPath))
          ?.purpose ?? '',
    }))
    .filter((item) => item.purpose.length > 0)
    .slice(0, 12);
}

export async function runRoleAnalyst(ctx: AuthorContext, input: RolesInput): Promise<RolesResult> {
  const targets = [...input.representations.values()].filter(
    (representation) => (representation.nodes ?? []).length > 0,
  );

  let described = 0;
  let tagged = 0;

  const results = await runPool(targets, ctx.config.concurrency, async (representation) => {
    const what = representation.relPaths.join(', ');
    itemStarted(what);
    const startedAt = Date.now();

    const nodes = representation.nodes ?? [];
    const verdict = input.verdicts.get(representation.componentId);

    const answer = await consultOrFallback(
      ctx,
      roleAnalystSpec,
      {
        relPaths: representation.relPaths,
        purpose: representation.purpose,
        nodes: nodes.map((node) => ({
          name: node.name,
          kind: node.kind,
          description: node.description,
          usages: usagesOf(node, input.index, input.being, input.graph, input.usageLimit),
        })),
        dependencies: neighboursOf(representation, input, 'dependencies'),
        dependents: neighboursOf(representation, input, 'dependents'),
        presupposes: verdict?.presupposes ?? [],
        placement: verdict?.reason ?? '',
      },
      { nodes: [], whyDepends: '', howUsed: '', whatPresupposed: '' },
    );

    // Сверка по именам: автор описывает уже проверенные сущности и не может
    // добавить новую. Несовпавшее имя просто не находит, к чему прикрепиться.
    const byName = new Map(answer.nodes.map((item) => [item.name, item]));

    for (const node of nodes) {
      const enriched = byName.get(node.name);
      if (!enriched) continue;

      node.detail = enriched.detail;
      node.tags = normaliseTags(enriched.tags ?? []);
      described++;
      if (node.tags.length > 0) tagged++;
    }

    representation.whyDepends = answer.whyDepends;
    representation.howUsed = answer.howUsed;
    representation.whatPresupposed = answer.whatPresupposed;

    itemDone(what, Date.now() - startedAt, `описано сущностей ${byName.size}`);

    return byName.size;
  });

  for (const result of results) {
    if (!result.ok) itemFailed('разбор роли', String(result.error));
  }

  return { described, tagged };
}
