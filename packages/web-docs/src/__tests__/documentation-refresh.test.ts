import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllGlobals();
});

async function freshStore() {
  vi.resetModules();
  return import('../docs/doc');
}

function response(project: string): Response {
  return new Response(JSON.stringify({ project, pages: {}, categories: [] }), {
    headers: { 'X-Source-Root': encodeURIComponent('C:\\work\\project') },
  });
}

describe('данные после подготовки по вопросу', () => {
  it('объединяет загрузки и повторяет запрос после временного отсутствия публикации', async () => {
    const store = await freshStore();
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response('', { status: 404 }))
      .mockResolvedValueOnce(response('готово'));
    vi.stubGlobal('fetch', fetch);

    await Promise.all([store.loadDocumentation(), store.loadDocumentation()]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(store.DOC).toBeUndefined();
    await store.loadDocumentation();
    expect(store.DOC?.project).toBe('готово');
    expect(store.sourceUrl('src/main.ts', 12)).toBe('vscode://file/C:/work/project/src/main.ts:12');
  });

  it('сохраняет загруженные данные, но обновляет их после полного анализа', async () => {
    const store = await freshStore();
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(response('быстро'))
      .mockResolvedValueOnce(response('полно'));
    vi.stubGlobal('fetch', fetch);
    await store.loadDocumentation();
    await store.loadDocumentation();
    expect(fetch).toHaveBeenCalledTimes(1);
    await store.loadDocumentation(true);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(store.DOC?.project).toBe('полно');
  });

  it('после публикации не остаётся на ответе запроса, начатого до неё', async () => {
    const store = await freshStore();
    let resolveFirst!: (value: Response) => void;
    const first = new Promise<Response>((resolve) => {
      resolveFirst = resolve;
    });
    const fetch = vi.fn().mockReturnValueOnce(first).mockResolvedValueOnce(response('полно'));
    vi.stubGlobal('fetch', fetch);
    const initial = store.loadDocumentation();
    const updated = store.loadDocumentation(true);
    const shared = store.loadDocumentation(true);
    expect(updated).toBe(shared);
    resolveFirst(response('быстро'));
    await Promise.all([initial, updated, shared]);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(store.DOC?.project).toBe('полно');
  });
});
