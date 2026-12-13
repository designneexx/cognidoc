import type { ChatRequest, CustomLlmRequest } from '@cognidoc/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadRagConfig } from '../config';
import { createLlm, type Llm } from '../llm';

type Body = { max_tokens?: number; max_completion_tokens?: number; response_format?: unknown };
const config = (contextTokens = 32_768) => ({
  ...loadRagConfig({ contextTokens }),
  apiKey: 'test-key',
  baseURL: 'http://provider.invalid/v1',
});
const request = { model: 'test', messages: [{ role: 'user' as const, content: 'Вопрос' }] };
const methods = ['complete', 'completeFull', 'stream'] as const;
type Method = (typeof methods)[number];

function run(llm: Llm, method: Method) {
  return method === 'stream' ? llm.stream(request, () => {}) : llm[method](request);
}

function failure(field: string): Response {
  return new Response(JSON.stringify({ error: { message: `Unsupported parameter: ${field}` } }), {
    status: 400,
    headers: { 'Content-Type': 'application/json' },
  });
}

function success(stream: boolean): Response {
  return stream
    ? new Response(
        'data: {"choices":[{"delta":{"content":"Ответ"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { 'Content-Type': 'text/event-stream' } },
      )
    : new Response(
        JSON.stringify({ choices: [{ message: { content: 'Ответ' }, finish_reason: 'stop' }] }),
        { headers: { 'Content-Type': 'application/json' } },
      );
}

function transport(reply: (body: Body, attempt: number) => Response) {
  const bodies: Body[] = [];
  const fetch = vi.fn(async (_input: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Body;
    bodies.push(body);
    return reply(body, bodies.length);
  });
  vi.stubGlobal('fetch', fetch);
  return bodies;
}

afterEach(() => vi.unstubAllGlobals());

describe('потолок вывода Вики при окне 32K', () => {
  it.each(methods)(
    '%s передаёт резерв по умолчанию обоим пользовательским портам',
    async (method) => {
      const complete = vi.fn(async (params: ChatRequest) => ({ text: String(params.maxTokens) }));
      const custom = vi.fn(async (params: CustomLlmRequest) => ({
        text: String(params.maxTokens),
      }));
      await run(createLlm(config(), { complete }), method);
      await run(createLlm(config(), undefined, { complete: custom }), method);
      expect(complete.mock.calls[0]?.[0].maxTokens).toBe(8192);
      expect(custom.mock.calls[0]?.[0].maxTokens).toBe(8192);
    },
  );

  it.each(methods)('%s сохраняет резерв при смене имени параметра провайдера', async (method) => {
    const bodies = transport((body) =>
      body.max_tokens ? failure('max_tokens') : success(method === 'stream'),
    );
    await run(createLlm(config()), method);
    expect(bodies).toHaveLength(2);
    expect(bodies[0]?.max_tokens).toBe(8192);
    expect(bodies[1]?.max_completion_tokens).toBe(8192);
    expect(bodies[1]?.max_tokens).toBeUndefined();
  });

  it.each(methods)(
    '%s не отправляет запрос без потолка, если оба поля отвергнуты',
    async (method) => {
      const bodies = transport((body) =>
        failure(body.max_tokens ? 'max_tokens' : 'max_completion_tokens'),
      );
      await expect(run(createLlm(config()), method)).rejects.toThrow(
        'Не удалось задать резерв ответа',
      );
      expect(bodies).toHaveLength(2);
      expect(
        bodies.every((body) => body.max_tokens === 8192 || body.max_completion_tokens === 8192),
      ).toBe(true);
    },
  );

  it.each(methods)('%s сохраняет лимит при отказе и от JSON, и от max_tokens', async (method) => {
    const bodies = transport((body) => {
      if (body.max_tokens) return failure('max_tokens');
      if (body.response_format) return failure('response_format');
      return success(method === 'stream');
    });
    const llm = createLlm(config());
    const params = { ...request, json: true, maxTokens: 2048 };
    await (method === 'stream' ? llm.stream(params, () => {}) : llm[method](params));
    expect(bodies).toHaveLength(3);
    expect(bodies[2]).toMatchObject({ max_completion_tokens: 2048 });
    expect(bodies[2]?.response_format).toBeUndefined();
  });

  it('сохраняет прежний поток без лимита только при незаданном окне', async () => {
    const bodies = transport((body) => {
      if (body.max_tokens) return failure('max_tokens');
      if (body.max_completion_tokens) return failure('max_completion_tokens');
      return success(true);
    });
    await createLlm(config(0)).stream({ ...request, maxTokens: 2048 }, () => {});
    expect(bodies).toHaveLength(3);
    expect(bodies[2]?.max_tokens).toBeUndefined();
    expect(bodies[2]?.max_completion_tokens).toBeUndefined();
  });
});
