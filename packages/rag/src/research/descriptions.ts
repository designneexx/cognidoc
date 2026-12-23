import { renderPage } from '../corpus/render';
import type { ResearchDecision } from '../schemas/research';
import type { ResearchFile } from './cache';
import { researchPath, SOURCE_PENDING_PURPOSE } from './files';
import type { Exploration, ExploreRequest } from './types';

/** Сведения о файле и вывод модели имеют разное происхождение даже при попадании в кеш. */
export function describeResearchFile(file: ResearchFile, round: number, description?: string) {
  const descriptionKind = description
    ? ('research' as const)
    : file.level === 'analysis'
      ? ('analysis' as const)
      : file.page.purpose === SOURCE_PENDING_PURPOSE
        ? ('pending' as const)
        : ('metadata' as const);
  return {
    type: 'research-file' as const,
    path: file.path,
    codeLines: file.codeLines,
    round,
    stage: file.reused
      ? ('cache' as const)
      : file.level === 'analysis'
        ? ('documentation' as const)
        : ('source' as const),
    descriptionKind,
    description: description ?? (descriptionKind === 'pending' ? '' : renderPage(file.page)),
    edges: (file.page.dependsOn ?? []).map((dependency) => ({
      from: file.path,
      to: dependency.relPath,
      reason: dependency.purpose || 'Зависимость в разобранном исходнике',
    })),
  };
}

/** Обновление перед enough=true: новые пути этого же решения ещё не являются источниками. */
export function reportFileDescriptions(
  decision: ResearchDecision,
  state: Exploration,
  request: ExploreRequest,
): void {
  const descriptions = (state.fileDescriptions ??= new Map());
  for (const item of decision.fileDescriptions) {
    let path: string;
    try {
      path = researchPath(item.path);
    } catch {
      continue;
    }
    const file = state.files.get(path);
    if (!file || descriptions.get(path) === item.description) continue;
    descriptions.set(path, item.description);
    request.emit(describeResearchFile(file, state.rounds, item.description));
  }
}
