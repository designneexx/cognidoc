import { basename } from 'node:path';
import type { AtomicNode, NodeGraph, NodeHypothesis } from '@cognidoc/contracts';
import type { ArchitectView } from '../../types';
import { computeClaimMetrics } from '../claims';
import { isAbortError } from '../io/abort';
import { info, itemDone, phase } from '../io/logger';
import { canAfford } from '../orchestration/convergence';
import { orderByLayers, runInLayers } from '../orchestration/layers';
import { saveSnapshot, type RunContext, type ConductorResult } from '../orchestration/run/context';
import { publish, planCurriculum, writeMainDocument } from '../orchestration/run/publication';
import { mapStructure } from '../orchestration/run/structure';
import { reviewArchitecture, sketchArchitecture } from '../orchestration/run/synthesis';
import { runPool, type PoolResult } from '../orchestration/scheduler';
import { httpAnomalies } from './anomalies';
import { detectArithmeticAnomalies } from './arithmetic';
import { address, indexGraph, indexInteractions, type Context } from './context';
import { moduleContext } from './moduleContext';
import { compactGraph, describeStructure, projectPages } from './projection';
import { loadProjects } from './projects';
import { investigateRelations } from './relations';
import { study, type StudyResult } from './research';
import { publishHypotheses, reviewHypotheses } from './review';
import { selectNodes, separateTests } from './selection';
import { buildNodeStructure } from './structure';
import { interactionSummary, summarize } from './summary';

/** Концы цепочек дают внутренним узлам описания и потребителей, и зависимостей.
 * Внутри одного слоя доступны только цитаты, результат не зависит от гонки авторов. */
function studyLayers(units: AtomicNode[], ctx: Context) {
  const callers = new Set<string>();
  const callees = new Set<string>();
  for (const unit of units) {
    for (const { edge, node, incoming } of ctx.neighbours.get(unit.id) ?? []) {
      if (incoming || edge.kind === 'imports' || edge.kind === 'exports') continue;
      callers.add(unit.id);
      callees.add(node.id);
    }
  }
  return orderByLayers(units, (node) => {
    if (!callers.has(node.id)) return 0;
    if (!callees.has(node.id)) return 1;
    return 2;
  });
}

async function investigate(run: RunContext, graph: NodeGraph, ctx: Context, units: AtomicNode[]) {
  const context = { prepared: 0, chars: 0, maxChars: 0, incomplete: 0 };
  if (run.config.structuralOnly) {
    phase(4, 'Подготовка карточек по структуре без запросов к модели на каждый узел');
    graph.documentation = units.map((node) => describeStructure(node, ctx));
    graph.limitations.push(
      'Карточки составлены по структуре исходников. Поведение узлов отдельно не исследовалось.',
    );
    run.artifacts.write(
      '04-node-research',
      units.map(({ id }) => ({ id, stop: 'structure' })),
    );
    return { proposals: [], context };
  }
  phase(4, 'Инженер — описание узлов и исследование открытых вопросов', units.length);
  const studies = new Map<string, PoolResult<StudyResult>>();
  await runInLayers(studyLayers(units, ctx), async (layer) => {
    const results = await runPool(
      layer,
      run.config.concurrency,
      async (node) => {
        const start = Date.now();
        const result = await study(run, ctx, node);
        itemDone(address(node), Date.now() - start, result.stop);
        return result;
      },
      run.author.signal,
    );
    results.forEach((outcome, index) => {
      const id = layer[index].id;
      studies.set(id, outcome);
      if (outcome.ok && outcome.value.document && !outcome.value.limited)
        ctx.known.set(id, outcome.value.document);
    });
  });
  const collected = new Map<string, NodeHypothesis>();
  const progress = units.map(({ id }) => {
    const outcome = studies.get(id)!;
    if (!outcome.ok) {
      run.failures.push('node: ' + id);
      return { id, stop: 'failed' };
    }
    const { document, proposals, iterations, stop, limited } = outcome.value;
    const { contextChars, contextLimited } = outcome.value;
    if (contextChars !== undefined) {
      context.prepared++;
      context.chars += contextChars;
      context.maxChars = Math.max(context.maxChars, contextChars);
      if (contextLimited) context.incomplete++;
    }
    if (document) graph.documentation.push(document);
    for (const proposal of proposals)
      if (!collected.has(proposal.id)) collected.set(proposal.id, proposal);
    if (['budget', 'no-source'].includes(stop) || limited) run.failures.push('node: ' + id);
    return {
      id,
      iterations,
      stop,
      limited,
      contextChars,
      contextLimited,
      questions: document?.questions,
    };
  });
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
  return { proposals: [...collected.values()], context };
}

export async function conductNodeGraph(run: RunContext): Promise<ConductorResult> {
  const usage = run.nodeMetrics!;
  usage.stage('architecture');
  const projectId = run.config.nodeOptions?.projectId ?? basename(run.being.rootDir);
  const sketch =
    !run.config.dryRun && canAfford(run.budget, 4)
      ? await sketchArchitecture(run).catch((error) => {
          if (isAbortError(error)) throw error;
          return undefined;
        })
      : undefined;
  usage.stage('structure');
  const original = await mapStructure(run);
  const result = buildNodeStructure(run, original, projectId);
  const limitations: string[] = [];
  const external = await loadProjects(run, projectId, result, limitations);
  let graph: NodeGraph = {
    version: 1,
    projectId,
    nodes: result.nodes,
    explicit: result.explicit,
    hypotheses: [],
    documentation: [],
    limitations,
  };
  const ctx = indexGraph(graph, result.snippets, result.usageLines);
  ctx.forwards = result.forwards;
  ctx.moduleSyntax = result.moduleSyntax;
  usage.stage('tests');
  separateTests(run, graph, ctx);
  const testFiles = ctx.tests!.testFiles;
  usage.stage('relations');
  const interactions = investigateRelations(
    result.nodes.filter((n) => n.external || !testFiles.has(n.relPath)),
    result.snippets,
    result.explicit,
    external,
  );
  graph.interfaces = interactions.interfaces;
  graph.hypotheses = interactions.hypotheses;
  graph.anomalies = [
    ...detectArithmeticAnomalies(run, graph, ctx),
    ...httpAnomalies(graph.hypotheses, ctx.byId),
  ];
  info(
    'Сигналов для проверки — ' +
      graph.anomalies.length +
      '. Подтверждение дефектов требует отдельного разбора.',
  );
  ctx.hypotheses = graph.hypotheses;
  ctx.module = moduleContext(run, graph, sketch);
  if (graph.nodes.some((n) => n.incomplete && !n.external))
    limitations.push(
      'Для части файлов структурный разбор неполон. Отсутствие найденных ссылок не означает отсутствия связи.',
    );
  if (graph.nodes.some((n) => n.external))
    limitations.push(
      'Внешние данные отражают состояние подключённых снимков и контрактов на момент генерации.',
    );
  const structural = run.config.structuralOnly;
  phase(
    3,
    structural ? 'Отбор узлов по структуре и связям' : 'Критик — проверка контекста взаимодействий',
  );
  if (!structural) usage.stage('review');
  const initial = structural
    ? { reviewed: graph.hypotheses, remaining: 0 }
    : await reviewHypotheses(run, graph.hypotheses, ctx, run.config.verifyClaimLimit);
  indexInteractions(ctx, initial.reviewed);
  usage.stage('selection');
  const { units, counts, decisions } = selectNodes(run, graph, ctx, original, result.moduleSyntax);
  const tests = {
    files: ctx.tests!.testFiles.size,
    nodes: graph.nodes.filter((n) => n.test).length,
    suites: ctx.tests!.suites,
    cases: ctx.tests!.cases,
    links: graph.testLinks?.length ?? 0,
    strong: graph.testLinks?.filter((link) => link.reliability === 'strong').length ?? 0,
  };
  const discovered = graph.nodes.length;
  run.artifacts.write('03-node-selection', Object.fromEntries(decisions));
  info(
    `Обнаружено узлов ${discovered}, ${structural ? 'для карточек' : 'для Инженера'} ${counts.primary}, контекст ${counts.context}, в составе других ${counts.aggregate}, исключено ${counts.excluded}. Тестов ${tests.cases}, связей ${tests.links}.`,
  );
  usage.stage(structural ? 'cards' : 'research');
  const { proposals, context } = await investigate(run, graph, ctx, units);
  let reviewed = initial.reviewed;
  if (!structural) {
    phase(5, 'Критик — дополнительные гипотезы и итоги проверки');
    usage.stage('followUpReview');
    const extra = await reviewHypotheses(run, proposals, ctx, initial.remaining);
    reviewed = [...reviewed, ...extra.reviewed];
  }
  publishHypotheses(run, graph, reviewed);
  usage.stage('projection');
  if (run.config.nodeOptions?.retainStructure === false) graph = compactGraph(graph, ctx);
  const { structure, representations } = projectPages(graph, ctx, original);
  usage.stage('summary');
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
  usage.stage('overview');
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
  if (!units.length) {
    limitations.push('Нет узлов для самостоятельного анализа. Сохранены структурные сведения.');
  } else if (!graph.documentation.length) {
    limitations.push('Автор не выбрал самостоятельных описаний. Доступны структурные сведения.');
    run.failures.push('node: нет описаний');
  }
  if (run.failures.length) limitations.push('Генерация выполнена частично.');
  if (run.config.dryRun) limitations.push('Пробная генерация без авторского анализа.');
  view.unknowns = [...new Set([...view.unknowns, ...limitations])];
  mainDocument += interactionSummary(graph);
  if (limitations.length)
    mainDocument += '\n\n## Границы исследования\n\n' + limitations.map((s) => '- ' + s).join('\n');
  usage.stage('publication');
  await saveSnapshot(
    run,
    'documentation',
    {
      values: {
        ...run.generation,
        mode: run.config.mode,
        dryRun: run.config.dryRun,
        structuralOnly: structural,
      },
      rules: run.generation.rulesVersion,
    },
    graph,
  );
  const output = await publish(run, structure, {
    nodeGraph: graph,
    representations,
    roots,
    enrichment,
    mainDocument,
    verification: { view, metrics, boundaries: [] },
  });
  const costs = usage.snapshot();
  run.artifacts.write('14-node-metrics', {
    discovered,
    counts,
    tests,
    context,
    structuralOnly: structural,
    ...costs,
  });
  info(
    `Узлов отправлено модели ${costs.llmNodes}, из кэша ${costs.cachedNodes}, неполный контекст ${context.incomplete}, повторов запросов ${costs.retries}.`,
  );
  return output;
}
