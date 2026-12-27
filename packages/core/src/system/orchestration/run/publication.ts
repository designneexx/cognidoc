import type { NodeGraph } from '@cognidoc/contracts';
import { describeOutcomes } from '../../../authors/critic';
import { curriculumSpec, type Curriculum } from '../../../authors/curriculum';
import { consult, consultProse } from '../../../authors/types';
import { mainDocumentSpec } from '../../../authors/writer';
import type {
  ArchitectView,
  Claim,
  EpistemicVerdict,
  FileRepresentation,
  SynthesisNode,
} from '../../../types';
import {
  computeClaimMetrics,
  describeMetrics,
  isEstablished,
  type ClaimMetrics,
} from '../../claims';
import { DOCUMENTATION_FILE, pageRoute } from '../../emit/documentation';
import { emitRepresentation, type EmitInput } from '../../emit/representation';
import { providerCacheKey } from '../../io/cache';
import { endPhases, info, phase } from '../../io/logger';
import { withPublicationProgress } from '../../io/publicationProgress';
import { verifyAllClaims } from '../claimVerification';
import type { ClaimCandidate } from '../convergence';
import { fileFingerprint, type GenerationMetadata } from '../generation';
import { traceBoundaries, type TracedBoundary } from './boundary';
import type { ConductorResult, RunContext } from './context';
import type { Enrichment } from './enrichment';
import { rememberGeneration } from './reuse';
import { pathsOfComponent, type ProjectStructure } from './structure';

type Representations = Map<string, FileRepresentation>;
type Verdicts = Map<string, EpistemicVerdict>;

/** Сколько самых первичных частей показывать Методологу. */
const FOUNDATIONS_LIMIT = 15;

export type Verification = {
  view: ArchitectView;
  metrics: ClaimMetrics;
  /** Переходы между пакетами и сервисами: со статусом и уверенностью. */
  boundaries: TracedBoundary[];
};

/**
 * Фаза 11: Критик проверяет утверждения Инженера против кода.
 *
 * Вердикт проставляется в сам объект утверждения — те же объекты лежат в
 * representations, поэтому статус доходит до страниц сам. В представление
 * Архитектора идёт только установленное.
 */
export async function verifyClaims(
  run: RunContext,
  representations: Representations,
  verdicts: Verdicts,
  view: Omit<ArchitectView, 'claims'>,
): Promise<Verification> {
  phase(11, 'Критик: проверка утверждений');
  const candidates = claimCandidates(representations, verdicts);
  const outcomes = await verifyAllClaims(run.author, {
    candidates,
    being: run.being,
    store: run.store,
  });
  for (const { claim, verdict } of outcomes) claim.verdict = verdict;

  // Переходы ищутся после утверждений: их проверка идёт тем же критиком,
  // и на них распространяются те же правила — отвергнутое не публикуется.
  const boundaries = await traceBoundaries(run.author, {
    being: run.being,
    store: run.store,
    representations,
  });

  const allClaims: Claim[] = candidates.map((candidate) => candidate.claim);
  const metrics = computeClaimMetrics(allClaims);
  for (const line of describeMetrics(metrics)) info(line);

  run.artifacts.write('09-verification', describeOutcomes(outcomes));
  run.artifacts.write('09-metrics', metrics);
  run.artifacts.write('09-boundaries', boundaries);
  return { view: { ...view, claims: allClaims.filter(isEstablished) }, metrics, boundaries };
}

/** Утверждения берутся у Инженера: только он видел код с нумерацией строк. */
function claimCandidates(representations: Representations, verdicts: Verdicts): ClaimCandidate[] {
  return [...representations.values()].flatMap((representation) =>
    representation.claims.map((claim) => ({
      claim,
      componentId: representation.componentId,
      relPaths: representation.relPaths,
      primacy: verdicts.get(representation.componentId)?.primacy ?? 0.5,
    })),
  );
}

/** Фаза 12: Методолог выстраивает порядок изучения от первичного к производному. */
export async function planCurriculum(
  run: RunContext,
  structure: ProjectStructure,
  input: {
    representations: Representations;
    verdicts: Verdicts;
    verification: Verification;
    roots: SynthesisNode[];
  },
): Promise<Curriculum> {
  phase(12, 'Методолог: порядок изучения проекта');
  const { view } = input.verification;

  const curriculum = await consult(run.author, curriculumSpec, {
    projectName: view.projectName,
    purpose: view.purpose,
    roots: input.roots,
    foundations: foundationsOf(input.representations, input.verdicts),
    layerCount: structure.topology.layers.length,
    cycles: structure.cycles.map((component) => pathsOfComponent(component, structure.fileById)),
    unknowns: view.unknowns,
  });

  info(`разделов в плане изучения: ${curriculum.sections.length}, вход: ${curriculum.entryPoint}`);
  run.artifacts.write('10-curriculum', curriculum);
  return curriculum;
}

function foundationsOf(representations: Representations, verdicts: Verdicts) {
  return [...representations.values()]
    .map((representation) => ({
      relPaths: representation.relPaths,
      kind: verdicts.get(representation.componentId)?.kind ?? 'mechanism',
      primacy: verdicts.get(representation.componentId)?.primacy ?? 0.5,
      purpose: representation.purpose,
    }))
    .sort((a, b) => b.primacy - a.primacy)
    .slice(0, FOUNDATIONS_LIMIT);
}

/**
 * Фаза 13: Писатель — главный документ.
 *
 * Ссылки ведут не на соседние файлы, а на маршруты веб-приложения:
 * документация больше не лежит страницами на диске.
 */
export async function writeMainDocument(
  run: RunContext,
  structure: ProjectStructure,
  input: {
    representations: Representations;
    verification: Verification;
    curriculum: Curriculum;
    roots: SynthesisNode[];
  },
): Promise<string> {
  phase(13, 'Технический писатель: главный документ');
  const { view, metrics } = input.verification;
  const documentedPaths = [...input.representations.values()].flatMap((item) => item.relPaths);

  return consultProse(run.author, mainDocumentSpec, {
    view,
    curriculum: input.curriculum,
    roots: input.roots,
    verifiedClaims: view.claims,
    metrics,
    detailLinks: documentedPaths.sort().map((relPath) => ({ relPath, link: pageRoute(relPath) })),
    tree: run.being.tree,
    stats: projectStats(run, structure, metrics),
  });
}

/** Сводные числа прогона для главного документа. */
function projectStats(run: RunContext, structure: ProjectStructure, metrics: ClaimMetrics) {
  return {
    files: run.being.files.length,
    components: structure.topology.components.length,
    cycles: structure.cycles.length,
    layers: structure.topology.layers.length,
    claimsVerified: metrics.asEstablishedFact,
  };
}

type PublicationInput = {
  nodeGraph?: NodeGraph;
  representations: Representations;
  enrichment: Enrichment;
  verification: Verification;
  roots: SynthesisNode[];
  mainDocument: string;
};

/** Фаза 14: публикация через порт вывода и итог прогона. */
export async function publish(
  run: RunContext,
  structure: ProjectStructure,
  input: PublicationInput,
): Promise<ConductorResult> {
  phase(14, 'Запись представления');
  const data = emitInput(run, structure, input);
  const emitted = await withPublicationProgress(info, (progress) =>
    emitRepresentation(run.output, data, progress),
  );
  await rememberGeneration(run, data.generation, input.verification.view, emitted.content);

  const action = emitted.updated ? 'обновлено' : 'создано';
  info(`${emitted.pages} частей в ${emitted.groups} категориях — ${action} ${DOCUMENTATION_FILE}`);
  endPhases();

  return {
    generation: data.generation,
    documentPath: emitted.documentPath,
    representationDir: emitted.rootDir,
    view: input.verification.view,
    artifactsPath: run.artifacts.path,
    usage: run.budget.snapshot(),
  };
}

function emitInput(
  run: RunContext,
  structure: ProjectStructure,
  input: PublicationInput,
): EmitInput & { generation: GenerationMetadata } {
  const { view, metrics } = input.verification;

  return {
    generation: publicationGeneration(run, structure, input),
    being: run.being,
    topology: structure.topology,
    nodeGraph: input.nodeGraph,
    graph: structure.graph,
    representations: input.representations,
    verdicts: input.enrichment.verdicts,
    capabilities: input.enrichment.vocabulary,
    metrics,
    synthesis: input.roots,
    mainDocument: input.mainDocument,
    projectName: view.projectName,
    purpose: view.purpose,
    boundaries: input.verification.boundaries,
  };
}

function publicationGeneration(
  run: RunContext,
  structure: ProjectStructure,
  input: PublicationInput,
): GenerationMetadata {
  const completeCoverage = structure.topology.components
    .filter((component) => component.fileIds.some((id) => !structure.fileById.get(id)?.isBinary))
    .every((component) => input.representations.has(component.id));
  return {
    ...run.generation,
    ...(input.nodeGraph ? { nodeGraph: true as const } : {}),
    ...(run.config.structuralOnly && { structuralOnly: true as const }),
    ...(!run.config.dryRun &&
      !run.config.provider && {
        providerFingerprint: providerCacheKey(run.ports),
      }),
    fileFingerprints: Object.fromEntries(
      run.being.files.flatMap((file) => {
        const loaded = run.store.load(file);
        return loaded ? [[file.relPath, fileFingerprint(loaded.content)]] : [];
      }),
    ),
    mode: run.config.mode ?? 'full',
    complete: completeCoverage && run.failures.length === 0,
    dryRun: run.config.dryRun,
    customProvider:
      !run.config.dryRun && Boolean(run.config.provider || run.ports.llm || run.ports.customLlm),
  };
}
