import { assertSameTarget, planTargetSchema, type PlanTarget } from '@cognidoc/apply';

export type PlanLink = {
  id: string;
  url: string;
  summary: string;
  target?: PlanTarget;
  // Привязка редактора. Никогда не загружается из JSON плана.
  folder?: { path: string; server: string; rootId: string };
};

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function buildUrl(origin: string, id: string, target?: PlanTarget) {
  const url = new URL('/build/' + id, origin);
  if (target) {
    for (const key of ['galaxyName', 'projectId', 'rootId'] as const)
      url.searchParams.set(key, target[key]);
  }
  return url.href;
}

function planLinksOf(value: unknown, server: string, rootId?: string): PlanLink[] {
  if (!isRecord(value) || !Array.isArray(value.plans)) return [];
  const bound = planTargetSchema.optional().parse(value.target);
  if (rootId && ((bound && bound.rootId !== rootId) || (value.rootId && value.rootId !== rootId)))
    return [];
  return value.plans.flatMap((item): PlanLink[] => {
    if (
      !isRecord(item) ||
      typeof item.id !== 'string' ||
      !/^[\w-]+$/.test(item.id) ||
      typeof item.url !== 'string' ||
      typeof item.summary !== 'string' ||
      (item.operations !== undefined &&
        !(typeof item.operations === 'number' && item.operations > 0))
    )
      return [];
    try {
      const target = planTargetSchema.optional().parse(item.target);
      if (bound) assertSameTarget(bound, target);
      if (value.world && !target) return [];
      // Должен совпадать именно физический каталог. Имя не уникально между рабочими областями.
      if (rootId && (target?.rootId ?? value.rootId) !== rootId) return [];
      const url = new URL(item.url, server);
      if (url.username || url.password || url.pathname !== '/build/' + item.id) return [];
      const member = value.world === true && target;
      if (
        member
          ? !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
            !['http:', 'https:'].includes(url.protocol)
          : url.origin !== server
      )
        return [];
      if (
        target &&
        rootId &&
        ['rootId', 'projectId'].some(
          (key) => url.searchParams.get(key) !== target[key as 'rootId' | 'projectId'],
        )
      )
        return [];
      if (
        target &&
        rootId &&
        (url.searchParams.get('galaxyName') ?? url.searchParams.get('projectName')) !==
          target.galaxyName
      )
        return [];
      return [{ id: item.id, url: url.href, summary: item.summary, ...(target ? { target } : {}) }];
    } catch {
      return [];
    }
  });
}

export class ServerClient {
  constructor(private readonly request = fetch) {}

  async listPlans(serverUrl: string, rootId?: string, signal?: AbortSignal): Promise<PlanLink[]> {
    const endpoint = new URL('/api/builds', serverUrl);
    if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password)
      throw new Error('Проверьте адрес сервера Cognidoc.');
    if (rootId) endpoint.searchParams.set('rootId', rootId);
    let response: Response;
    try {
      response = await this.request(endpoint, {
        redirect: 'error',
        signal: signal ?? AbortSignal.timeout(12000),
      });
    } catch {
      throw new Error(
        'Сервер Cognidoc не отвечает (' +
          endpoint.origin +
          '). Проверьте адрес и запустите docs:serve.',
      );
    }
    if (!response.ok) {
      throw new Error(
        'Сервер Cognidoc ответил ' + response.status + ' при загрузке списка планов.',
      );
    }
    return planLinksOf(await response.json(), endpoint.origin, rootId);
  }
}
