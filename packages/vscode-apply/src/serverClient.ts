export type PlanLink = {
  id: string;
  url: string;
  summary: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function planLinksOf(value: unknown): PlanLink[] {
  if (!isRecord(value) || !Array.isArray(value.plans)) return [];

  return value.plans.flatMap((item): PlanLink[] => {
    if (
      !isRecord(item) ||
      typeof item.id !== 'string' ||
      typeof item.url !== 'string' ||
      typeof item.summary !== 'string'
    ) {
      return [];
    }

    try {
      const url = new URL(item.url);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return [];
      return [{ id: item.id, url: url.toString(), summary: item.summary }];
    } catch {
      return [];
    }
  });
}

/** Клиент существующего HTTP API планировщика Cognidoc. */
export class ServerClient {
  async listPlans(serverUrl: string): Promise<PlanLink[]> {
    let endpoint: URL;

    try {
      endpoint = new URL('/api/builds', serverUrl);
    } catch {
      throw new Error(`Некорректный адрес сервера Cognidoc: ${serverUrl}`);
    }

    let response: Response;
    try {
      response = await fetch(endpoint);
    } catch {
      throw new Error(
        `Сервер Cognidoc не отвечает: ${endpoint.origin}. Проверьте адрес и запустите docs:serve.`,
      );
    }

    if (!response.ok) {
      throw new Error(`Сервер Cognidoc ответил ${response.status} при загрузке списка планов.`);
    }

    return planLinksOf(await response.json());
  }
}