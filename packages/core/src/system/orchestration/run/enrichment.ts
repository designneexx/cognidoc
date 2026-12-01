import type {
  ArchitectSketch,
  Capability,
  EpistemicVerdict,
  FileRepresentation,
} from '../../../types';
import { info, phase } from '../../io/logger';
import { runAnatomist } from '../anatomy';
import { runEpistemologist } from '../epistemology';
import { runRoleAnalyst } from '../roles';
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
 * Порядок не случаен. Анатом идёт после вопросов — ему видно выясненное по
 * связям. Словарь — до Аналитика роли: тот выбирает возможность из закрытого
 * перечня. Аналитик — после Эпистемолога: ему нужен вердикт с presupposes.
 */
export async function enrich(
  run: RunContext,
  structure: ProjectStructure,
  representations: Representations,
  sketch: ArchitectSketch,
): Promise<Enrichment> {
  await describeAnatomy(run, structure, representations);
  const verdicts = await judgePrimacy(run, structure, representations);

  phase(7, 'Словарь возможностей: черновик и уточнение');
  const vocabulary = await runVocabulary(run.author, { sketch, representations });
  run.artifacts.write('07-vocabulary', vocabulary);

  await assignRoles(run, structure, representations, { verdicts, vocabulary });
  return { verdicts, vocabulary };
}

/** Фаза 5: Анатом. Сущность, чьи строки не подтвердились, отбрасывается. */
async function describeAnatomy(
  run: RunContext,
  structure: ProjectStructure,
  representations: Representations,
): Promise<void> {
  phase(5, 'Анатом: сущности файлов', representations.size);
  const { being, store } = run;
  const { graph, fileById } = structure;
  const anatomy = await runAnatomist(run.author, {
    representations,
    being,
    store,
    graph,
    fileById,
    syntax: run.syntax,
  });

  info(
    `сущностей принято: ${anatomy.accepted}, отброшено проверкой: ${anatomy.rejected}` +
      (anatomy.rejected > 0 ? ' — ссылки на строки не подтвердились' : ''),
  );
  run.artifacts.write(
    '05-anatomy',
    [...representations.values()].map((item) => ({
      relPaths: item.relPaths,
      nodes: item.nodes ?? [],
    })),
  );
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

/** Фаза 8: Аналитик роли — роль сущностей и файла, возможность из словаря. */
async function assignRoles(
  run: RunContext,
  structure: ProjectStructure,
  representations: Representations,
  enrichment: Enrichment,
): Promise<void> {
  const withNodes = [...representations.values()].filter((item) => (item.nodes ?? []).length > 0);
  phase(8, 'Аналитик роли: роль сущностей и файла', withNodes.length);

  const roles = await runRoleAnalyst(run.author, {
    representations,
    verdicts: enrichment.verdicts,
    index: structure.index,
    being: run.being,
    graph: structure.graph,
    fileById: structure.fileById,
    usageLimit: run.config.inquiryUsageLimit,
    vocabulary: enrichment.vocabulary,
  });

  const assigned = [...representations.values()]
    .flatMap((item) => item.nodes ?? [])
    .filter((node) => (node.capabilities ?? []).length > 0).length;
  info(
    `описано сущностей: ${roles.described}, из них с метками: ${roles.tagged}, ` +
      `с возможностью: ${assigned}`,
  );
  writeRoles(run, representations);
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
