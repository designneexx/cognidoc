import { epistemologistSpec, type EpistemologistItem } from '../../authors/epistemologist';
import { consultOrFallback, type AuthorContext } from '../../authors/types';
import type {
  Component,
  DependencyGraph,
  EpistemicVerdict,
  FileNode,
  FileRepresentation,
  Topology,
} from '../../types';
import { runPool, successes } from './scheduler';

/**
 * SystemModel. Вердикты Эпистемолога: что первично, а что следствие (фаза 6).
 *
 * Перенесено из дирижёра без изменения логики.
 */

const EPISTEMOLOGIST_BATCH = 20;

export async function runEpistemologist(
  ctx: AuthorContext,
  input: {
    representations: Map<string, FileRepresentation>;
    topology: Topology;
    graph: DependencyGraph;
    fileById: Map<string, FileNode>;
    componentByFile: Map<string, Component>;
  },
): Promise<Map<string, EpistemicVerdict>> {
  const layerOf = new Map<string, number>();
  input.topology.layers.forEach((layer, index) => {
    for (const component of layer) layerOf.set(component.id, index);
  });

  const items: EpistemologistItem[] = [...input.representations.values()].map((representation) => {
    const component = input.topology.components.find(
      (candidate) => candidate.id === representation.componentId,
    );
    const fileIds = component?.fileIds ?? [];

    const dependsOn = [
      ...new Set(
        fileIds.flatMap((fileId) =>
          [...(input.graph.dependencies.get(fileId) ?? [])]
            .filter((dependencyId) => !fileIds.includes(dependencyId))
            .map((dependencyId) => input.fileById.get(dependencyId)?.relPath ?? dependencyId),
        ),
      ),
    ];

    const dependentCount = new Set(
      fileIds.flatMap((fileId) =>
        [...(input.graph.dependents.get(fileId) ?? [])].filter((id) => !fileIds.includes(id)),
      ),
    ).size;

    return {
      componentId: representation.componentId,
      relPaths: representation.relPaths,
      purpose: representation.purpose,
      dependsOn,
      dependentCount,
      layer: layerOf.get(representation.componentId) ?? 0,
    };
  });

  const batches: EpistemologistItem[][] = [];
  for (let i = 0; i < items.length; i += EPISTEMOLOGIST_BATCH) {
    batches.push(items.slice(i, i + EPISTEMOLOGIST_BATCH));
  }

  const results = await runPool(batches, ctx.config.concurrency, (batch) =>
    consultOrFallback(ctx, epistemologistSpec, { items: batch }, { verdicts: [] }),
  );

  const verdicts = new Map<string, EpistemicVerdict>();
  const known = new Set(items.map((item) => item.componentId));

  for (const result of successes(results)) {
    for (const verdict of result.verdicts) {
      // componentId, которого не было во входных данных, — выдумка: отбрасываем.
      if (known.has(verdict.componentId)) verdicts.set(verdict.componentId, verdict);
    }
  }

  return verdicts;
}
