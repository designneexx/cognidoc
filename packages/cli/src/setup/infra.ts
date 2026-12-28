import { createParser } from 'eventsource-parser';
import { gatewayOrigin } from './infraNetwork';

export { gatewayOrigin, isPortFree } from './infraNetwork';
export { dockerAvailable, probeDatabase, setupDatabase, startDatabase } from './infraDatabase';
export { setupGateway, startGateway } from './infraGateway';

export type GatewayOptions = {
  url: string;
  model: string;
  embedding?: { model: string; dimensions: number };
  maxOutputTokens?: number;
  upstream?: string;
  key?: string;
  embeddingUrl?: string;
};

export type GatewayStatus = {
  ok: boolean;
  reachable: boolean;
  complete?: boolean;
  stream?: boolean;
  embedding?: boolean;
  message: string;
  model?: string;
  embeddingModel?: string;
  embeddingsConfigured?: boolean;
  dimensions?: number;
  maxOutputTokens?: number;
};

// Проверяем тот же протокол, что и при работе RAG. Чанк TCP может содержать
// только часть символа или сразу несколько событий.
async function checkStream(response: Response) {
  if (!response.body) return false;
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let content = false;
  let done = false;
  const parser = createParser({
    maxBufferSize: 256_000,
    onEvent({ data }) {
      if (done) return;
      if (data.trim() === '[DONE]') {
        done = true;
        return;
      }
      const frame = JSON.parse(data);
      if (frame.error || !Array.isArray(frame.choices)) throw Error();
      const delta = frame.choices[0]?.delta;
      if (delta?.refusal || (delta?.content != null && typeof delta.content !== 'string'))
        throw Error();
      if (delta?.content?.trim()) content = true;
    },
  });
  try {
    while (!done) {
      const chunk = await reader.read();
      if (chunk.done) return false;
      parser.feed(decoder.decode(chunk.value, { stream: true }));
    }
    return content;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

const publicName = (name: unknown): name is string =>
  typeof name === 'string' && name.length <= 200 && !!name.trim() && !/\p{Cc}/u.test(name);

/** Ни тела ошибок, ни секреты, ни код проекта в результат диагностики не попадают. */
export async function probeGateway(options: GatewayOptions, live: boolean): Promise<GatewayStatus> {
  const status: GatewayStatus = { ok: false, reachable: false, message: 'Шлюз недоступен.' };
  let origin: string;
  try {
    origin = gatewayOrigin(options.url).origin;
  } catch {
    return { ...status, message: 'Проверьте локальный адрес COGNIDOC_GATEWAY_URL.' };
  }
  try {
    const health = await fetch(origin + '/health', {
      signal: AbortSignal.timeout(2500),
      redirect: 'manual',
    });
    status.reachable = true;
    if (health.ok) {
      const info = await health.json();
      if (info?.ok === true) {
        status.ok = true;
        status.message = 'Шлюз доступен. Вызовы модели не проверялись.';
        if (info.service === 'cognidoc-gateway') status.embeddingsConfigured = false;
        if (publicName(info.model)) status.model = info.model;
        if (Number.isSafeInteger(info.maxOutputTokens) && info.maxOutputTokens > 0)
          status.maxOutputTokens = info.maxOutputTokens;
        if (
          publicName(info.embeddingModel) &&
          Number.isSafeInteger(info.dimensions) &&
          info.dimensions > 0
        ) {
          status.embeddingModel = info.embeddingModel;
          status.dimensions = info.dimensions;
          status.embeddingsConfigured = true;
        }
      } else status.message = 'Не удалось распознать ответ /health.';
    } else {
      await health.body?.cancel();
      status.message = '/health вернул HTTP ' + health.status + '.';
    }
  } catch {
    if (status.reachable) status.message = 'Не удалось прочитать ответ /health.';
  }
  if (!live) return status;

  // У старых совместимых серверов может не быть /health.
  const problems: string[] = [];
  async function check(route: string, payload: object, valid: (r: Response) => Promise<boolean>) {
    const signal = AbortSignal.timeout(30_000);
    try {
      const response = await fetch(origin + route, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal,
        redirect: 'manual',
      });
      status.reachable = true;
      if (!response.ok) {
        await response.body?.cancel();
        problems.push(route + ' HTTP ' + response.status);
        return false;
      }
      if (await valid(response)) return true;
    } catch {
      // Текст ошибки провайдера может включать ключ или URL его API.
    }
    problems.push(route + (signal.aborted ? ' таймаут' : ' нет корректного ответа'));
    return false;
  }
  const sample = 'Reply OK';
  const base = { model: options.model, max_tokens: Math.min(8, options.maxOutputTokens || 8) };
  status.complete = await check('/complete', { ...base, userPrompt: sample }, async (response) => {
    const data = await response.json();
    const message = data?.choices?.[0]?.message;
    return !data?.error && !message?.refusal && !!message?.content?.trim();
  });
  status.stream = await check(
    '/stream',
    { ...base, messages: [{ role: 'user', content: sample }] },
    checkStream,
  );
  const embedding = options.embedding;
  if (embedding) {
    status.embedding = await check(
      '/v1/embeddings',
      { ...embedding, input: ['test'] },
      async (response) => {
        const data = await response.json();
        const row = data?.data?.[0];
        return (
          !data?.error &&
          data?.model === embedding.model &&
          data.data?.length === 1 &&
          row?.index === 0 &&
          Array.isArray(row.embedding) &&
          row.embedding.length === embedding.dimensions &&
          row.embedding.every(Number.isFinite)
        );
      },
    );
  }
  status.ok = !problems.length;
  status.message = status.ok
    ? 'Проверены /complete и /stream' + (embedding ? ' и /v1/embeddings.' : '.')
    : problems.join(', ') + '.';
  return status;
}
