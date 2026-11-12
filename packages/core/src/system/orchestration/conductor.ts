import { architectFinalSpec, architectSketchSpec } from '../../authors/architect';
import {
  checkEvidence,
  describeOutcomes,
  notVerified,
  verifyOneClaim,
  type ClaimOutcome,
} from '../../authors/critic';
import { curriculumSpec } from '../../authors/curriculum';
import { engineerMergeSpec, engineerSpec, type UsedDeclaration } from '../../authors/engineer';
import { epistemologistSpec, type EpistemologistItem } from '../../authors/epistemologist';
import { methodologistSpec } from '../../authors/methodologist';
import { resolverSpec } from '../../authors/resolver';
import { synthesizeGroup, type SynthesisPart } from '../../authors/synthesist';
import { consult, consultOrFallback, consultProse, type AuthorContext } from '../../authors/types';
import { mainDocumentSpec } from '../../authors/writer';
import type { Config } from '../../config';
import { createDryProvider, createProvider } from '../../llm/provider';
import type {
  ArchitectView,
  Being,
  Claim,
  Component,
  DependencyGraph,
  EpistemicVerdict,
  FileNode,
  FileRepresentation,
  ResolvedQuestion,
  SynthesisNode,
  Topology,
} from '../../types';

import type { FileSource } from '@cognidoc/contracts';
import { FileStore, type FileReader } from '../being/fileStore';
import { beingOf, createFsFileSource, preloadReader } from '../being/fsFileSource';
import { buildSymbolIndex, type SymbolIndex } from '../being/symbolIndex';
import { computeClaimMetrics, describeMetrics, isEstablished } from '../claims';
import { DOCUMENTATION_FILE, pageRoute } from '../emit/documentation';
import { emitRepresentation } from '../emit/representation';
import { buildDependencyGraph } from '../graph/importGraph';
import { computeTopology, indexComponentsByFile } from '../graph/topology';
import { Budget } from '../io/budget';
import { Cache, RunArtifacts } from '../io/cache';
import {
  configureProgress,
  endPhases,
  info,
  itemDone,
  itemFailed,
  itemStarted,
  phase,
  setUnits,
  step,
  warn,
} from '../io/logger';
import { runAnatomist } from './anatomy';
import {
  canAfford,
  selectClaimsForVerification,
  shouldEscalate,
  type ClaimCandidate,
} from './convergence';
import { gatherMaterials } from './inquiry';
import { runRoleAnalyst } from './roles';
import { runPool, successes } from './scheduler';
import { runVocabulary } from './vocabulary';

/**
 * Дирижёр.
 *
 * Определяет, кто из авторов когда работает и что видит на входе. Сам он
 * не рассуждает ни о чём — все суждения принадлежат авторам, все факты
 * системным модулям, а он лишь соединяет одно с другим в правильном порядке.
 *
 * Порядок и есть главное, что он даёт. Инженер разбирает src/main.ts не раньше,
 * чем готовы представления package.json и src/core/scanner.ts, потому что
 * иначе про main.ts можно сказать только то, что видно из него самого.
 */

const EPISTEMOLOGIST_BATCH = 20;

/**
 * Веса фаз для общего процента. Это не измерение, а порядок величин: разбор
 * по файлам и свёртка групп стоят почти всего прогона, остальное — доли.
 * Индекс в массиве равен номеру фазы.
 *
 * Фаза 8 — словарь возможностей: один вызов на весь проект, но вход у него
 * большой (все отчёты), поэтому она тяжелее прежнего классификатора.
 */
const PHASE_WEIGHTS = [1, 2, 1, 40, 12, 14, 16, 5, 3, 18, 3, 10, 2, 4, 1];

export type ConductorResult = {
  documentPath: string;
  representationDir: string;
  view: ArchitectView;
  artifactsPath: string;
  usage: ReturnType<Budget['snapshot']>;
};

/**
 * Внешние реализации портов.
 *
 * Необязательны: без них ядро работает с диском, как прежде. Источник файлов
 * подменяется целиком — ядро не знает, что за ним стоит.
 */
export type ConductorPorts = {
  fileSource?: FileSource;
};

export async function conduct(
  rootDir: string,
  config: Config,
  ports: ConductorPorts = {},
): Promise<ConductorResult> {
  const budget = new Budget(config.tokenBudget);
  const provider = config.dryRun ? createDryProvider() : createProvider(config, budget);
  configureProgress(PHASE_WEIGHTS);

  // ── Фаза 0. Бытие ───────────────────────────────────────────────────────
  phase(0, 'Бытие: файловая структура');
  const fileSource =
    ports.fileSource ?? createFsFileSource(config.maxFileChars, config.chunkChars);
  const being = beingOf(
    await fileSource.scan(rootDir, { hardFileCharLimit: config.hardFileCharLimit }),
  );
  // Единственное ожидание источника: дальше системные модули читают из памяти.
  const store: FileReader = await preloadReader(fileSource, being);

  const cache = new Cache(being.rootDir, config.useCache);
  const artifacts = new RunArtifacts(being.rootDir);
  const ctx: AuthorContext = { config, provider, budget, cache, artifacts };

  info(`${being.files.length} файлов, пропущено ${being.skipped.length}`);
  artifacts.write('00-being', {
    rootDir: being.rootDir,
    files: being.files.map((file) => file.relPath),
    skipped: being.skipped,
  });

  if (being.files.length === 0) {
    throw new Error(`В ${being.rootDir} нечего разбирать: не найдено ни одного файла.`);
  }

  // ── Фаза 1. Архитектор: черновое представление по одной структуре ──────
  phase(1, 'Архитектор: гипотезы по структуре');
  const sketch = await consult(ctx, architectSketchSpec, {
    tree: being.tree,
    fileCount: being.files.length,
    skipped: being.skipped,
  });
  info(
    `«${sketch.projectName}»: ${sketch.hypotheses.length} гипотез, ` +
      `${sketch.unknowns.length} пробелов`,
  );
  artifacts.write('01-architect-sketch', sketch);

  // ── Фаза 2. Граф зависимостей: факт, а не суждение ─────────────────────
  phase(2, 'Граф зависимостей');
  const { graph, stats } = buildDependencyGraph(being, store);
  const topology = computeTopology(
    being.files.map((file) => file.id),
    graph,
  );
  const cycles = topology.components.filter((component) => component.fileIds.length > 1);

  info(
    `${stats.edges} рёбер из ${stats.filesParsed} файлов, ` +
      `${topology.components.length} компонент, ${topology.layers.length} слоёв, ` +
      `циклов: ${cycles.length}`,
  );
  if (stats.unresolvedRelative > 0) {
    step(`не разрешилось относительных путей: ${stats.unresolvedRelative}`);
  }

  const fileById = new Map(being.files.map((file) => [file.id, file]));
  const componentByFile = indexComponentsByFile(topology);

  artifacts.write('02-topology', {
    stats,
    layers: topology.layers.map((layer, index) => ({
      layer: index,
      components: layer.map((component) =>
        component.fileIds.map((id) => fileById.get(id)?.relPath),
      ),
    })),
    cycles: cycles.map((component) => component.fileIds.map((id) => fileById.get(id)?.relPath)),
  });

  // ── Фаза 3. Инженер: по слоям снизу вверх ──────────────────────────────
  const readable = (component: Component): boolean =>
    component.fileIds.some((id) => !fileById.get(id)?.isBinary);

  /**
   * Индекс идентификаторов строится здесь, а не в фазе 4, как было.
   *
   * Инженеру нужны объявления того, что он вызывает: без них он видит
   * `budget.record(...)` и не знает ни сигнатуры, ни файла — отсюда
   * и брались вопросы «что делает эта функция», хотя ответ лежал в коде.
   * Стоит это одного прохода по уже прочитанному из кэша FileStore.
   */
  const symbolIndex = buildSymbolIndex(being, store, {
    usageLimit: config.inquiryUsageLimit,
  });
  step(`индекс идентификаторов: ${symbolIndex.declarations.size} объявленных имён`);

  phase(3, 'Программист-инженер: разбор по слоям', topology.components.filter(readable).length);
  const representations = new Map<string, FileRepresentation>();

  for (const [layerIndex, layer] of topology.layers.entries()) {
    const analysable = layer.filter(readable);
    if (analysable.length === 0) continue;

    step(`слой ${layerIndex}: ${analysable.length} компонент параллельно`);

    const results = await runPool(analysable, config.concurrency, async (component) => {
      const what = componentLabel(component, fileById);
      itemStarted(what);
      const startedAt = Date.now();

      try {
        const representation = await analyseComponent(ctx, component, {
          being,
          store,
          graph,
          fileById,
          componentByFile,
          representations,
          index: symbolIndex,
        });
        itemDone(
          what,
          Date.now() - startedAt,
          `уверенность ${representation.confidence.toFixed(2)}`,
        );
        return representation;
      } catch (error) {
        itemFailed(what, error instanceof Error ? error.message : String(error));
        throw error;
      }
    });

    for (const representation of successes(results)) {
      representations.set(representation.componentId, representation);
    }

    const failed = results.filter((result) => !result.ok).length;
    if (failed > 0) {
      // Причина каждого провала уже напечатана строкой ✗ рядом с файлом.
      // Молчаливо потерянный файл выглядит в итоговом документе так же,
      // как файл, которого нет, — а это разные вещи.
      warn(
        `слой ${layerIndex}: не разобрано компонент — ${failed}. ` +
          `Эти файлы попадут в раздел «Файлы вне разбора» справочника.`,
      );
    }
  }

  info(`разобрано ${representations.size} из ${topology.components.length} компонент`);
  artifacts.write('03-representations', [...representations.values()]);

  if (representations.size === 0) {
    throw new Error('Ни одна компонента не разобрана — дальнейшие фазы бессмысленны.');
  }

  // ── Фаза 4. Разрешение вопросов ─────────────────────────────────────────
  //
  // Инженер разбирает снизу вверх и потому не может ответить ни на «где это
  // используется» (зависимые ещё не разобраны), ни на «что делает зависимость»
  // (он видел её назначение одной строкой). Оба ответа существуют — но только
  // теперь, когда разобрано всё. Материалы под каждый вопрос собирает код,
  // Разрешитель их объясняет.
  const withQuestions = [...representations.values()].filter(
    (representation) => representation.openQuestions.length > 0,
  );
  const questionCount = withQuestions.reduce(
    (sum, representation) => sum + representation.openQuestions.length,
    0,
  );

  phase(4, 'Разрешитель: вопросы, оставшиеся после разбора', withQuestions.length);
  info(`вопросов без ответа: ${questionCount} у ${withQuestions.length} компонент`);

  const fileByPath = new Map(being.files.map((file) => [file.relPath, file]));

  if (withQuestions.length > 0 && canAfford(budget, withQuestions.length)) {
    const resolutionResults = await runPool(withQuestions, config.concurrency, (representation) =>
      resolveQuestions(ctx, representation, {
        topology,
        graph,
        fileById,
        fileByPath,
        componentByFile,
        representations,
        store,
        being,
        index: symbolIndex,
      }),
    );

    let answered = 0;
    let boundaries = 0;

    for (const resolution of successes(resolutionResults)) {
      const representation = representations.get(resolution.componentId);
      if (!representation) continue;

      representation.resolved = resolution.answers;
      // Вопрос, ставший ответом или границей, вопросом больше не является:
      // на страницу представления не должно попасть ни одного.
      representation.openQuestions = [];

      answered += resolution.answers.filter((item) => item.answered).length;
      boundaries += resolution.answers.filter((item) => !item.answered).length;
    }

    info(`разобрано вопросов: ${answered}, объявлено границей разбора: ${boundaries}`);
    artifacts.write('04-resolution', successes(resolutionResults));
  } else if (withQuestions.length > 0) {
    warn(
      'бюджета на разрешение вопросов не хватило — на страницах останутся ' +
        'вопросы вместо объяснений',
    );
  }

  // ── Фаза 5. Анатом: верхнеуровневые сущности файлов ────────────────────
  //
  // Идёт после разрешения вопросов намеренно: Анатому отдаётся не только
  // исходник, но и то, что выяснилось по связям. Описание сущности, смысл
  // которой виден только из её вызывающих, иначе упиралось бы в границу файла.
  phase(5, 'Анатом: сущности файлов', representations.size);
  const anatomy = await runAnatomist(ctx, { representations, being, store, graph, fileById });
  info(
    `сущностей принято: ${anatomy.accepted}, отброшено проверкой: ${anatomy.rejected}` +
      (anatomy.rejected > 0 ? ' — ссылки на строки не подтвердились' : ''),
  );
  artifacts.write(
    '05-anatomy',
    [...representations.values()].map((item) => ({
      relPaths: item.relPaths,
      nodes: item.nodes ?? [],
    })),
  );

  // ── Фаза 6. Эпистемолог: что первично, а что следствие ─────────────────
  phase(6, 'Философ-эпистемолог: первичное и вторичное');
  const verdicts = await runEpistemologist(ctx, {
    representations,
    topology,
    graph,
    fileById,
    componentByFile,
  });
  info(`вынесено вердиктов: ${verdicts.size}`);
  artifacts.write('06-epistemic', [...verdicts.values()]);

  // ── Фаза 7. Словарь возможностей: черновик и уточнение ────────────────
  //
  // Идёт до Аналитика роли намеренно: тот выбирает имя возможности из
  // закрытого перечня, а не придумывает своё. Уточнение строится по отчётам
  // Инженера — они к этому моменту готовы, — и делает это одним вызовом,
  // поэтому в одном контексте видит все сто двадцать восемь назначений сразу.
  // Теги же писались по одному файлу за вызов, и в проекте набралось 640
  // различных написаний, из которых больше половины встречались один раз.
  phase(7, 'Словарь возможностей: черновик и уточнение');
  const vocabulary = await runVocabulary(ctx, { sketch, representations });
  artifacts.write('07-vocabulary', vocabulary);

  // ── Фаза 8. Аналитик роли: роль узлов и файла в системе ────────────────
  //
  // Идёт после Эпистемолога: ему нужен вердикт с presupposes, иначе раздел
  // «что предполагается знать» объяснять было бы нечем. Материал — места
  // использования узлов из индекса идентификаторов, отфильтрованные по графу.
  const withNodes = [...representations.values()].filter(
    (item) => (item.nodes ?? []).length > 0,
  ).length;
  phase(8, 'Аналитик роли: роль сущностей и файла', withNodes);
  const roles = await runRoleAnalyst(ctx, {
    representations,
    verdicts,
    index: symbolIndex,
    being,
    graph,
    fileById,
    usageLimit: config.inquiryUsageLimit,
    vocabulary,
  });
  const assigned = [...representations.values()]
    .flatMap((item) => item.nodes ?? [])
    .filter((node) => (node.capabilities ?? []).length > 0).length;
  info(
    `описано сущностей: ${roles.described}, из них с метками: ${roles.tagged}, ` +
      `с возможностью: ${assigned}`,
  );
  artifacts.write(
    '08-roles',
    [...representations.values()].map((item) => ({
      relPaths: item.relPaths,
      nodes: (item.nodes ?? []).map((node) => ({
        name: node.name,
        tags: node.tags ?? [],
        capabilities: node.capabilities ?? [],
      })),
    })),
  );

  // ── Фаза 9. Синтетик: свёртка по возможностям ─────────────────────────
  //
  // Листья — не файлы, а отчёты тех частей, в которых есть узлы этой
  // возможности. Один файл может принести свои отчёты сразу в несколько
  // возможностей — именно этого и не хватало файловой навигации.
  //
  // Если в возможность попала одна часть — свёртки не будет вовсе, отчёт
  // части и станет описанием. Поэтому число вызовов здесь меньше, чем
  // прежде: у большинства возможностей источник в проекте не один.
  const vocabularyWeight = vocabulary.length;
  phase(9, 'Аналитик-синтетик: свёртка возможностей', vocabularyWeight);

  const rootResults = await runPool(vocabulary, config.concurrency, (capability) => {
    const leaves: SynthesisPart[] = [...representations.values()]
      .filter((representation) =>
        (representation.nodes ?? []).some((node) =>
          (node.capabilities ?? []).includes(capability.name),
        ),
      )
      .sort(
        (a, b) =>
          (verdicts.get(b.componentId)?.primacy ?? 0) - (verdicts.get(a.componentId)?.primacy ?? 0),
      )
      .map((representation) => ({
        title: representation.title || representation.relPaths.join(', '),
        summary: representation.purpose,
        keyPoints: [
          ...representation.responsibilities,
          ...representation.claims.map((claim) => claim.statement),
        ],
        constraints: [],
        coveredPaths: representation.relPaths,
      }));

    return synthesizeGroup(
      ctx,
      capability.name,
      leaves,
      config.synthesisCharBudget,
      config.synthesisTolerance,
    );
  });

  const roots: SynthesisNode[] = successes(rootResults);
  info(`корней синтеза: ${roots.length}`);
  artifacts.write('07-synthesis', roots);

  // ── Фаза 10. Архитектор: сверка гипотез с отчётами ──────────────────────
  phase(10, 'Архитектор: пересмотр представления');
  const technologies = [...new Set([...graph.externals.values()].flat())].sort();

  const view = await consult(ctx, architectFinalSpec, {
    sketch,
    roots,
    technologies,
    layerSummary: topology.layers.slice(0, 8).map((layer, index) => ({
      layer: index,
      paths: layer.flatMap((component) =>
        component.fileIds.map((id) => fileById.get(id)?.relPath ?? id),
      ),
    })),
    cycles: cycles.map((component) =>
      component.fileIds.map((id) => fileById.get(id)?.relPath ?? id),
    ),
  });
  info(`подтверждено ${view.confirmed.length}, опровергнуто ${view.refuted.length}`);
  artifacts.write('08-architect-view', view);

  // ── Фаза 11. Критик: проверка утверждений против кода ───────────────────
  phase(11, 'Критик: проверка утверждений');

  // Утверждения берутся у Инженера: он единственный, кто видел код
  // с нумерацией строк, и потому единственный, кто может на них ссылаться.
  const candidates: ClaimCandidate[] = [...representations.values()].flatMap((representation) =>
    representation.claims.map((claim) => ({
      claim,
      componentId: representation.componentId,
      relPaths: representation.relPaths,
      primacy: verdicts.get(representation.componentId)?.primacy ?? 0.5,
    })),
  );

  const outcomes = await verifyAllClaims(ctx, { candidates, being, store });

  // Вердикт проставляется в сам объект утверждения. Это те же объекты, что
  // лежат в representations, поэтому статус доходит до страниц и до Писателя
  // сам, а не отдельным списком, который легко рассинхронизировать с фактами.
  for (const { claim, verdict } of outcomes) claim.verdict = verdict;

  const allClaims: Claim[] = candidates.map((candidate) => candidate.claim);
  const metrics = computeClaimMetrics(allClaims);
  for (const line of describeMetrics(metrics)) info(line);

  artifacts.write('09-verification', describeOutcomes(outcomes));
  artifacts.write('09-metrics', metrics);

  // В представление Архитектора идёт только установленное: всё остальное
  // живёт в самих утверждениях со своим статусом и попадёт на страницы отдельно.
  const verifiedView: ArchitectView = { ...view, claims: allClaims.filter(isEstablished) };

  // ── Фаза 12. Методолог: порядок изучения ───────────────────────────────
  phase(12, 'Методолог: порядок изучения проекта');
  const foundations = [...representations.values()]
    .map((representation) => ({
      relPaths: representation.relPaths,
      kind: verdicts.get(representation.componentId)?.kind ?? 'mechanism',
      primacy: verdicts.get(representation.componentId)?.primacy ?? 0.5,
      purpose: representation.purpose,
    }))
    .sort((a, b) => b.primacy - a.primacy)
    .slice(0, 15);

  const curriculum = await consult(ctx, curriculumSpec, {
    projectName: view.projectName,
    purpose: view.purpose,
    roots,
    foundations,
    layerCount: topology.layers.length,
    cycles: cycles.map((component) =>
      component.fileIds.map((id) => fileById.get(id)?.relPath ?? id),
    ),
    unknowns: view.unknowns,
  });
  info(`разделов в плане изучения: ${curriculum.sections.length}, вход: ${curriculum.entryPoint}`);
  artifacts.write('10-curriculum', curriculum);

  // ── Фаза 13. Писатель: главный документ ────────────────────────────────
  phase(13, 'Технический писатель: главный документ');
  const documentedPaths = [...representations.values()].flatMap(
    (representation) => representation.relPaths,
  );

  const mainDocument = await consultProse(ctx, mainDocumentSpec, {
    view: verifiedView,
    curriculum,
    roots,
    verifiedClaims: verifiedView.claims,
    metrics,
    // Ссылки ведут не на соседние файлы, а на маршруты веб-приложения:
    // документация больше не лежит страницами на диске.
    detailLinks: documentedPaths.sort().map((relPath) => ({
      relPath,
      link: pageRoute(relPath),
    })),
    tree: being.tree,
    stats: {
      files: being.files.length,
      components: topology.components.length,
      cycles: cycles.length,
      layers: topology.layers.length,
      claimsVerified: metrics.asEstablishedFact,
    },
  });

  // ── Фаза 14. Запись представления ──────────────────────────────────────
  phase(14, 'Запись представления на диск');
  const emitted = emitRepresentation({
    being,
    topology,
    graph,
    representations,
    verdicts,
    capabilities: vocabulary,
    metrics,
    synthesis: roots,
    mainDocument,
    projectName: view.projectName,
    purpose: view.purpose,
  });

  info(
    `${emitted.pages} частей в ${emitted.groups} категориях — ` +
      `${emitted.updated ? 'обновлено' : 'создано'} ${DOCUMENTATION_FILE}`,
  );

  endPhases();

  return {
    documentPath: emitted.documentPath,
    representationDir: emitted.rootDir,
    view: verifiedView,
    artifactsPath: artifacts.path,
    usage: budget.snapshot(),
  };
}

/** Чем компонента называется в строке прогресса. Для цикла — все её файлы. */
function componentLabel(component: Component, fileById: Map<string, FileNode>): string {
  const paths = component.fileIds.map((id) => fileById.get(id)?.relPath ?? id);
  return paths.length > 1 ? `${paths.join(' + ')} (цикл)` : (paths[0] ?? component.id);
}

// ─────────────────────────────────────────────────────────── фаза 3, деталь ──

type AnalysisDeps = {
  being: Being;
  store: FileReader;
  graph: DependencyGraph;
  fileById: Map<string, FileNode>;
  componentByFile: Map<string, Component>;
  representations: Map<string, FileRepresentation>;
  index: SymbolIndex;
};

/** Сколько объявлений зависимостей показывать Инженеру: контекст, а не справочник. */
const USED_DECLARATIONS_LIMIT = 24;

/**
 * Что объявлено в файлах, которые разбираемый код импортирует.
 *
 * Добывается кодом: индекс уже знает имена и строки объявлений, граф — кто кого
 * импортирует. Отсюда Инженер получает сигнатуру вызываемого вместо догадки
 * о ней, и вопросов «что делает эта функция» становится меньше ещё до того,
 * как их придётся разрешать отдельной фазой.
 *
 * Отбор намеренный: сначала то, что объявлено в прямых зависимостях, затем —
 * остальное объявленное, что встретилось в коде. Порядок задан графом,
 * а не алфавитом.
 */
function declarationsUsedBy(
  nodes: FileNode[],
  deps: AnalysisDeps,
  limit: number,
): UsedDeclaration[] {
  const ownIds = new Set(nodes.map((node) => node.id));

  const directTargets = new Set<string>();
  for (const node of nodes) {
    for (const targetId of deps.graph.dependencies.get(node.id) ?? []) {
      if (!ownIds.has(targetId)) directTargets.add(targetId);
    }
  }

  const result: UsedDeclaration[] = [];
  const seen = new Set<string>();

  for (const targetId of directTargets) {
    const file = deps.fileById.get(targetId);
    if (!file || file.isBinary) continue;

    const loaded = deps.store.load(file);
    if (!loaded) continue;

    const lines = loaded.content.split('\n');

    for (const [name, declarations] of deps.index.declarations) {
      if (result.length >= limit) return result;

      const here = declarations.find((item) => item.relPath === file.relPath);
      if (!here || seen.has(`${file.relPath}:${here.line}:${name}`)) continue;

      seen.add(`${file.relPath}:${here.line}:${name}`);
      result.push({
        name,
        kind: kindOfDeclaration(here.text),
        relPath: here.relPath,
        fromLine: here.line,
        toLine: here.line,
        declaration: (lines[here.line - 1] ?? here.text).trim().slice(0, 160),
      });
    }
  }

  return result;
}

/** Вид объявления по строке: словарь нужен для чтения, не для логики. */
function kindOfDeclaration(text: string): string {
  const trimmed = text.trim();

  if (/^(export\s+)?(default\s+)?(abstract\s+)?(async\s+)?function\b/.test(trimmed))
    return 'функция';
  if (/^(export\s+)?(default\s+)?(abstract\s+)?class\b/.test(trimmed)) return 'класс';
  if (/^(export\s+)?(interface|type)\b/.test(trimmed)) return 'тип';
  if (/^(export\s+)?(const|let|var)\b/.test(trimmed)) return 'значение';
  if (/^\s*(def|func|fn)\b/.test(trimmed)) return 'функция';

  return 'объявление';
}

async function analyseComponent(
  ctx: AuthorContext,
  component: Component,
  deps: AnalysisDeps,
): Promise<FileRepresentation> {
  const nodes = component.fileIds
    .map((id) => deps.fileById.get(id))
    .filter((node): node is FileNode => node !== undefined && !node.isBinary);

  const relPaths = nodes.map((node) => node.relPath);

  // Контекст зависимостей: то, что уже разобрано, и только оно.
  // Порядок слоёв гарантирует, что нужное к этому моменту готово.
  const dependencySummaries: { relPath: string; purpose: string }[] = [];
  const seenComponents = new Set([component.id]);

  for (const node of nodes) {
    for (const dependencyId of deps.graph.dependencies.get(node.id) ?? []) {
      const dependencyComponent = deps.componentByFile.get(dependencyId);
      if (!dependencyComponent || seenComponents.has(dependencyComponent.id)) continue;
      seenComponents.add(dependencyComponent.id);

      const representation = deps.representations.get(dependencyComponent.id);
      if (!representation) continue;

      dependencySummaries.push({
        relPath: representation.relPaths.join(', '),
        purpose: representation.purpose,
      });
    }
  }

  const externals = [...new Set(nodes.flatMap((node) => deps.graph.externals.get(node.id) ?? []))];

  const usedDeclarations = declarationsUsedBy(nodes, deps, USED_DECLARATIONS_LIMIT);

  // Куски: один файл целиком — один кусок, что и происходит в большинстве случаев.
  const pieces: { label: string; text: string }[] = [];
  for (const node of nodes) {
    const loaded = deps.store.load(node);
    if (!loaded) continue;

    const chunks = deps.store.chunk(loaded);
    for (const chunk of chunks) {
      pieces.push({
        label:
          chunks.length > 1
            ? `${node.relPath} (часть ${chunk.index + 1} из ${chunk.total}, строки ${chunk.fromLine}-${chunk.toLine})`
            : node.relPath,
        text: `=== ${node.relPath} ===\n${FileStore.withLineNumbers(chunk.text, chunk.fromLine)}`,
      });
    }
  }

  if (pieces.length === 0) {
    throw new Error(`Компонента ${relPaths.join(', ')} не содержит читаемого текста`);
  }

  const base = {
    relPaths,
    isCycle: component.isCycle,
    dependencies: dependencySummaries,
    usedDeclarations,
    externals,
  };

  const runEngineer = async (
    guidingQuestions: string[],
  ): Promise<Omit<FileRepresentation, 'componentId' | 'relPaths'>> => {
    // Всё влезает разом — один заход. Так почти всегда.
    if (pieces.length === 1) {
      return consult(ctx, engineerSpec, {
        ...base,
        source: pieces[0]!.text,
        guidingQuestions,
      });
    }

    // Не влезло: разбираем по кускам и сводим отдельным заходом.
    const partResults = await runPool(pieces, ctx.config.concurrency, (piece) =>
      consult(ctx, engineerSpec, {
        ...base,
        source: piece.text,
        chunkNote: `Это часть большого файла: ${piece.label}. Суди только о ней.`,
        guidingQuestions,
      }),
    );

    const parts = successes(partResults);
    if (parts.length === 0) throw new Error(`Ни одна часть ${relPaths.join(', ')} не разобрана`);
    if (parts.length === 1) return parts[0]!;

    return consult(ctx, engineerMergeSpec, { relPath: relPaths.join(', '), parts });
  };

  let result = await runEngineer([]);
  let escalated = false;

  // Эскалация к Методологу: только если инженер сам признал, что не понял.
  const primary = nodes[0];
  if (primary) {
    const decision = shouldEscalate(ctx.config, primary, result, false);

    if (decision.escalate) {
      const loaded = deps.store.load(primary);
      const head = loaded
        ? FileStore.withLineNumbers(loaded.content.split('\n').slice(0, 80).join('\n'))
        : '';

      step(`Методолог вызван для ${primary.relPath}: ${decision.reason}`);

      const guidance = await consultOrFallback(
        ctx,
        methodologistSpec,
        {
          relPath: primary.relPath,
          ext: primary.ext,
          head,
          lineCount: loaded?.lineCount ?? 0,
          externals,
          reason: decision.reason,
          previousQuestions: result.openQuestions.map((item) => item.question),
        },
        { questions: [], startWith: '', reason: '' },
      );

      if (guidance.questions.length > 0) {
        const second = await runEngineer(guidance.questions);
        // Второй заход принимаем, только если он и правда лучше первого.
        if (second.confidence >= result.confidence) result = second;
        escalated = true;
      }
    }
  }

  return {
    componentId: component.id,
    relPaths,
    ...result,
    escalated,
  };
}

// ─────────────────────────────────────────────────────────── фаза 4, деталь ──

type ResolutionDeps = {
  topology: Topology;
  graph: DependencyGraph;
  fileById: Map<string, FileNode>;
  fileByPath: Map<string, FileNode>;
  componentByFile: Map<string, Component>;
  representations: Map<string, FileRepresentation>;
  store: FileReader;
  being: Being;
  index: ReturnType<typeof buildSymbolIndex>;
};

export type Resolution = {
  componentId: string;
  relPaths: string[];
  answers: ResolvedQuestion[];
};

/**
 * Вопросы одного файла разом.
 *
 * Разом — потому что материалы у вопросов одного файла в основном общие:
 * те же зависимости, тот же код, те же соседи. Отдельный вызов на вопрос
 * платил бы за одно и то же по три раза.
 */
async function resolveQuestions(
  ctx: AuthorContext,
  representation: FileRepresentation,
  deps: ResolutionDeps,
): Promise<Resolution> {
  const what = representation.relPaths.join(', ');
  itemStarted(what);
  const startedAt = Date.now();

  const component = deps.topology.components.find(
    (candidate) => candidate.id === representation.componentId,
  );

  /**
   * Вопросы с кандидатами, проверенными по проекту.
   *
   * Выдуманный путь отбрасывается здесь же, как и любая ссылка на код:
   * с ним Разрешитель пошёл бы читать несуществующий файл и вернулся
   * с выдуманным ответом. Остаются только имена, которые в Бытии есть.
   */
  const questions = representation.openQuestions
    .slice(0, ctx.config.resolveQuestionLimit)
    .map((item) => ({
      question: item.question,
      candidates: (item.candidates ?? []).filter(
        (candidate) => deps.fileByPath.has(candidate) || deps.index.declarations.has(candidate),
      ),
    }));
  const dropped = representation.openQuestions.length - questions.length;

  if (!component) {
    itemFailed(what, 'компонента потерялась между фазами');
    return {
      componentId: representation.componentId,
      relPaths: representation.relPaths,
      answers: [],
    };
  }

  const materials = gatherMaterials({
    component,
    representation,
    questions: questions.map((item) => item.question),
    /**
     * Кандидаты идут отдельно от текста вопроса: индекс материалов строится
     * по словам вопроса, а здесь — прямые адреса от того, кто эти вопросы
     * поставил. Слить их в строку значило бы снова искать вслепую.
     */
    suggested: questions.flatMap((item) => item.candidates ?? []),
    graph: deps.graph,
    fileById: deps.fileById,
    fileByPath: deps.fileByPath,
    componentByFile: deps.componentByFile,
    representations: deps.representations,
    index: deps.index,
    store: deps.store,
    excerptLines: ctx.config.inquiryExcerptLines,
    usageLimit: ctx.config.inquiryUsageLimit,
  });

  // Код разбираемого файла: вопрос задан про него, и без него ответ
  // получится про соседей.
  const source = representation.relPaths
    .map((relPath) => {
      const node = deps.fileByPath.get(relPath);
      const loaded = node ? deps.store.load(node) : null;
      if (!loaded) return '';
      return `=== ${relPath} ===\n${FileStore.withLineNumbers(loaded.content)}`;
    })
    .filter(Boolean)
    .join('\n\n');

  const result = await consultOrFallback(
    ctx,
    resolverSpec,
    {
      relPaths: representation.relPaths,
      purpose: representation.purpose,
      questions: questions.map((item) => item.question),
      materials,
      source,
    },
    { answers: [] },
  );

  /**
   * Машинная проверка ссылок — та же, что у Критика.
   * Ответ, ссылающийся на несуществующие строки, объяснением быть не может:
   * либо строки выдуманы, либо ответ не про них. В обоих случаях он
   * понижается до границы разбора, а не попадает в документацию как факт.
   */
  const answers = result.answers.map((answer): ResolvedQuestion => {
    if (!answer.answered) return answer;

    const check = checkEvidence(
      { statement: answer.answer, confidence: 1, evidence: answer.evidence },
      deps.being,
      deps.store,
    );
    if (check.ok) return answer;

    step(`Разрешитель · ${what}: ссылка не подтвердилась (${check.reason})`);
    return {
      ...answer,
      answered: false,
      answer:
        `${answer.answer} (ответ не подтверждён: ${check.reason}, ` +
        `поэтому принят только как указание направления)`,
      evidence: [],
    };
  });

  // Вопросы за пределами лимита тоже надо закрыть: иначе они молча исчезнут.
  for (const item of representation.openQuestions.slice(questions.length)) {
    answers.push({
      question: item.question,
      answered: false,
      answer:
        `Вопрос не разбирался: на файл разбирается не больше ` +
        `${ctx.config.resolveQuestionLimit} вопросов за прогон.`,
      scope: 'project',
      evidence: [],
    });
  }

  const answered = answers.filter((answer) => answer.answered).length;
  itemDone(
    what,
    Date.now() - startedAt,
    `разобрано ${answered} из ${answers.length}` + (dropped > 0 ? `, вне лимита ${dropped}` : ''),
  );

  return {
    componentId: representation.componentId,
    relPaths: representation.relPaths,
    answers,
  };
}

// ─────────────────────────────────────────────────────────── фаза 5, деталь ──

async function runEpistemologist(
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

// ─────────────────────────────────────────────────────────── фаза 9, деталь ──

function describeUnknown(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Проверка утверждений: вердикт получает каждое, без исключений.
 *
 * Утверждение, оставшееся без вердикта, попало бы на страницу неотличимым
 * от проверенного. Поэтому размечаются и те, кого модель не видела вовсе:
 * не прошедшие машинную проверку, не попавшие в выборку и те, на кого
 * не хватило бюджета. Причина у них разная, следствие одно — фактом
 * такое утверждение не является.
 */
async function verifyAllClaims(
  ctx: AuthorContext,
  deps: { candidates: ClaimCandidate[]; being: Being; store: FileReader },
): Promise<ClaimOutcome[]> {
  const { candidates, being, store } = deps;

  const checked = candidates.map((candidate) => ({
    candidate,
    check: checkEvidence(candidate.claim, being, store),
  }));

  // Машинная проверка бесплатна и потому проходит по всем: это прямой замер
  // того, насколько модель склонна ссылаться на несуществующее.
  const byMachine: ClaimOutcome[] = checked.flatMap(({ candidate, check }) =>
    check.ok
      ? []
      : [
          {
            claim: candidate.claim,
            verdict: {
              status: check.status,
              reason: check.reason,
              checkedBy: 'machine' as const,
            },
          },
        ],
  );

  info(`ссылок на код: ${candidates.length}, машинную проверку не прошли: ${byMachine.length}`);

  const passed = checked.flatMap(({ candidate, check }) => (check.ok ? [candidate] : []));
  const selection = selectClaimsForVerification(
    passed,
    ctx.config.verifyClaimLimit,
    ctx.config.maxClaimsPerComponent,
  );

  if (selection.droppedByLimit > 0 || selection.droppedAsDuplicate > 0) {
    info(
      `на смысловую проверку отобрано ${selection.selected.length}: ` +
        `дублей отброшено ${selection.droppedAsDuplicate}, ` +
        `за пределами квоты осталось ${selection.droppedByLimit}`,
    );
  }

  const selected = new Set(selection.selected.map((candidate) => candidate.claim));
  const skipped = passed
    .filter((candidate) => !selected.has(candidate.claim))
    .map((candidate) =>
      notVerified(
        candidate.claim,
        `не отбиралось на смысловую проверку: не больше ${ctx.config.verifyClaimLimit} ` +
          `утверждений на прогон и ${ctx.config.maxClaimsPerComponent} на компоненту`,
      ),
    );

  if (!canAfford(ctx.budget, selection.selected.length)) {
    warn('бюджета на смысловую проверку не хватило — отобранные останутся непроверенными');
    return [
      ...byMachine,
      ...skipped,
      ...selection.selected.map((candidate) =>
        notVerified(candidate.claim, 'бюджет прогона исчерпан до смысловой проверки', 'critic'),
      ),
    ];
  }

  setUnits(selection.selected.length);
  const results = await runPool(selection.selected, ctx.config.concurrency, (candidate) =>
    verifyOneClaim(ctx, candidate.claim, being, store),
  );

  // verifyOneClaim не бросает, поэтому провал пула означал бы поломку самого
  // пула. Размечаем и его: молча потерянное утверждение хуже непроверенного.
  const bySense = results.map((result, index) =>
    result.ok
      ? result.value
      : notVerified(
          selection.selected[index]!.claim,
          `проверка не состоялась: ${describeUnknown(result.error)}`,
          'critic',
        ),
  );

  return [...byMachine, ...skipped, ...bySense];
}
