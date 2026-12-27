import type { ResearchRun } from '../index-store/research-store';
import type { ResearchDecision } from '../schemas/research';
import { createAssistedDiscovery } from './assisted';
import { createFileResearch } from './cache';
import { decide } from './decision';
import { reportFileDescriptions } from './descriptions';
import { listResearchDirectory } from './files';
import { verifySources } from './freshness';
import { inspectLines } from './inspect';
import { readOne, reportFindings, sourceOf } from './material';
import { createNodeResearch } from './nodeGraph';
import { createQuestionGuidance } from './questions';
import type { Edge, Exploration, ExploreOptions, ExploreRequest, Explored } from './types';

export type { ExploreOptions, ExploreRequest, Explored } from './types';

const MAX_ROUNDS = 12;
const MAX_FILES = 60;

/** В каждом вопросе свой граф и материал; готовые документы и текущая работа разделяются. */
export function createExplorer(
  options: ExploreOptions,
): (request: ExploreRequest) => Promise<Explored> {
  const read = createFileResearch(options);
  const graph = createNodeResearch(options);
  return async (initialRequest) => {
    const startedAt = Date.now();
    const guidance = initialRequest.guidance ?? createQuestionGuidance(initialRequest.emit);
    const request = { ...initialRequest, guidance };
    const state: Exploration = {
      files: new Map(),
      known: new Set(Object.keys(options.initial?.pages ?? {})),
      directories: new Map(),
      edges: [],
      errors: [],
      rounds: 0,
      calls: 0,
      chars: 0,
      analysisEvidence: new Map(),
      attempts: new Set(),
      queries: new Set(),
      findings: [],
      fileDescriptions: new Map(),
      excerpts: new Map(),
      enough: false,
      discoveries: [],
      newFiles: 0,
    };
    await directory('.', state, options, request);
    const discover = createAssistedDiscovery(options, request, state);
    const nodes = graph?.(state);
    const routes = request.parent ? [request.parent] : (request.approved ?? []);
    const hints = routeHints(routes);
    const routeEdges = routes.flatMap((run) =>
      run.trace.flatMap((event) => {
        if (
          !event ||
          typeof event !== 'object' ||
          // Описание для визуализации повторяет зависимости; подсказки берём из research.
          ('type' in event && event.type === 'research-file') ||
          !('edges' in event) ||
          !Array.isArray(event.edges)
        )
          return [];
        return event.edges.filter(
          (edge): edge is Edge =>
            !!edge &&
            typeof edge === 'object' &&
            typeof edge.from === 'string' &&
            typeof edge.to === 'string' &&
            typeof edge.reason === 'string',
        );
      }),
    );
    let inheritPending = !!request.parent;
    let latestDecisionRevision = -1;
    for (let round = 1; round <= MAX_ROUNDS; round++) {
      await request.control.checkpoint();
      state.rounds = round;
      const revision = guidance.snapshot().revision;
      await discover();
      await request.control.checkpoint();
      if (guidance.snapshot().revision !== revision) continue;
      const routes = nodes?.hints(guidance.question(request.question));
      const decision = await decide(
        state,
        routes ? [...routes, ...hints] : hints,
        request,
        routeEdges,
      );
      await request.control.checkpoint();
      if (guidance.snapshot().revision !== revision) continue;
      const initializedRevision = guidance.initialize(decision.questions, request.question);
      await request.control.checkpoint();
      if (guidance.snapshot().revision !== initializedRevision) continue;
      // Список вопросов показывается до чтения наследуемого материала. Затем
      // новый шаг планирования видит фактически прочитанный контекст уточнения.
      if (inheritPending) {
        inheritPending = false;
        for (const path of hints.slice(-MAX_FILES)) {
          await request.control.checkpoint();
          if (guidance.snapshot().revision !== initializedRevision) break;
          await readOne(path, false, read, state, request);
        }
        state.newFiles = 0;
        continue;
      }
      const decisionRevision = guidance.resolve(
        decision.resolvedQuestions,
        new Set(state.files.keys()),
      );
      latestDecisionRevision = decisionRevision;
      reportFileDescriptions(decision, state, request);
      reportFindings(decision, state, request);
      if (guidance.snapshot().revision !== decisionRevision) continue;
      if (decision.enough && state.files.size > 0) {
        state.enough = true;
        break;
      }
      const changed = await act(
        decision,
        read,
        state,
        options,
        request,
        decisionRevision,
        nodes?.analyse,
      );
      if (guidance.snapshot().revision !== decisionRevision) continue;
      const questionsAdded =
        initializedRevision !== revision &&
        decision.questions.length > 0 &&
        !decision.read.length &&
        !decision.analyse.length &&
        !decision.list.length &&
        !decision.queries.length &&
        !decision.inspect.length;
      if ((!changed && !questionsAdded) || state.newFiles >= MAX_FILES) {
        request.emit({
          type: 'stage',
          stage: 'gate',
          note: 'Доступные шаги завершены. Отвечаю по найденным источникам; исследование можно продолжить уточнением',
        });
        break;
      }
    }
    const staleFocus = latestDecisionRevision !== guidance.snapshot().revision;
    if (staleFocus) {
      state.enough = false;
      state.errors.push(
        'Новый фокус получен на границе лимита шагов и ещё не исследован. Продолжите уточнением.',
      );
      request.emit({
        type: 'stage',
        stage: 'gate',
        note: 'Новый фокус сохранён, но для его исследования нужны дополнительные шаги. Продолжите уточнением',
      });
    }
    guidance.close();
    const prepare = async (refresh = false): Promise<Explored> => {
      await request.control.checkpoint();
      const verification = await verifySources(state, options, request, read, MAX_FILES, startedAt);
      if (!state.files.size && !refresh)
        throw new Error(`Не удалось получить исходники для ответа. ${state.errors.join('; ')}`);
      // Повторная подготовка не меняет lines/slice уже переданного снимка.
      const source = sourceOf(new Map(state.files), state);
      return {
        ...verification,
        refresh: () => prepare(true),
        source: nodes?.answer(source) ?? source,
        paths: [...state.files.keys()],
        rounds: state.rounds,
        calls: state.calls,
        chars: state.chars,
        ...(!state.enough
          ? {
              limitation: `Исследование остановилось до подтверждения достаточности материала. Рассмотрены только: ${[...state.files.keys()].join(', ')}. ${state.errors.slice(-5).join('; ')}. Обозначь неизвестное, предложи продолжить исследование.`,
            }
          : {}),
      };
    };
    return prepare();
  };
}

async function directory(
  path: string,
  state: Exploration,
  options: ExploreOptions,
  request: ExploreRequest,
  reads?: Set<string>,
): Promise<boolean> {
  path = path.replaceAll('\\', '/').replace(/\/$/, '') || '.';
  if (state.directories.has(path)) return false;
  await request.control.checkpoint();
  try {
    const items = await listResearchDirectory(options.rootDir, path, request.control.signal);
    state.directories.set(path, items);
    if (items.length === 500)
      state.errors.push(
        `Перечень ${path} ограничен 500 элементами; полного покрытия каталога нет.`,
      );
    items.filter((item) => !item.endsWith('/')).forEach((item) => state.known.add(item));
    return true;
  } catch (error) {
    request.control.signal.throwIfAborted();
    // Модель иногда кладёт файл в list вместо read. Читаем через обычные
    // проверки доступа и дедупликацию, сохраняя предел файлов за шаг.
    if (reads && (error as NodeJS.ErrnoException).code === 'ENOTDIR' && reads.size < 12) {
      reads.add(path);
      return false;
    }
    state.errors.push(String(error));
    return false;
  }
}

function routeHints(runs: ResearchRun[]): string[] {
  return [
    ...new Set(
      runs.flatMap((run) =>
        run.trace.flatMap((event) => {
          if (
            !event ||
            typeof event !== 'object' ||
            !('paths' in event) ||
            !Array.isArray(event.paths)
          )
            return [];
          return event.paths.filter((path): path is string => typeof path === 'string');
        }),
      ),
    ),
  ];
}

async function act(
  decision: ResearchDecision,
  read: ReturnType<typeof createFileResearch>,
  state: Exploration,
  options: ExploreOptions,
  request: ExploreRequest,
  revision: number,
  analyseNodes?: (path: string, request: ExploreRequest) => boolean,
): Promise<boolean> {
  let changed = false;
  const stale = async (): Promise<boolean> => {
    await request.control.checkpoint();
    return request.guidance?.snapshot().revision !== revision;
  };
  const reads = new Set(decision.read);
  for (const path of decision.list) {
    if (await stale()) return changed;
    changed = (await directory(path, state, options, request, reads)) || changed;
  }
  for (const query of decision.queries) {
    if (await stale()) return changed;
    let found: string[] = [];
    const queryKey = query.trim().toLowerCase().split(/\s+/).join(' ');
    if (!state.queries.has(queryKey)) {
      state.queries.add(queryKey);
      request.emit({ type: 'queries', queries: [query] });
      try {
        found = (await options.search?.(query, request.control.signal)) ?? [];
      } catch {
        request.control.signal.throwIfAborted();
      }
    }
    const words = query
      .toLowerCase()
      .split(' ')
      .filter((word) => word.length > 2);
    const byPath = [...state.known]
      .filter((path) => words.some((word) => path.toLowerCase().includes(word)))
      .slice(0, 24);
    const discoveries = new Set(state.discoveries);
    for (const path of [...found, ...byPath]) {
      if (!discoveries.has(path) && !state.files.has(path)) changed = true;
      discoveries.add(path);
    }
    state.discoveries = [...discoveries];
    for (const path of found) {
      if (!state.known.has(path)) changed = true;
      state.known.add(path);
    }
  }
  // Сначала материал контекста, затем анализ: contexts может ссылаться на любой read этого шага.
  for (const path of reads) {
    if (await stale()) return changed;
    if (state.newFiles >= MAX_FILES && !state.files.has(path)) break;
    changed = (await readOne(path, false, read, state, request)) || changed;
  }
  for (const path of decision.analyse) {
    if (await stale()) return changed;
    if (state.newFiles >= MAX_FILES && !state.files.has(path)) break;
    if (analyseNodes) {
      // Файл мог уже попасть в read этого или более раннего шага.
      changed = (await readOne(path, false, read, state, request)) || changed;
      if (await stale()) return changed;
      changed = analyseNodes(path, request) || changed;
      continue;
    }
    changed =
      (await readOne(
        path,
        true,
        read,
        state,
        request,
        decision.contexts[path],
        decision.reanalyse[path],
      )) || changed;
  }
  for (const range of decision.inspect) {
    if (await stale()) return changed;
    if (state.newFiles >= MAX_FILES && !state.files.has(range.path)) break;
    changed = (await readOne(range.path, false, read, state, request)) || changed;
    changed = inspectLines(range, state, request) || changed;
  }
  return changed;
}
