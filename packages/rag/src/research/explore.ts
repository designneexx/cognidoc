import type { Sufficiency } from '../chat/sufficiency';
import type { ResearchRun } from '../index-store/research-store';
import type { ResearchDecision } from '../schemas/research';
import { createAssistedDiscovery } from './assisted';
import { createFileResearch } from './cache';
import { decide } from './decision';
import { reportFileDescriptions } from './descriptions';
import { listResearchDirectory, researchPath } from './files';
import { verifySources } from './freshness';
import { inspectLines } from './inspect';
import { readOne, reportFindings, researchPage, sourceOf } from './material';
import { createNodeResearch } from './nodeGraph';
import { createQuestionGuidance } from './questions';
import { createReviewReader } from './review';
import type { Edge, Exploration, ExploreOptions, ExploreRequest, Explored } from './types';

export type { ExploreOptions, ExploreRequest, Explored } from './types';

const MAX_ROUNDS = 12;
const MAX_FILES = 60;
const FOCUS_CHANGED = 'Новый фокус получен на границе лимита шагов и ещё не исследован.';

/** Сбой открытия пути не доказывает, что файла нет в проекте. */
function sourceGaps(state: Exploration): string[] {
  const paths = new Set([...(state.unavailable ?? []), ...(state.readFailures?.keys() ?? [])]);
  const gaps: string[] = [];
  for (const path of paths) {
    if (state.files.has(path)) continue; // Файл появился при повторной сверке.
    if (path.length > 240 || !/^[\p{L}\p{N}_.@+ /()-]+$/u.test(path)) continue;
    const kind = state.readFailures?.get(path);
    if (kind === 'denied') gaps.push(`При чтении ${path} отказано в доступе.`);
    else if (kind === 'missing') gaps.push(`При чтении ${path} не найден запрошенный путь.`);
    else gaps.push(`Не удалось получить материал по пути ${path}.`);
  }
  for (const file of state.files.values())
    if (file.limitation) gaps.push(`Разбор ${file.path} ограничен окном модели.`);
  return gaps;
}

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
    const inherited = new Set(request.parent ? hints.slice(-MAX_FILES) : []);
    let inheritPending = !!request.parent;
    let latestDecisionRevision = -1;
    let continuationLimit: string | undefined;
    let reason: Sufficiency['reason'] = 'research_round_limit';
    for (let round = 1; round <= MAX_ROUNDS; round++) {
      await request.control.checkpoint();
      state.rounds = round;
      const revision = guidance.snapshot().revision;
      if (round === 1 && request.continuationRead?.length) {
        // Адреса сохраняются отдельно от вопроса, который мог пройти сжатие.
        // Сначала показываем конкретные строки, до первого решения enough.
        const targets = new Map(
          request.continuationRead.map(({ path, fromLine = 1, toLine }) => {
            const range = { path, fromLine, toLine: toLine ?? fromLine + 199 };
            return [JSON.stringify(range), range];
          }),
        );
        let received = 0;
        for (const range of targets.values()) {
          const { path } = range;
          await request.control.checkpoint();
          if (guidance.snapshot().revision !== revision) break;
          if (
            !state.known.has(path) &&
            !inherited.has(path) &&
            !Object.hasOwn(options.initial?.generation?.fileFingerprints ?? {}, path)
          ) {
            request.emit({
              type: 'stage',
              stage: 'search',
              note: 'Путь из уточнения отсутствует в доступном каталоге. Продолжаю поиск.',
            });
            continue;
          }
          try {
            if (researchPath(path) !== path) continue;
          } catch {
            continue;
          }
          await readOne(path, false, read, state, request);
          if (state.files.has(path) && inspectLines(range, state, request)) received++;
        }
        if (received < targets.size)
          continuationLimit =
            'Из запрошенных при продолжении участков удалось прочитать ' +
            received +
            ' из ' +
            targets.size +
            '. Проверьте пути и номера строк в текущей версии проекта.';
      }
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
        for (const path of inherited) {
          await request.control.checkpoint();
          if (guidance.snapshot().revision !== initializedRevision) break;
          await readOne(path, false, read, state, request);
        }
        // Адресный добор новых файлов расходует лимит текущего исследования.
        state.newFiles = [...state.files.keys()].filter((path) => !inherited.has(path)).length;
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
        reason = state.newFiles >= MAX_FILES ? 'research_file_limit' : 'no_new_material';
        request.emit({
          type: 'stage',
          stage: 'gate',
          note: 'Доступные шаги завершены. Отвечаю по найденным источникам; исследование можно продолжить уточнением',
        });
        break;
      }
    }
    const board = guidance.snapshot();
    const staleFocus = latestDecisionRevision !== board.revision;
    if (staleFocus) {
      reason = 'research_focus_changed';
      state.enough = false;
      request.emit({
        type: 'stage',
        stage: 'gate',
        note: FOCUS_CHANGED + ' Продолжите уточнением.',
      });
    }
    guidance.close();
    // Без декомпозиции в доске лежит весь исходный запрос, иногда с историей.
    // Не переносим его в отчёт. «resolved» не считается подтверждением тезиса.
    const open = board.items
      .filter((item) => item.status === 'open' && board.selectedIds.includes(item.id))
      .map((item) => item.text)
      .filter((text) => text !== request.question);
    const review = createReviewReader(state, request, read, options, nodes?.neighbours, MAX_FILES);
    const prepare = async (refresh = false): Promise<Explored> => {
      await request.control.checkpoint();
      const { include, ...verification } = await verifySources(
        state,
        options,
        request,
        read,
        MAX_FILES,
        startedAt,
      );
      const gaps = state.enough ? [] : sourceGaps(state);
      if (!state.files.size && !refresh)
        throw new Error(
          ['Не удалось получить исходники для ответа.', ...gaps.slice(0, 5)].join(' '),
        );
      // Повторная подготовка не меняет lines/slice уже переданного снимка.
      const files = new Map(state.files);
      const paths = [...files.keys()];
      const material = sourceOf(files, state);
      const source = nodes?.answer(material) ?? material;
      source.review = review((file) => {
        include(file);
        files.set(file.path, file);
        paths.push(file.path);
        source.pages.push(researchPage(file));
      });
      const changed = !!state.changedDuring?.size;
      // enough завершает поиск. У отдельных пунктов при этом может не быть
      // ответа, их сохраняем для проверки и следующего уточнения.
      const sufficiency: Sufficiency | undefined = state.enough
        ? open.length
          ? { status: 'sufficient', reason: 'research_sufficient', gaps: open, questions: open }
          : undefined
        : {
            status: changed || staleFocus ? 'unknown' : 'insufficient',
            reason: changed ? 'research_sources_changed' : reason,
            gaps: [...gaps, ...open],
            ...(open.length && { questions: open }),
          };
      return {
        ...verification,
        ...(continuationLimit && { continuationLimit }),
        refresh: () => prepare(true),
        source,
        paths,
        rounds: state.rounds,
        calls: state.calls,
        chars: state.chars,
        ...(sufficiency && { sufficiency }),
        ...(!state.enough
          ? {
              limitation: [
                'Исследование остановилось до подтверждения достаточности материала.',
                `Рассмотрены только: ${[...state.files.keys()].join(', ')}.`,
                ...(staleFocus ? [FOCUS_CHANGED] : []),
                ...(changed ? ['Часть исходников изменилась во время исследования.'] : []),
                ...gaps.slice(0, 5),
                'Обозначь неизвестное, предложи продолжить исследование.',
              ].join(' '),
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
