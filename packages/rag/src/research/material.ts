import { estimateContextTokens } from '@cognidoc/contracts';
import { resolveContextBudget } from '../config';
import { renderPage } from '../corpus/render';
import type { CorpusPage, CorpusSource, ResearchEvidence } from '../corpus/types';
import type { ResearchDecision } from '../schemas/research';
import type { createFileResearch, ResearchFile } from './cache';
import { describeResearchFile } from './descriptions';
import { researchPath, SnapshotChangedError } from './files';
import type { Exploration, ExploreRequest } from './types';

/** Неявные соседи не должны вытеснять сам исходник и инструкции автора.
 * Явный contexts из решения модели имеет приоритет и проверяется целиком. */
function nearbyContext(
  path: string,
  state: Exploration,
  config: ExploreRequest['config'],
): string[] {
  let left = resolveContextBudget(config, { model: config.heavyModel }).inputTokens / 4;
  const selected: string[] = [];
  for (const file of [...state.files.values()].slice(-8).reverse()) {
    if (file.path === path) continue;
    const cost = Number.isFinite(left) ? estimateContextTokens(file.text) : 0;
    if (cost > left) continue;
    left -= cost;
    selected.push(file.path);
  }
  return selected;
}

export async function readOne(
  path: string,
  analyse: boolean,
  read: ReturnType<typeof createFileResearch>,
  state: Exploration,
  request: ExploreRequest,
  contextPaths?: string[],
  reason?: string,
): Promise<boolean> {
  await request.control.checkpoint();
  let reading = false;
  try {
    path = researchPath(path);
    const previous = state.files.get(path);
    if (previous && !analyse) return false;
    const attempted =
      previous && state.attempts.has(JSON.stringify([path, true, previous.fingerprint]));
    if ((previous?.level === 'analysis' || attempted) && (!reason?.trim() || !contextPaths))
      return false;
    const context = analyse
      ? [...new Set(contextPaths?.map(researchPath) ?? nearbyContext(path, state, request.config))]
          .filter((file) => file !== path)
          .sort()
      : [];
    if (analyse && context.some((file) => !state.files.has(file))) {
      throw new Error(
        'Контекст анализа должен быть прочитан раньше: ' +
          context.filter((file) => !state.files.has(file)).join(', '),
      );
    }
    const expectedContext = Object.fromEntries(
      context.map((path) => [path, state.files.get(path)!.fingerprint]),
    );
    const seen = state.analysisEvidence.get(path) ?? previous?.dependencies ?? {};
    if (
      previous?.level === 'analysis' &&
      !Object.entries(expectedContext).some(([path, hash]) => seen[path] !== hash)
    )
      return false;
    const attempt = JSON.stringify([path, analyse, previous?.fingerprint, expectedContext]);
    if (state.attempts.has(attempt)) return false;
    state.attempts.add(attempt);
    request.emit({
      type: 'stage',
      stage: 'search',
      note: `${analyse ? 'Анализирую' : 'Читаю'} ${path}`,
    });
    reading = true;
    const file = await read(
      path,
      analyse,
      context,
      request.control,
      analyse ? expectedContext : undefined,
    );
    await request.control.checkpoint();
    const same = previous?.fingerprint === file.fingerprint;
    state.unavailable?.delete(path);
    state.readFailures?.delete(path);
    if ((previous && !same) || file.changedDuring) (state.changedDuring ??= new Set()).add(path);
    if (analyse) {
      state.attempts.add(JSON.stringify([path, true, file.fingerprint]));
      state.attempts.add(JSON.stringify([path, true, file.fingerprint, expectedContext]));
    }
    if (file.limitation) {
      state.errors.push(file.limitation);
      request.emit({ type: 'stage', stage: 'gate', note: file.limitation });
      // Не заменяем готовый анализ в этом же ответе неудачным уточнением.
      if (same && previous.level === 'analysis') return false;
    }
    state.files.set(path, file);
    state.known.add(path);
    if (!previous) state.newFiles++;
    // История свидетельств предотвращает A → B → A. Это не provenance текущего документа:
    // каждый документ сохраняет только свой фактический контекст в file.dependencies.
    if (file.level === 'analysis')
      state.analysisEvidence.set(path, { ...seen, ...file.dependencies });
    const newEdges: Exploration['edges'] = [];
    for (const dependency of file.page.dependsOn ?? []) {
      state.known.add(dependency.relPath);
      if (!state.edges.some((edge) => edge.from === path && edge.to === dependency.relPath)) {
        const edge = {
          from: path,
          to: dependency.relPath,
          reason: 'Зависимость в разобранном исходнике',
        };
        state.edges.push(edge);
        newEdges.push(edge);
      }
    }
    if (!same)
      request.emit({
        type: 'reading',
        path,
        chars: file.text.length,
        truncated: false,
        source: {
          state: file.text ? 'ok' : 'empty',
          chars: file.text.length,
          codeLines: file.codeLines,
        },
      });
    if (same && file.limitation) return true;
    request.emit(describeResearchFile(file, state.rounds));
    if (same && !newEdges.length) return true;
    request.emit({
      type: 'research',
      kind: 'source',
      round: state.rounds,
      note: file.reused
        ? file.level === 'analysis'
          ? 'Использую сохранённую документацию'
          : 'Использую сохранённый материал'
        : state.nodeAnalyses
          ? 'Исходник прочитан'
          : 'Материал сохранён',
      paths: [path],
      edges: newEdges,
      fingerprints: { [path]: file.fingerprint },
    });
    return true;
  } catch (error) {
    request.control.signal.throwIfAborted();
    // Ошибка автора не равна исчезновению файла. Только пропавший или изменившийся
    // источник можно добрать при финальной сверке без повторного вызова автора.
    if (reading && !state.files.has(path)) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (error instanceof SnapshotChangedError || code === 'ENOENT')
        (state.unavailable ??= new Set()).add(path);
      const kind =
        code === 'ENOENT' ? 'missing' : code === 'EACCES' || code === 'EPERM' ? 'denied' : 'failed';
      (state.readFailures ??= new Map()).set(path, kind);
    }
    if (error instanceof SnapshotChangedError) (state.changedDuring ??= new Set()).add(path);
    state.errors.push(`${path}: ${String(error)}`);
    request.emit({
      type: 'stage',
      stage: 'search',
      note: `Не удалось прочитать или завершить анализ ${path}`,
    });
    return false;
  }
}

export function reportFindings(
  decision: ResearchDecision,
  state: Exploration,
  request: ExploreRequest,
): void {
  for (const finding of decision.findings) {
    if (!finding.sources.every((path) => state.files.has(path))) continue;
    const text = finding.text.trim().split(/\s+/).join(' ');
    const sources = [...new Set(finding.sources)].sort();
    if (
      state.findings.some(
        (item) => item.text === text && item.sources.join('|') === sources.join('|'),
      )
    )
      continue;
    state.findings.push({ text, sources });
    request.emit({
      type: 'research',
      kind: 'finding',
      round: state.rounds,
      note: finding.text,
      paths: finding.sources,
      edges: [],
      fingerprints: Object.fromEntries(
        finding.sources.map((path) => [path, state.files.get(path)!.fingerprint]),
      ),
    });
  }
}

type ResearchNotes = Pick<Exploration, 'findings' | 'fileDescriptions' | 'excerpts'>;

function evidenceOf(files: Map<string, ResearchFile>, notes: ResearchNotes): ResearchEvidence {
  return {
    findings: notes.findings
      .filter(
        (finding) => finding.sources.length && finding.sources.every((path) => files.has(path)),
      )
      .map((finding) => ({ text: finding.text, sources: [...finding.sources] })),
    fileDescriptions: [...(notes.fileDescriptions ?? [])]
      .filter(([path]) => files.has(path))
      .map(([path, description]) => ({ path, description })),
    excerpts: [...notes.excerpts.values()]
      .filter((excerpt) => files.has(excerpt.path))
      .map(({ path, fromLine, toLine, text }) => ({ path, fromLine, toLine, text })),
  };
}

export function researchPage(file: ResearchFile): CorpusPage {
  return {
    path: file.path,
    title: file.page.title ?? file.path,
    summary: file.page.purpose ?? '',
    text: renderPage(file.page),
    brief: `${file.page.title ?? file.path}: ${file.page.purpose ?? ''}`,
    raw: file.text,
    codeLines: file.codeLines,
    rawState: file.text ? 'ok' : 'empty',
    nodes: file.page.nodes ?? [],
    dependsOn: (file.page.dependsOn ?? []).map((item) => item.relPath),
    usedBy: (file.page.usedBy ?? []).map((item) => item.relPath),
    capabilities: file.page.groups ?? [],
    kind: 'page',
  };
}

/** Снимок прочитанного: ответ не открывает произвольные новые пути в обход исследования. */
export function sourceOf(files: Map<string, ResearchFile>, notes?: ResearchNotes): CorpusSource {
  const pages = [...files.values()].map(researchPage);
  const lines = (path: string): string[] => files.get(path)?.text.split(/\r?\n/) ?? [];
  return {
    pages,
    ...(notes ? { research: evidenceOf(files, notes) } : {}),
    lines,
    slice: (path, from, to) =>
      lines(path)
        .slice(from - 1, to)
        .join('\n'),
  };
}
