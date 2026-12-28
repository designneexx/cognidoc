export type Participant = { galaxyName: string; tags: string[] };
export type World = { universe: string; galaxies: Participant[] };
export type Scope = 'all' | { galaxyName: string };
export type WorldContext = { scope: Scope; targetGalaxy?: string };
export type WorldTarget = {
  universe: string;
  galaxyName: string;
  projectId: string;
  rootId: string;
};
export type Coverage = { partial: boolean; failures: { galaxyName: string; error: string }[] };
export type Overview = Coverage & {
  universe: string;
  galaxies: (Participant & {
    galaxy?: string;
    purpose?: string;
    overview?: string;
    summary?: { files: number; groups: number };
    generation?: string;
    error?: string;
  })[];
};
export type WorldHit = {
  galaxyName: string;
  path: string;
  relPath?: string;
  kind?: 'overview' | 'category' | 'page';
  title: string;
  text: string;
  score: number;
  generation: string;
  name?: string;
  fromLine?: number;
  toLine?: number;
};
export type WorldResult = Coverage & { hits: WorldHit[] };
export type WorldEvent = WorldResult & { type: 'world' };

export const WORLD_VISUALIZATION = '/world/visualization';
export function visualizationLink(galaxyName?: string) {
  return WORLD_VISUALIZATION + (galaxyName ? '?galaxy=' + encodeURIComponent(galaxyName) : '');
}

export function galaxyAtPath(world: World, pathname: string) {
  const name = /^\/(?:galaxy|project)\/([^/]+)\/?$/.exec(pathname)?.[1];
  if (!name) return undefined;
  try {
    const decoded = decodeURIComponent(name);
    return world.galaxies.find((item) => item.galaxyName === decoded);
  } catch {
    return undefined;
  }
}

export function galaxyLink(galaxyName: string, path?: string): string {
  return (
    '/galaxy/' + encodeURIComponent(galaxyName) + (path ? '?file=' + encodeURIComponent(path) : '')
  );
}

// У источника-узла собственный путь может отличаться от страницы категории.
// Поле path также содержит служебные адреса обзора и возможностей RAG.
export function sourceLink(galaxyName: string, path: string, fromLine?: number): string {
  if (path === 'Обзор галактики' || path === 'Обзор проекта') return galaxyLink(galaxyName);
  const category = 'возможность: ';
  if (path.startsWith(category))
    return galaxyLink(galaxyName) + '?category=' + encodeURIComponent(path.slice(category.length));
  return galaxyLink(galaxyName, path) + (fromLine ? '&line=' + fromLine : '');
}

export function isWorldResult(result: unknown): result is WorldResult {
  if (!result || typeof result !== 'object') return false;
  const { hits, failures, partial } = result as WorldResult;
  return (
    typeof partial === 'boolean' &&
    Array.isArray(failures) &&
    failures.every(
      (item) => typeof item?.galaxyName === 'string' && typeof item.error === 'string',
    ) &&
    Array.isArray(hits) &&
    hits.every(
      (item) =>
        typeof item?.galaxyName === 'string' &&
        typeof item.path === 'string' &&
        (item.relPath === undefined || typeof item.relPath === 'string') &&
        typeof item.title === 'string' &&
        typeof item.text === 'string' &&
        typeof item.score === 'number' &&
        typeof item.generation === 'string' &&
        (item.fromLine === undefined || Number.isInteger(item.fromLine)) &&
        (item.toLine === undefined || Number.isInteger(item.toLine)) &&
        (item.name === undefined || typeof item.name === 'string'),
    )
  );
}

export async function readJson<T>(url: string, init: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  const body = await response.json().catch(() => undefined);
  if (!response.ok || !body)
    throw new Error(
      typeof body?.error === 'string'
        ? body.error
        : 'Не удалось получить данные от сервиса (' + response.status + ').',
    );
  return body as T;
}

export async function loadWorld(
  signal: AbortSignal,
  onScope?: (chatScope: string) => void,
): Promise<World | null> {
  const info = await readJson<World & { world?: boolean; chatScope?: string }>('/api/health', {
    signal,
    cache: 'no-store',
  });
  if (info.chatScope) onScope?.(info.chatScope);
  if (!info.world) return null;
  if (
    !info.universe ||
    !Array.isArray(info.galaxies) ||
    !info.galaxies.every((p) => p.galaxyName && Array.isArray(p.tags))
  ) {
    throw new Error('Сервис не передал состав вселенной.');
  }
  return info;
}

/** До успешного /health неизвестны и режим, и область истории. */
export function connectToRag(
  signal: AbortSignal,
  ready: (world: World | null, chatScope?: string) => void,
  unavailable: (reason: string) => void,
) {
  let retry: ReturnType<typeof setTimeout> | undefined;
  let delay = 2000;

  async function probe() {
    if (signal.aborted) return;
    const request = new AbortController();
    const cancel = () => request.abort();
    signal.addEventListener('abort', cancel, { once: true });
    const timeout = setTimeout(cancel, 10_000);
    let scope: string | undefined;
    let world: World | null;
    try {
      world = await loadWorld(request.signal, (value) => {
        scope = value;
      });
    } catch (error) {
      if (signal.aborted) return;
      unavailable(
        request.signal.aborted
          ? 'Сервис не ответил за 10 секунд.'
          : error instanceof Error
            ? error.message
            : 'Сервис недоступен.',
      );
      retry = setTimeout(() => void probe(), delay);
      delay = Math.min(30_000, delay * 2);
      return;
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener('abort', cancel);
    }
    if (!signal.aborted) ready(world, scope);
  }

  signal.addEventListener('abort', () => clearTimeout(retry), { once: true });
  void probe();
}

export async function worldSearch(
  query: string,
  scope: Scope,
  signal: AbortSignal,
): Promise<WorldResult> {
  const data = await readJson<unknown>('/api/search', {
    signal,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, scope }),
  });
  if (!isWorldResult(data)) throw new Error('Сервис вернул некорректные результаты поиска.');
  return data;
}
