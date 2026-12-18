import { basename } from 'node:path';
import type { NodeGraph } from '@cognidoc/contracts';
import type { ArchitectView } from '../../types';
import { computeClaimMetrics } from '../claims';
import { isAbortError } from '../io/abort';
import { info, itemDone, phase } from '../io/logger';
import { canAfford } from '../orchestration/convergence';
import { saveSnapshot, type RunContext, type ConductorResult } from '../orchestration/run/context';
import { publish, planCurriculum, writeMainDocument } from '../orchestration/run/publication';
import { mapStructure } from '../orchestration/run/structure';
import { reviewArchitecture, sketchArchitecture } from '../orchestration/run/synthesis';
import { runPool } from '../orchestration/scheduler';
import { address, indexGraph, type Context } from './context';
import { compactGraph, projectPages } from './projection';
import { loadProjects } from './projects';
import { investigateRelations } from './relations';
import { study } from './research';
import { reviewHypotheses } from './review';
import { buildNodeStructure } from './structure';
import { interactionSummary, summarize } from './summary';

async function investigate(run: RunContext, graph: NodeGraph, ctx: Context) {
  const units = graph.nodes.filter(
    (n) => !n.external && !(n.kind === 'файл' && ctx.containers.has(n.id)),
  );
  phase(3, 'Инженер — описание узлов и исследование открытых вопросов', units.length);
  const studies = await runPool(
    units,
    run.config.concurrency,
    async (node) => {
      const start = Date.now();
      const result = await study(run, ctx, node);
      itemDone(address(node), Date.now() - start, result.stop);
      return result;
    },
    run.author.signal,
  );
  const collected = new Map(graph.hypotheses.map((edge) => [edge.id, edge]));
  const progress = studies.map((outcome, index) => {
    const id = units[index].id;
    if (!outcome.ok) {
      run.failures.push('node: ' + id);
      return { id, stop: 'failed' };
    }
    const { document, proposals, iterations, stop, limited } = outcome.value;
    if (document) graph.documentation.push(document);
    for (const proposal of proposals)
      if (!collected.has(proposal.id)) collected.set(proposal.id, proposal);
    if (['budget', 'no-source'].includes(stop) || limited) run.failures.push('node: ' + id);
    return { id, iterations, stop, limited, questions: document?.questions };
  });
  graph.hypotheses = [...collected.values()];
  run.artifacts.write('04-node-research', progress);
  const open = graph.documentation.reduce((sum, item) => sum + item.questions.length, 0);
  if (open)
    graph.limitations.push('Осталось открытых вопросов — ' + open + '. См. карточки узлов.');
  if (progress.some((p) => p.stop === 'budget'))
    graph.limitations.push('Исследование ограничено бюджетом токенов.');
  if (progress.some((p) => p.limited))
    graph.limitations.push('Некоторые крупные узлы показаны модели частично.');
  info(
    'Описано узлов ' +
      graph.documentation.length +
      ' из ' +
      units.length +
      ', открытых вопросов ' +
      open,
  );
}

export async function conductNodeGraph(run: RunContext): Promise<ConductorResult> {
  const projectId = run.config.nodeOptions?.projectId ?? basename(run.being.rootDir);
  const sketch =
    !run.config.dryRun && canAfford(run.budget, 4)
      ? await sketchArchitecture(run).catch((error) => {
          if (isAbortError(error)) throw error;
          return undefined;
        })
      : undefined;
  const original = await mapStructure(run);
  const result = buildNodeStructure(run, original, projectId);
  const limitations: string[] = [];
  const external = await loadProjects(run, projectId, result, limitations);
  const interactions = investigateRelations(
    result.nodes,
    result.snippets,
    result.explicit,
    external,
  );
  let graph: NodeGraph = {
    version: 1,
    projectId,
    nodes: result.nodes,
    explicit: result.explicit,
    ...interactions,
    documentation: [],
    limitations,
  };
  const ctx = indexGraph(graph, result.snippets);
  if (graph.nodes.some((n) => n.incomplete && !n.external))
    limitations.push(
      'Для части файлов структурный разбор неполон. Отсутствие найденных ссылок не означает отсутствия связи.',
    );
  if (graph.nodes.some((n) => n.external))
    limitations.push(
      'Внешние данные отражают состояние подключённых снимков и контрактов на момент генерации.',
    );
  await investigate(run, graph, ctx);
  await reviewHypotheses(run, graph, ctx);
  if (run.config.nodeOptions?.retainStructure === false) graph = compactGraph(graph, ctx);
  const { structure, representations } = projectPages(graph, ctx, original);
  const roots = await summarize(run, graph, ctx);
  const metrics = computeClaimMetrics([]);
  const enrichment = { verdicts: new Map(), vocabulary: [] };
  let view: ArchitectView = {
    projectName: projectId,
    purpose: 'Узлы проекта ' + projectId,
    architecture: '',
    layers: [],
    technologies: [],
    confirmed: [],
    refuted: [],
    claims: [],
    unknowns: [],
  };
  let mainDocument = [
    '# ' + projectId,
    ...roots.map((r) => '- ' + r.title + ' (' + r.groupName + ') — ' + r.summary),
  ].join('\n');
  if (sketch && roots.length && canAfford(run.budget, 3)) {
    try {
      view = { ...(await reviewArchitecture(run, structure, sketch, roots)), claims: [] };
      view.unknowns.push(...limitations);
      const knowledge = {
        representations,
        verdicts: enrichment.verdicts,
        roots,
        verification: { view, metrics, boundaries: [] },
      };
      const curriculum = await planCurriculum(run, structure, knowledge);
      mainDocument = await writeMainDocument(run, structure, { ...knowledge, curriculum });
    } catch (error) {
      if (isAbortError(error)) throw error;
      run.failures.push('node: обзор не завершён');
      limitations.push('Обзор собран из доступных карточек узлов.');
    }
  } else if (!run.config.dryRun && roots.length) {
    run.failures.push('node: обзор недоступен');
    limitations.push('Вместо авторского обзора приведены доступные описания узлов.');
  }
  if (!graph.documentation.length) {
    limitations.push('Автор не выбрал самостоятельных описаний. Доступны структурные сведения.');
    run.failures.push('node: нет описаний');
  }
  if (run.failures.length) limitations.push('Генерация выполнена частично.');
  if (run.config.dryRun) limitations.push('Пробная генерация без авторского анализа.');
  view.unknowns = [...new Set([...view.unknowns, ...limitations])];
  mainDocument += interactionSummary(graph);
  if (limitations.length)
    mainDocument += '\n\n## Границы исследования\n\n' + limitations.map((s) => '- ' + s).join('\n');
  await saveSnapshot(
    run,
    'documentation',
    {
      values: { ...run.generation, mode: run.config.mode, dryRun: run.config.dryRun },
      rules: run.generation.rulesVersion,
    },
    graph,
  );
  return publish(run, structure, {
    nodeGraph: graph,
    representations,
    roots,
    enrichment,
    mainDocument,
    verification: { view, metrics, boundaries: [] },
  });
}
