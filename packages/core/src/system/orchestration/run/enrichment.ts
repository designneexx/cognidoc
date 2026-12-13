import type {
  ArchitectSketch,
  Capability,
  EpistemicVerdict,
  FileRepresentation,
} from '../../../types';
import { nodeKey } from '../../emit/capabilities';
import { info, phase } from '../../io/logger';
import {
  contextsOf,
  discover,
  runAnatomist,
  type AnatomyRolesContext,
  type Discovered,
  type RolesPayload,
} from '../anatomy';
import { runEpistemologist } from '../epistemology';
import {
  layerIndexOf,
  orderByLayers,
  remember,
  runInLayers,
  withKnown,
  type RelationFacts,
} from '../layers';
import { applyRoles } from '../roles';
import { runVocabulary } from '../vocabulary';
import type { RunContext } from './context';
import type { ProjectStructure } from './structure';

type Representations = Map<string, FileRepresentation>;

/** Что фазы 5–8 добавляют к разбору: вердикты первичности и словарь возможностей. */
export type Enrichment = {
  verdicts: Map<string, EpistemicVerdict>;
  vocabulary: Capability[];
};

/**
 * Фазы 5–8: сущности файлов, первичность, словарь возможностей, роли.
 *
 * Объединение Анатома и Аналитика роли поменяло порядок, и это единственный
 * способ объединить их без потери контекста.
 *
 * Прежде: 5-сущности → 6-вердикты → 7-словарь → 8-роли. Роли шли последними,
 * потому что нуждались в вердикте и словаре. Но фазы 6 и 7 читают из
 * представлений только `purpose`, `responsibilities` и структуру — ни одной
 * сущности и ни одного описания. Значит их вход не зависит от фазы 5.
 *
 * Поэтому теперь: 5-материал (дерево, без модели) → 6 → 7 → 8-сущности
 * и роли одним вызовом. Вызовов на файл один вместо двух, а у автора те же
 * данные, что были у двух авторов по отдельности.
 */
export async function enrich(
  run: RunContext,
  structure: ProjectStructure,
  representations: Representations,
  sketch: ArchitectSketch,
): Promise<Enrichment> {
  if (run.config.mode === 'fast') {
    return { verdicts: await judgePrimacy(run, structure, representations), vocabulary: [] };
  }
  const discovered = findEntities(run, structure, representations);

  const verdicts = await judgePrimacy(run, structure, representations);

  phase(7, 'Словарь возможностей: черновик и уточнение');
  const vocabulary = await runVocabulary(run.author, { sketch, representations });
  run.artifacts.write('07-vocabulary', vocabulary);

  await assignRoles(run, structure, discovered, { verdicts, vocabulary });
  return { verdicts, vocabulary };
}

/**
 * Фаза 5: Анатом находит сущности, не спрашивая модель.
 *
 * Описание — дело фазы 8: оно идёт вместе с ролью, чтобы два текста об одной
 * сущности писались за один заход и не расходились.
 */
function findEntities(
  run: RunContext,
  structure: ProjectStructure,
  representations: Representations,
): Discovered[] {
  phase(5, 'Анатом: сущности файлов', representations.size);
  const discovered = discover(representations, {
    representations,
    being: run.being,
    store: run.store,
    graph: structure.graph,
    fileById: structure.fileById,
    syntax: run.syntax,
  });

  const total = discovered.reduce((sum, item) => sum + item.entities.length, 0);
  info(`найдено сущностей в коде: ${total}`);

  return discovered;
}

/** Фаза 6: Эпистемолог — что первично, а что следствие. */
async function judgePrimacy(
  run: RunContext,
  structure: ProjectStructure,
  representations: Representations,
): Promise<Map<string, EpistemicVerdict>> {
  phase(6, 'Философ-эпистемолог: первичное и вторичное');
  const { topology, graph, fileById, componentByFile } = structure;
  const verdicts = await runEpistemologist(run.author, {
    representations,
    topology,
    graph,
    fileById,
    componentByFile,
  });

  info(`вынесено вердиктов: ${verdicts.size}`);
  run.artifacts.write('06-epistemic', [...verdicts.values()]);

  return verdicts;
}

/**
 * Фаза 8: сущности и их роли одним вызовом.
 *
 * Контекст сущностей считается до обращения к модели: объединённый автор
 * получает связи вместе с сущностями, а не досчитывает их сам. После ответа
 * обе части применяются раздельно и своими проверками.
 *
 * Число работ — все представления, а не только те, где нашлись сущности:
 * вызов идёт по каждому, и представление без сущностей тоже засчитывается
 * («сущностей нет»). Иначе счётчик фазы обгоняет собственный итог — в журнале
 * это «128% фазы».
 */
async function assignRoles(
  run: RunContext,
  structure: ProjectStructure,
  discovered: Discovered[],
  enrichment: Enrichment,
): Promise<void> {
  phase(8, 'Анатом и Аналитик роли: сущности и их роль', discovered.length);

  const contexts = contextsOf(discovered, {
    index: structure.index,
    being: run.being,
    graph: structure.graph,
    usageLimit: run.config.inquiryUsageLimit,
  });

  const representations = representationsOf(discovered);
  const totals = await assignByLayers(
    run,
    structure,
    representations,
    discovered,
    contexts,
    enrichment,
  );

  /**
   * Контексты уже содержат `dependencies`/`dependents`, но до сих пор уходили
   * только в промпт. Без этой записи узлы оставались с пустыми массивами,
   * и документация публиковала пустые связи, хотя разбор их нашёл.
   */
  applyRelations(discovered, contexts);

  logRoles(representations, totals);
  run.artifacts.write(
    '05-anatomy',
    [...representations.values()].map((item) => ({
      relPaths: item.relPaths,
      nodes: item.nodes ?? [],
    })),
  );
  writeRoles(run, representations);
}

/** Итоги фазы: за серию слоёв их накапливается столько же, сколько за один прогон. */
type Totals = { accepted: number; rejected: number; described: number; tagged: number };

function representationsOf(discovered: Discovered[]): Representations {
  return new Map(
    discovered.map((item) => [item.representation.relPaths.join(','), item.representation]),
  );
}

/**
 * Слои топологии по очереди: зависимости объясняются раньше зависящих.
 *
 * Внутри слоя работы идут параллельно, но их результат становится виден
 * только после завершения всего слоя. Иначе `detail` одного узла опирался бы
 * на недоделанную работу соседа, зависящего от него самого.
 */
async function assignByLayers(
  run: RunContext,
  structure: ProjectStructure,
  representations: Representations,
  discovered: Discovered[],
  contexts: Map<string, AnatomyRolesContext>,
  enrichment: Enrichment,
): Promise<Totals> {
  const layerOf = layerIndexOf(structure.topology);
  const layers = orderByLayers(discovered, (item) => layerOf.get(item.representation.componentId));
  const known = new Map<string, RelationFacts>();
  const totals: Totals = { accepted: 0, rejected: 0, described: 0, tagged: 0 };

  await runInLayers(layers, (layer) =>
    assignLayer(run, structure, representations, layer, enrichment, contexts, known, totals),
  );

  return totals;
}

/** Один слой: вызов автора, применение ролей и пополнение книги знаний. */
async function assignLayer(
  run: RunContext,
  structure: ProjectStructure,
  representations: Representations,
  layer: Discovered[],
  enrichment: Enrichment,
  contexts: Map<string, AnatomyRolesContext>,
  known: Map<string, RelationFacts>,
  totals: Totals,
): Promise<void> {
  const anatomy = await runAnatomist(run.author, {
    // Весь список: по нему Анатом берёт назначение соседей по графу,
    // а не только тех, кто попал в текущий слой.
    representations,
    being: run.being,
    store: run.store,
    graph: structure.graph,
    fileById: structure.fileById,
    syntax: run.syntax,
    discovered: layer,
    presupposesOf: (representation) => {
      const verdict = enrichment.verdicts.get(representation.componentId);

      return { presupposes: verdict?.presupposes ?? [], placement: verdict?.reason ?? '' };
    },
    capabilities: enrichment.vocabulary.map((capability) => ({
      name: capability.name,
      rationale: capability.rationale,
    })),
    contexts: withKnown(contexts, known),
  });

  const applied = applyPayload(layer, anatomy.roles, enrichment.vocabulary);

  totals.accepted += anatomy.accepted;
  totals.rejected += anatomy.rejected;
  totals.described += applied.described;
  totals.tagged += applied.tagged;

  // Только после слоя: соседи по слою не видят ролей друг друга.
  remember(
    layer.flatMap((item) => item.representation.nodes ?? []),
    known,
  );
}

function logRoles(representations: Representations, totals: Totals): void {
  const assigned = [...representations.values()]
    .flatMap((item) => item.nodes ?? [])
    .filter((node) => (node.capabilities ?? []).length > 0).length;

  info(
    `сущностей принято: ${totals.accepted}, отброшено проверкой: ${totals.rejected}` +
      (totals.rejected > 0 ? ' — ссылки на строки не подтвердились' : ''),
  );
  info(
    `описано ролей: ${totals.described}, из них с метками: ${totals.tagged}, ` +
      `с возможностью: ${assigned}`,
  );
}

/**
 * Переносит найденные связи из контекстов в сами узлы.
 *
 * Ключ — `nodeKey` (путь, имя, строки), а не только имя: в цикле из нескольких
 * файлов `run` может стоять дважды, и связь по имени прилипла бы не к тому.
 */
export function applyRelations(
  discovered: Discovered[],
  contexts: Map<string, AnatomyRolesContext>,
): void {
  for (const item of discovered) {
    for (const node of item.representation.nodes ?? []) {
      const context = contexts.get(nodeKey(node));
      if (!context) continue;

      node.dependencies = context.dependencies;
      node.dependents = context.dependents;
    }
  }
}

/** Ролевая часть применяется к тому же ответу: повторного вызова нет. */
function applyPayload(
  discovered: Discovered[],
  payloads: Map<FileRepresentation, RolesPayload>,
  vocabulary: Capability[],
): { described: number; tagged: number } {
  let described = 0;
  let tagged = 0;

  for (const item of discovered) {
    const payload = payloads.get(item.representation);
    if (!payload) continue;

    const applied = applyRoles(
      new Map([[item.representation.relPaths.join(','), item.representation]]),
      vocabulary,
      payload,
    );
    described += applied.described;
    tagged += applied.tagged;
  }

  return { described, tagged };
}

function writeRoles(run: RunContext, representations: Representations): void {
  run.artifacts.write(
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
}
