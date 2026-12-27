import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLocalLlm, type LocalLlmOptions } from '../../../../integrations/local-llm.ts';
import { loadInNode } from './subprocess';

const servers: Server[] = [];
type RequestBody = Record<string, unknown>;
type Handler = (body: RequestBody, request: IncomingMessage, response: ServerResponse) => void;

async function fixture(
  handle: Handler,
  timeoutMs = 1000,
  messages = false,
  options: Pick<LocalLlmOptions, 'embeddings' | 'maxTokens'> = {},
) {
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += String(chunk);
    handle(JSON.parse(body) as RequestBody, request, response);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No test address');
  return createLocalLlm({
    baseURL: `http://127.0.0.1:${address.port}`,
    model: 'local-test',
    timeoutMs,
    messages,
    ...options,
  });
}

function completion(response: ServerResponse, text: string, finish = 'stop') {
  response.setHeader('Content-Type', 'application/json');
  response.end(
    JSON.stringify({
      model: 'served-model',
      choices: [{ message: { content: text }, finish_reason: finish }],
      usage: { prompt_tokens: 10, completion_tokens: 4 },
    }),
  );
}

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
});

describe('корневой конфиг Cognidoc', () => {
  it('подключает всем ролям одну модель и включает согласованный семантический поиск', () => {
    vi.stubEnv('COGNIDOC_GATEWAY_URL', 'http://127.0.0.1:3031');
    vi.stubEnv('COGNIDOC_MODEL', 'test-chat');
    vi.stubEnv('COGNIDOC_EMBEDDINGS', undefined);
    vi.stubEnv('COGNIDOC_EMBED_MODEL', 'test-vector');
    vi.stubEnv('COGNIDOC_EMBED_DIMENSIONS', '384');
    vi.stubEnv('COGNIDOC_MAX_TOKENS', '1000');
    expect(loadInNode(process.cwd())).toMatchObject({
      ok: true,
      settings: {
        core: { models: { fast: 'test-chat', heavy: 'test-chat' } },
        rag: {
          models: { router: 'test-chat', answer: 'test-chat', heavy: 'test-chat' },
          database: { searchMode: 'semantic' },
          embedding: { model: 'test-vector', dimensions: 384 },
        },
      },
    });
  });

  it('отключает порт эмбеддингов вместе с поиском и отклоняет опечатки', () => {
    vi.stubEnv('COGNIDOC_EMBEDDINGS', 'false');
    vi.stubEnv('COGNIDOC_EMBED_DIMENSIONS', 'unused');
    const result = loadInNode(process.cwd());
    expect(result).toMatchObject({
      ok: true,
      settings: { rag: { database: { searchMode: 'lexical' } } },
    });
    expect(result).not.toHaveProperty('settings.rag.embedding');
    vi.stubEnv('COGNIDOC_EMBEDDINGS', 'flase');
    expect(loadInNode(process.cwd())).toMatchObject({
      ok: false,
      message: expect.stringContaining('COGNIDOC_EMBEDDINGS'),
    });
  });
});

describe('локальный complete/stream транспорт', () => {
  it('ключ Core стабилен для одного шлюза и учитывает модель и предел ответа', () => {
    const options = { baseURL: 'http://localhost:3031', model: 'chat', maxTokens: 400 };
    const key = (override: Partial<LocalLlmOptions>) =>
      createLocalLlm({ ...options, ...override }).core.nodeResearchKey;
    const actual = key({});
    expect(actual).toBeTruthy();
    expect(key({ baseURL: 'http://127.0.0.1:3031/', timeoutMs: 4000 })).toBe(actual);
    expect(key({ baseURL: 'http://127.0.0.1:3032' })).not.toBe(actual);
    expect(key({ model: 'model-b' })).not.toBe(actual);
    expect(key({ maxTokens: 401 })).not.toBe(actual);
  });

  it('ограничивает core, RAG и SSE одним потолком и сохраняет меньший лимит', async () => {
    const limits: unknown[] = [];
    const llm = await fixture(
      (body, req, res) => {
        limits.push(body.max_tokens);
        if (req.url === '/stream') {
          res.setHeader('Content-Type', 'text/event-stream');
          res.end('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n');
        } else completion(res, 'ok');
      },
      1000,
      true,
      { maxTokens: 300 },
    );
    const request = { model: 'other', messages: [{ role: 'user' as const, content: 'ok' }] };
    await llm.core.complete({
      role: 'engineer',
      tier: 'fast',
      user: 'ok',
      system: '',
      json: false,
      maxTokens: 500,
    });
    await llm.rag.complete(request);
    await llm.rag.complete({ ...request, maxTokens: 50 });
    await llm.rag.stream!({ ...request, maxTokens: 400 }, () => {});
    expect(limits).toEqual([300, 300, 50, 300]);
    expect(llm.gateway.maxTokens).toBe(300);
  });

  it('проверяет параметры до первого обращения и позволяет отключить эмбеддинги', () => {
    const options = { baseURL: 'http://localhost:3031', model: 'chat' };
    expect(createLocalLlm(options).embedding).toBeUndefined();
    expect(createLocalLlm({ ...options, embeddings: false }).embedding).toBeUndefined();
    for (const value of [0, NaN, -2, 1.5]) {
      expect(() => createLocalLlm({ ...options, maxTokens: value })).toThrow('maxTokens');
      expect(() =>
        createLocalLlm({ ...options, embeddings: { model: 'v', dimensions: value } }),
      ).toThrow('embeddings.dimensions');
    }
    expect(() => createLocalLlm({ ...options, embeddings: { model: ' ', dimensions: 2 } })).toThrow(
      'embeddings.model',
    );
  });

  it('отправляет пачку одним запросом на тот же шлюз, пустую пропускает', async () => {
    const embeddings = { model: 'vec', dimensions: 2 };
    const input = ['один', 'два'];
    const requests: unknown[] = [];
    const llm = await fixture(
      (body, req, res) => {
        requests.push([req.url, body]);
        res.end(
          JSON.stringify({
            model: 'vec',
            data: [
              { index: 0, embedding: [1, 0] },
              { index: 1, embedding: [0, 1] },
            ],
          }),
        );
      },
      1000,
      true,
      { embeddings, maxTokens: 42 },
    );
    expect(await llm.embedding!.embed([])).toEqual([]);
    expect(await llm.embedding!.embed(input)).toEqual([
      [1, 0],
      [0, 1],
    ]);
    expect(requests).toEqual([['/v1/embeddings', { ...embeddings, input }]]);
  });

  it('отклоняет повреждённые векторы и не перенаправляет запросы', async () => {
    const valid = { index: 0, embedding: [1, 0] };
    const replies = [
      { model: 'other', data: [valid] },
      { model: 'vec', data: [] },
      { model: 'vec', data: [{ ...valid, index: 1 }] },
      { model: 'vec', data: [{ index: 0, embedding: [1] }] },
      { model: 'vec', data: [{ index: 0, embedding: [1, null] }] },
    ];
    let calls = 0;
    const llm = await fixture(
      (_body, _req, res) => {
        const reply = replies[calls++];
        if (!reply) res.writeHead(307, { Location: '/other' });
        res.end(JSON.stringify(reply));
      },
      1000,
      true,
      { embeddings: { model: 'vec', dimensions: 2 } },
    );
    for (let i = 0; i <= replies.length; i++)
      await expect(llm.embedding!.embed(['текст'])).rejects.toThrow();
    expect(calls).toBe(replies.length + 1);
  });

  it('отклоняет внешний сервер, подмену хоста, пустую модель и лишние поля адреса', () => {
    for (const baseURL of [
      'https://example.org',
      'http://127.0.0.1@other.test',
      'http://localhost?key=x',
    ])
      expect(() => createLocalLlm({ baseURL, model: 'local' })).toThrow();
    expect(() => createLocalLlm({ baseURL: 'http://127.0.0.1', model: ' ' })).toThrow();
  });

  it('сохраняет messages без склеивания и использует только заданную в конфиге модель', async () => {
    const messages = [
      { role: 'system' as const, content: 'Задача' },
      { role: 'assistant' as const, content: 'Готово' },
      { role: 'user' as const, content: 'Проверить' },
    ];
    const provider = await fixture(
      (body, _req, response) => {
        expect(body).toEqual({ model: 'local-test', messages });
        completion(response, 'ok');
      },
      1000,
      true,
    );
    await provider.rag.complete({ model: 'unexpected', messages });
  });

  it('не следует перенаправлениям шлюза', async () => {
    let calls = 0;
    const provider = await fixture((_body, _req, response) => {
      calls++;
      response.writeHead(307, { Location: '/other' });
      response.end();
    });
    await expect(provider.rag.complete({ model: 'local-test', messages: [] })).rejects.toThrow();
    expect(calls).toBe(1);
  });

  it('передаёт core промпты, JSON, лимит и возвращает расход и причину остановки', async () => {
    const provider = await fixture((body, request, response) => {
      expect(request.method).toBe('POST');
      expect(request.url).toBe('/complete');
      expect(request.headers['content-type']).toBe('application/json');
      expect(body).toEqual({
        userPrompt: 'Исходник',
        systemPrompt: 'Системный',
        model: 'local-test',
        max_tokens: 120,
        response_format: { type: 'json_object' },
      });
      completion(response, '{"a":1}', 'length');
    });
    expect(
      await provider.core.complete({
        role: 'engineer',
        tier: 'fast',
        system: 'Системный',
        user: 'Исходник',
        json: true,
        maxTokens: 120,
      }),
    ).toEqual({
      text: '{"a":1}',
      model: 'served-model',
      finishReason: 'length',
      usage: { promptTokens: 10, completionTokens: 4 },
    });
  });

  it('сохраняет историю RAG с ролями и не включает JSON для обычного текста', async () => {
    const provider = await fixture((body, request, response) => {
      expect(request.url).toBe('/complete');
      expect(body).toEqual({
        model: 'local-test',
        systemPrompt: 'Первый\n\nВторой',
        userPrompt: 'USER:\nВопрос\n\nASSISTANT:\nОтвет\n\nUSER:\nУточнение',
      });
      completion(response, 'Продолжение');
    });
    const result = await provider.rag.complete({
      model: 'chat-model',
      messages: [
        { role: 'system', content: 'Первый' },
        { role: 'user', content: 'Вопрос' },
        { role: 'assistant', content: 'Ответ' },
        { role: 'system', content: 'Второй' },
        { role: 'user', content: 'Уточнение' },
      ],
    });
    expect(result).toEqual({ text: 'Продолжение', stop: 'stop' });
  });

  it('собирает SSE из разделённых байтов UTF-8, CRLF, комментариев и многострочного data', async () => {
    const provider = await fixture((body, request, response) => {
      expect(request.url).toBe('/stream');
      expect(body.userPrompt).toBe('Привет');
      response.setHeader('Content-Type', 'text/event-stream');
      const data =
        ': ping\r\n\r\ndata: {"choices":[{"delta":{"role":"assistant"}}]}\r\n\r\n' +
        'data: {"choices":\r\ndata: [{"delta":{"content":"Кот 🐈"}}]}\r\n\r\n' +
        'data: {"choices":[{"delta":{"content":" спит"},"finish_reason":"length"}]}\r\n\r\n' +
        'data: {"choices":[],"usage":{"prompt_tokens":1,"completion_tokens":2}}\r\n\r\ndata: [DONE]\r\n\r\n';
      const bytes = Buffer.from(data);
      let index = 0;
      const write = () => {
        if (index === bytes.length) {
          response.end();
          return;
        }
        response.write(bytes.subarray(index, ++index));
        setImmediate(write);
      };
      write();
    });
    const deltas: string[] = [];
    const result = await provider.rag.stream!(
      { model: 'local-test', messages: [{ role: 'user', content: 'Привет' }] },
      (text) => deltas.push(text),
    );
    expect(deltas).toEqual(['Кот 🐈', ' спит']);
    expect(result).toEqual({ text: 'Кот 🐈 спит', stop: 'length' });
  });

  it('не выдаёт обрыв потока за готовый ответ', async () => {
    const provider = await fixture((_body, _request, response) => {
      response.setHeader('Content-Type', 'text/event-stream');
      response.end('data: {"choices":[{"delta":{"content":"Начало"}}]}\n\n');
    });
    await expect(
      provider.rag.stream!(
        { model: 'local-test', messages: [{ role: 'user', content: 'Начни' }] },
        () => {},
      ),
    ).rejects.toThrow('оборвался до [DONE]');
  });

  it('возвращает ошибку провайдера из SSE', async () => {
    const provider = await fixture((_body, _request, response) => {
      response.setHeader('Content-Type', 'text/event-stream');
      response.end('data: {"error":{"message":"Модель недоступна"}}\n\n');
    });
    await expect(
      provider.rag.stream!({ model: 'local-test', messages: [] }, () => {}),
    ).rejects.toThrow('Модель недоступна');
  });

  it('передаёт HTTP-ошибку без попытки обратиться к другому серверу', async () => {
    let calls = 0;
    const provider = await fixture((_body, _request, response) => {
      calls++;
      response.writeHead(503);
      response.end('Unavailable');
    });
    await expect(provider.rag.complete({ model: 'local-test', messages: [] })).rejects.toThrow(
      'HTTP 503 Unavailable',
    );
    expect(calls).toBe(1);
  });

  it('отвергает ответ без message.content', async () => {
    const provider = await fixture((_body, _request, response) => response.end('{"choices":[]}'));
    await expect(provider.rag.complete({ model: 'local-test', messages: [] })).rejects.toThrow(
      'message.content',
    );
  });

  it('отмена прерывает чтение потока, а не только ожидающий интерфейс', async () => {
    const controller = new AbortController();
    const provider = await fixture((_body, _request, response) => {
      response.setHeader('Content-Type', 'text/event-stream');
      response.write('data: {"choices":[{"delta":{"content":"Первая часть"}}]}\n\n');
    });
    const pending = provider.rag.stream!(
      { model: 'local-test', messages: [], signal: controller.signal },
      () => controller.abort(),
    );
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('ограничивает ожидание полного ответа таймаутом', async () => {
    const provider = await fixture(() => {}, 30);
    await expect(
      provider.rag.complete({ model: 'local-test', messages: [] }),
    ).rejects.toMatchObject({ name: 'TimeoutError' });
  });
});
