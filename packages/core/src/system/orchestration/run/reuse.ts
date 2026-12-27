import { readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { grammarVersion } from '../../../syntax/grammars';
import { languageForExt } from '../../../syntax/parse';
import type { ArchitectView } from '../../../types';
import { DOCUMENTATION_FILE } from '../../emit/documentation';
import { REPRESENTATION_DIR } from '../../emit/paths';
import { providerCacheKey } from '../../io/cache';
import { createFsCache } from '../../io/fsCache';
import { endPhases, info, phase } from '../../io/logger';
import { withPublicationProgress } from '../../io/publicationProgress';
import { loadProjects } from '../../nodeGraph/projects';
import { NODE_SYNTAX_RULES } from '../../nodeGraph/structureCache';
import { fileFingerprint, type GenerationMetadata } from '../generation';
import type { ConductorResult, RunInputs } from './context';

// Один указатель на последний готовый файл. Не копируем граф или исходники в кэш.
const KEY = 'generation';
type Ready = {
  generation: GenerationMetadata;
  view: ArchitectView;
  fingerprint: string;
};

function eligible({ config, ports, output }: RunInputs): boolean {
  return (
    config.mode === 'fast' &&
    config.useCache &&
    !config.dryRun &&
    !config.provider &&
    !ports.files &&
    !!output.reuseDocumentation &&
    !!providerCacheKey(ports)
  );
}

/** Пропуск должен учитывать смену грамматики так же, как кэш отдельного дерева. */
async function environment(run: RunInputs): Promise<string | undefined> {
  const languages = new Set(
    run.being.files.flatMap((file) => {
      const lang = !file.isBinary && languageForExt(file.ext);
      return lang ? [lang] : [];
    }),
  );
  const versions = await Promise.all([...languages].sort().map(grammarVersion));
  if (versions.includes(undefined)) return;
  return JSON.stringify([run.being.rootDir, NODE_SYNTAX_RULES, versions, run.config.tokenBudget]);
}

function fingerprint(
  environment: string,
  content: string,
  generation: GenerationMetadata,
  view: ArchitectView,
) {
  return fileFingerprint(JSON.stringify([environment, fileFingerprint(content), generation, view]));
}

export async function rememberGeneration(
  run: RunInputs,
  generation: GenerationMetadata,
  view: ArchitectView,
  content: string,
): Promise<void> {
  if (!eligible(run) || !generation.complete) return;
  try {
    const env = await environment(run);
    if (!env) return;
    const value: Ready = {
      generation,
      view,
      fingerprint: fingerprint(env, content, generation, view),
    };
    await createFsCache(run.being.rootDir, true).set({
      key: KEY,
      role: KEY,
      createdAt: new Date().toISOString(),
      value,
    });
  } catch {
    // Кэш необязателен. Готовый документ уже передан порту.
  }
}

async function matchingDocument(run: RunInputs) {
  const { being, config, generation } = run;
  const saved = (await createFsCache(being.rootDir, true).get(KEY)) as Ready | undefined;
  const previous = saved?.generation;
  if (
    !saved ||
    !previous?.complete ||
    previous.dryRun ||
    previous.mode !== config.mode ||
    previous.structuralOnly !== config.structuralOnly ||
    !!previous.nodeGraph !== !!config.nodeGraph ||
    previous.providerFingerprint !== providerCacheKey(run.ports) ||
    previous.configFingerprint !== generation.configFingerprint ||
    previous.rulesVersion !== generation.rulesVersion
  )
    return;

  // loadProjects примешивает к отпечатку только использованные интерфейсы и контракты.
  // Сверяем на копии, чтобы при промахе реальный запуск добавил их ровно один раз.
  const probe = { ...run, generation: { ...generation }, failures: [] as string[] };
  if (config.nodeOptions?.projects?.length) {
    await loadProjects(
      probe,
      config.nodeOptions.projectId ?? basename(being.rootDir),
      { nodes: [], snippets: new Map() },
      [],
    );
  }
  if (probe.failures.length || previous.sourceFingerprint !== probe.generation.sourceFingerprint)
    return;
  const env = await environment(run);
  if (!env) return;
  const content = await readFile(
    join(being.rootDir, REPRESENTATION_DIR, DOCUMENTATION_FILE),
    'utf8',
  );
  if (saved.fingerprint !== fingerprint(env, content, previous, saved.view)) return;
  return { content, generation: previous, view: saved.view };
}

/** Под блокировкой проекта, до загрузки синтаксических деревьев и первого автора. */
export async function reuseGeneration(run: RunInputs): Promise<ConductorResult | undefined> {
  if (!eligible(run) || !run.output.reuseDocumentation) return;
  const ready = await matchingDocument(run).catch(() => undefined);
  if (!ready) return;
  info('Исходники и настройки не изменились. Использую готовую документацию без вызовов авторов.');
  phase(14, 'Сверка готовой публикации');
  // Ошибки порта подчиняются тем же правилам, что исходная публикация.
  const receipt = await withPublicationProgress(info, (progress) =>
    run.output.reuseDocumentation!(ready.content, progress),
  );
  endPhases();
  return {
    reused: true,
    generation: ready.generation,
    view: ready.view,
    documentPath: receipt.location,
    representationDir: dirname(receipt.location),
    artifactsPath: run.artifacts.path,
    usage: run.budget.snapshot(),
  };
}
