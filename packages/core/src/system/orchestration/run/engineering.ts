import type { SearchProvider } from '@cognidoc/contracts';
import type { Component, FileRepresentation } from '../../../types';
import { info, itemDone, itemFailed, itemStarted, phase, step, warn } from '../../io/logger';
import { analyseComponent, type AnalysisDeps } from '../componentAnalysis';
import { runPool, successes } from '../scheduler';
import { saveSnapshot, type RunContext } from './context';
import { pathsOfComponent, type ProjectStructure } from './structure';

type Representations = Map<string, FileRepresentation>;

/** Сколько найденного поиском показывать Инженеру при уточнении. */
const REFINEMENT_HITS = 3;

/**
 * Фаза 3: Инженер разбирает компоненты по слоям снизу вверх.
 *
 * Порядок слоёв и есть смысл фазы: к разбору файла готовы представления
 * всего, от чего он зависит. Слой целиком разбирается параллельно.
 */
export async function analyseLayers(
  run: RunContext,
  structure: ProjectStructure,
): Promise<Representations> {
  const readable = (component: Component): boolean =>
    component.fileIds.some((id) => !structure.fileById.get(id)?.isBinary);
  const readableCount = structure.topology.components.filter(readable).length;
  phase(3, 'Программист-инженер: разбор по слоям', readableCount);

  const representations: Representations = new Map();
  for (const [layerIndex, layer] of structure.topology.layers.entries()) {
    await analyseLayer(run, analysisDeps(run, structure, representations), {
      layerIndex,
      analysable: layer.filter(readable),
    });
  }

  /**
   * Сводка фазы: успехи против **читаемых** компонент, а не против всех.
   *
   * Прежде здесь стояло «365 из 366 компонент» — в знаменателе были и бинарные
   * файлы, и это читалось как зависший счётчик. На деле счётчик фазы дошёл
   * до конца, а одна компонента не разобралась; так и написано.
   */
  const failed = readableCount - representations.size;
  info(
    `разобрано ${representations.size} из ${readableCount} читаемых компонент` +
      (failed > 0 ? `; не удалось: ${failed}` : ''),
  );
  run.artifacts.write('03-representations', [...representations.values()]);
  await saveRepresentationsSnapshot(run, structure, representations);

  if (representations.size === 0) {
    throw new Error('Ни одна компонента не разобрана — дальнейшие фазы бессмысленны.');
  }
  return representations;
}

async function analyseLayer(
  run: RunContext,
  deps: AnalysisDeps,
  layer: { layerIndex: number; analysable: Component[] },
): Promise<void> {
  if (layer.analysable.length === 0) return;
  step(`слой ${layer.layerIndex}: ${layer.analysable.length} компонент параллельно`);

  const results = await runPool(layer.analysable, run.config.concurrency, (component) =>
    analyseTracked(run, component, deps),
  );
  for (const representation of successes(results)) {
    deps.representations.set(representation.componentId, representation);
  }

  // Причина каждого провала уже напечатана строкой ✗ рядом с файлом. Молча
  // потерянный файл выглядит в документе так же, как файл, которого нет.
  const failed = results.filter((result) => !result.ok).length;
  if (failed > 0) {
    warn(
      `слой ${layer.layerIndex}: не разобрано компонент — ${failed}. ` +
        `Эти файлы попадут в раздел «Файлы вне разбора» справочника.`,
    );
  }
}

/** Разбор одной компоненты со строкой прогресса: начало, итог или причина провала. */
async function analyseTracked(
  run: RunContext,
  component: Component,
  deps: AnalysisDeps,
): Promise<FileRepresentation> {
  const what = componentLabel(component, deps);
  itemStarted(what);
  const startedAt = Date.now();

  try {
    const representation = await analyseComponent(run.author, component, deps);
    itemDone(what, Date.now() - startedAt, `уверенность ${representation.confidence.toFixed(2)}`);
    return representation;
  } catch (error) {
    itemFailed(what, error instanceof Error ? error.message : String(error));
    throw error;
  }
}

/** Чем компонента называется в строке прогресса. Для цикла — все её файлы. */
function componentLabel(component: Component, deps: AnalysisDeps): string {
  const paths = pathsOfComponent(component, deps.fileById);
  return paths.length > 1 ? `${paths.join(' + ')} (цикл)` : (paths[0] ?? component.id);
}

function analysisDeps(
  run: RunContext,
  structure: ProjectStructure,
  representations: Representations,
): AnalysisDeps {
  return {
    being: run.being,
    store: run.store,
    graph: structure.graph,
    fileById: structure.fileById,
    componentByFile: structure.componentByFile,
    representations,
    index: structure.index,
  };
}

async function saveRepresentationsSnapshot(
  run: RunContext,
  structure: ProjectStructure,
  representations: Representations,
): Promise<void> {
  const values = {
    topology: structure.topology.components.map((component) => component.id),
    dependencies: [...structure.graph.dependencies.entries()].map(
      ([from, targets]) => `${from}:${[...targets].sort().join(',')}`,
    ),
  };

  await saveSnapshot(
    run,
    'representations',
    { values, rules: 'engineer.v1' },
    {
      representations: [...representations.values()],
    },
  );
}

/**
 * Фаза 3.5: уточнение через поиск, пока остаются открытые вопросы.
 *
 * Итераций не больше `engineerIterationLimit`, и круг обрывается раньше,
 * если ни одна компонента не уточнилась: повторять тот же поиск бесполезно.
 */
export async function refineWithSearch(
  run: RunContext,
  structure: ProjectStructure,
  representations: Representations,
): Promise<void> {
  const search = run.ports.search;
  const limit = run.config.engineerIterationLimit;

  /**
   * Уточнение идёт между фазами 3 и 4 и до сих пор не печатало ничего, кроме
   * `step` под `-v`. На тёплом кэше вызовы мгновенные, но консоль молчит —
   * и прогон выглядит зависшим сразу после сводки о компонентах. Печатаем
   * начало и каждую итерацию обычным `info`.
   */
  if (limit <= 1) return;

  const waiting = [...representations.values()].filter((item) => item.openQuestions.length > 0);

  if (waiting.length === 0) return;
  if (!search) {
    info(`уточнение через поиск недоступно: ${waiting.length} компонент с открытыми вопросами`);
    return;
  }

  info(`уточнение через поиск: ${waiting.length} компонент с открытыми вопросами`);

  for (let iteration = 1; iteration < limit; iteration += 1) {
    const pending = [...representations.values()].filter((item) => item.openQuestions.length > 0);
    if (pending.length === 0) return;

    info(`Итерация ${iteration + 1}: уточнение ${pending.length} компонент с открытыми вопросами`);
    const deps = analysisDeps(run, structure, representations);
    const refined = await refineRound(run, { structure, deps, search }, pending);

    info(`Итерация ${iteration + 1}: уточнено ${refined} компонент`);
    if (refined === 0) return;
  }
}

type RefinementTools = { structure: ProjectStructure; deps: AnalysisDeps; search: SearchProvider };

/** Компоненты уточняются по одной: каждая следующая видит уже уточнённые. */
async function refineRound(
  run: RunContext,
  tools: RefinementTools,
  pending: FileRepresentation[],
): Promise<number> {
  const roundRepresentations = new Map(tools.deps.representations);
  const results = await runPool(pending, run.config.concurrency, async (representation, index) => {
    const label = representation.relPaths.join(', ');
    info(`Уточнение ${index + 1}/${pending.length}: ${label}`);
    const refined = await refineOne(
      run,
      {
        ...tools,
        deps: { ...tools.deps, representations: roundRepresentations },
      },
      representation,
    );
    info(`Уточнение ${index + 1}/${pending.length}: ${refined ? 'готово' : 'пропущено'} — ${label}`);
    return refined;
  });

  const refined = successes(results).filter(
    (representation): representation is FileRepresentation => representation !== undefined,
  );
  for (const representation of refined) {
    tools.deps.representations.set(representation.componentId, representation);
  }

  return refined.length;
}

/** Ошибка уточнения одной компоненты не должна ронять весь прогон. */
async function refineOne(
  run: RunContext,
  tools: RefinementTools,
  representation: FileRepresentation,
): Promise<FileRepresentation | undefined> {
  try {
    const context = await searchContext(tools.search, representation);
    const component = componentOf(tools.structure, representation);
    if (!context || !component) return undefined;

    return await analyseComponent(run.author, component, tools.deps, context);
  } catch (error) {
    warn(
      `Не удалось уточнить ${representation.relPaths.join(', ')}: ` +
        `${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
}

/** Найденное поиском одной строкой с указанием источника; ничего — `undefined`. */
async function searchContext(
  search: SearchProvider,
  representation: FileRepresentation,
): Promise<string | undefined> {
  const hits = await search.search({
    reason: 'engineer-refinement',
    componentFiles: representation.relPaths,
    componentPurpose: representation.purpose,
    questions: representation.openQuestions.map((item) => item.question),
    limit: REFINEMENT_HITS,
  });
  if (hits.length === 0) return undefined;

  return hits.map((hit) => `[${hit.source}]: ${hit.text}`).join('\n\n');
}

function componentOf(
  structure: ProjectStructure,
  representation: FileRepresentation,
): Component | undefined {
  return structure.topology.components.find((component) =>
    component.fileIds.some((id) =>
      representation.relPaths.includes(structure.fileById.get(id)?.relPath ?? ''),
    ),
  );
}
