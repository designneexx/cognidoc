import type {
  ArchitectSketch,
  Capability,
  EpistemicVerdict,
  FileRepresentation,
} from '../../../types';
import { info, phase } from '../../io/logger';
import { contextsOf, discover, runAnatomist, type Discovered, type RolesPayload } from '../anatomy';
import { runEpistemologist } from '../epistemology';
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

  const representations = new Map(
    discovered.map((item) => [item.representation.relPaths.join(','), item.representation]),
  );

  const anatomy = await runAnatomist(run.author, {
    representations,
    being: run.being,
    store: run.store,
    graph: structure.graph,
    fileById: structure.fileById,
    syntax: run.syntax,
    discovered,
    presupposesOf: (representation) => {
      const verdict = enrichment.verdicts.get(representation.componentId);

      return {
        presupposes: verdict?.presupposes ?? [],
        placement: verdict?.reason ?? '',
      };
    },
    capabilities: enrichment.vocabulary.map((capability) => ({
      name: capability.name,
      rationale: capability.rationale,
    })),
    contexts,
  });

  const roles = applyPayload(discovered, anatomy.roles, enrichment.vocabulary);
  const assigned = [...representations.values()]
    .flatMap((item) => item.nodes ?? [])
    .filter((node) => (node.capabilities ?? []).length > 0).length;

  info(
    `сущностей принято: ${anatomy.accepted}, отброшено проверкой: ${anatomy.rejected}` +
      (anatomy.rejected > 0 ? ' — ссылки на строки не подтвердились' : ''),
  );
  info(
    `описано ролей: ${roles.described}, из них с метками: ${roles.tagged}, ` +
      `с возможностью: ${assigned}`,
  );

  run.artifacts.write(
    '05-anatomy',
    [...representations.values()].map((item) => ({
      relPaths: item.relPaths,
      nodes: item.nodes ?? [],
    })),
  );
  writeRoles(run, representations);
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
