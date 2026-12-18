import { discoverResearch } from './discovery';
import type { Exploration, ExploreOptions, ExploreRequest } from './types';

/** Результаты живут в одном исследовании: смена фокуса не использует прежний выбор модели. */
export function createAssistedDiscovery(
  options: ExploreOptions,
  request: ExploreRequest,
  state: Exploration,
) {
  const attempted = new Set<string>();
  return async (): Promise<void> => {
    if (!options.assistedSearch) return;
    const question = request.guidance?.question(request.question) ?? request.question;
    if (attempted.has(question) || attempted.size >= 3) return;
    attempted.add(question);
    const published = options.initial?.pages ?? {};
    const catalog = [...new Set([...Object.keys(published), ...state.known])].map(
      (path) => published[path] ?? { relPath: path },
    );
    const result = await discoverResearch({
      question,
      catalog,
      llm: request.llm,
      config: request.config,
      control: request.control,
      emit: request.emit,
      search: options.search,
      onUsage: ({ calls, chars }) => {
        state.calls += calls;
        state.chars += chars;
      },
    });
    await request.control.checkpoint();
    if ((request.guidance?.question(request.question) ?? request.question) !== question) return;
    state.discoveries = [...new Set([...state.discoveries, ...result.paths])];
    result.paths.forEach((path) => state.known.add(path));
    result.queries.forEach((query) =>
      state.queries.add(query.trim().toLowerCase().split(/\s+/).join(' ')),
    );
    if (result.limited)
      request.emit({
        type: 'stage',
        stage: 'search',
        note: 'Каталог просмотрен частично; продолжаю исследование по найденным маршрутам',
      });
  };
}
