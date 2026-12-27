import { resolveCallBudget } from '@cognidoc/contracts';
import { architectFinalSpec, architectSketchSpec } from '../../../authors/architect';
import { synthesizeGroup, type SynthesisPart } from '../../../authors/synthesist';
import { consult } from '../../../authors/types';
import type {
  ArchitectSketch,
  ArchitectView,
  EpistemicVerdict,
  FileRepresentation,
  SynthesisNode,
} from '../../../types';
import { info, phase } from '../../io/logger';
import { runPool, successes } from '../scheduler';
import type { RunContext } from './context';
import type { Enrichment } from './enrichment';
import { overviewTree } from './inventory';
import { pathsOfComponent, type ProjectStructure } from './structure';

type Representations = Map<string, FileRepresentation>;

/** Сколько первых слоёв показывать Архитектору при пересмотре. */
const REVIEW_LAYERS = 8;

/** Фаза 1: Архитектор строит гипотезы по одной только структуре каталогов. */
export async function sketchArchitecture(run: RunContext): Promise<ArchitectSketch> {
  phase(1, 'Архитектор: гипотезы по структуре');
  const { being } = run;
  const sketch = await consult(run.author, architectSketchSpec, {
    tree: overviewTree(run),
    fileCount: being.files.length,
    skipped: being.skipped,
  });

  info(
    `«${sketch.projectName}»: ${sketch.hypotheses.length} гипотез, ${sketch.unknowns.length} пробелов`,
  );
  run.artifacts.write('01-architect-sketch', sketch);
  return sketch;
}

/**
 * Фаза 9: свёртка по возможностям.
 *
 * Листья — отчёты частей, в которых есть узлы этой возможности. Один файл
 * может принести отчёт сразу в несколько возможностей — именно этого и не
 * хватало файловой навигации.
 */
export async function synthesizeCapabilities(
  run: RunContext,
  representations: Representations,
  enrichment: Enrichment,
): Promise<SynthesisNode[]> {
  const { config } = run;
  phase(9, 'Аналитик-синтетик: свёртка возможностей', enrichment.vocabulary.length);
  const synthesisBudget = resolveCallBudget(config, {
    model: config.models?.heavy ?? config.models?.fast,
  });
  const synthesisChars =
    synthesisBudget.maxTokens > 0
      ? Math.min(config.synthesisCharBudget, Math.max(400, synthesisBudget.maxTokens * 3))
      : config.synthesisCharBudget;

  const results = await runPool(enrichment.vocabulary, config.concurrency, (capability) =>
    synthesizeGroup(
      run.author,
      capability.name,
      leavesOf(capability.name, representations, enrichment.verdicts),
      synthesisChars,
      config.synthesisTolerance,
    ),
  );

  const roots = successes(results);
  if (roots.length !== results.length) run.failures.push('synthesist: сбой этапа');
  info(`корней синтеза: ${roots.length}`);
  run.artifacts.write('07-synthesis', roots);
  return roots;
}

/** Отчёты частей возможности, первичные — первыми. */
function leavesOf(
  capability: string,
  representations: Representations,
  verdicts: Map<string, EpistemicVerdict>,
): SynthesisPart[] {
  const primacyOf = (item: FileRepresentation): number =>
    verdicts.get(item.componentId)?.primacy ?? 0;

  return [...representations.values()]
    .filter((item) =>
      (item.nodes ?? []).some((node) => (node.capabilities ?? []).includes(capability)),
    )
    .sort((a, b) => primacyOf(b) - primacyOf(a))
    .map((item) => ({
      title: item.title || item.relPaths.join(', '),
      summary: item.purpose,
      keyPoints: [...item.responsibilities, ...item.claims.map((claim) => claim.statement)],
      constraints: [],
      coveredPaths: item.relPaths,
    }));
}

/** Фаза 10: Архитектор сверяет гипотезы с отчётами. */
export async function reviewArchitecture(
  run: RunContext,
  structure: ProjectStructure,
  sketch: ArchitectSketch,
  roots: SynthesisNode[],
): Promise<Omit<ArchitectView, 'claims'>> {
  phase(10, 'Архитектор: пересмотр представления');
  const { topology, cycles, fileById, graph } = structure;

  const view = await consult(run.author, architectFinalSpec, {
    sketch,
    roots,
    technologies: [...new Set([...graph.externals.values()].flat())].sort(),
    layerSummary: topology.layers.slice(0, REVIEW_LAYERS).map((layer, index) => ({
      layer: index,
      paths: layer.flatMap((component) => pathsOfComponent(component, fileById)),
    })),
    cycles: cycles.map((component) => pathsOfComponent(component, fileById)),
  });

  info(`подтверждено ${view.confirmed.length}, опровергнуто ${view.refuted.length}`);
  run.artifacts.write('08-architect-view', view);
  return view;
}
