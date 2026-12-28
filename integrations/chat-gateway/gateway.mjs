import { createServer } from 'node:http';
import { callEmbeddings, callModel } from './upstream.mjs';
import { relay } from './sse.mjs';

const routes = ['/complete', '/stream', '/v1/chat/completions'];
const embeddingRoutes = ['/embeddings', '/v1/embeddings'];
const jsonType = 'application/json; charset=utf-8';
const maxBytes = 4 * 1024 * 1024;

function fail(res, status, message) {
  if (res.destroyed || res.writableEnded) return;
  const error = JSON.stringify({ error: { message } });
  if (res.headersSent) return res.end('data: ' + error + '\n\n');
  res.writeHead(status, { 'Content-Type': jsonType });
  res.end(error);
}

function payload(input, settings) {
  const model = input.model ?? settings.model;
  if (typeof model !== 'string' || !model.trim() || (settings.model && settings.model !== model))
    throw new Error();
  let messages = input.messages;
  if (messages === undefined) {
    messages = [];
    if (input.systemPrompt !== undefined)
      messages.push({ role: 'system', content: input.systemPrompt });
    messages.push({ role: 'user', content: input.userPrompt });
  }
  if (!Array.isArray(messages) || !messages.length) throw new Error();
  const body = {
    model,
    messages: messages.map(({ role, content }) => {
      if (!['system', 'assistant', 'user'].includes(role) || typeof content !== 'string')
        throw new Error();
      return { role, content };
    }),
    temperature: input.temperature ?? 0,
    max_tokens: input.max_tokens ?? 8192,
    stream: true,
  };
  if (
    !Number.isSafeInteger(body.max_tokens) ||
    body.max_tokens < 1 ||
    !Number.isFinite(body.temperature)
  )
    throw new Error();
  if (settings.outputLimit) body.max_tokens = Math.min(body.max_tokens, settings.outputLimit);
  for (const key of ['top_p', 'frequency_penalty', 'presence_penalty', 'seed']) {
    if (Number.isFinite(input[key])) body[key] = input[key];
  }
  if (
    typeof input.stop === 'string' ||
    (Array.isArray(input.stop) && input.stop.every((s) => typeof s === 'string'))
  )
    body.stop = input.stop;
  if (settings.responseFormat && input.response_format?.type === 'json_object')
    body.response_format = { type: 'json_object' };
  return body;
}

function embeddingPayload({ model, dimensions, input }, settings) {
  if (
    !settings.embeddingModel ||
    model !== settings.embeddingModel ||
    !Number.isSafeInteger(dimensions) ||
    dimensions < 1 ||
    dimensions !== settings.embeddingDimensions ||
    !Array.isArray(input) ||
    !input.length ||
    input.some((text) => typeof text !== 'string' || !text.trim())
  )
    throw new Error();
  return { model, dimensions, input };
}

// Каждый текст должен получить ровно один вектор. Порядок выдачи модели произвольный.
function embeddingResponse(result, { model, dimensions, input }) {
  if (
    (result.model !== undefined && result.model !== model) ||
    !Array.isArray(result.data) ||
    result.data.length !== input.length
  )
    throw new Error();
  const data = new Array(input.length);
  for (const { index, embedding } of result.data) {
    if (
      !Number.isInteger(index) ||
      index < 0 ||
      index >= data.length ||
      data[index] ||
      !Array.isArray(embedding) ||
      embedding.length !== dimensions ||
      !embedding.every(Number.isFinite)
    )
      throw new Error();
    data[index] = { index, embedding };
  }
  return { model, data };
}

async function handle(req, res, settings, calls) {
  res.setHeader('Cache-Control', 'no-store');
  const port = req.socket.localPort;
  if (req.headers.origin || !['127.0.0.1:' + port, 'localhost:' + port].includes(req.headers.host))
    return fail(res, 403, 'Обращайтесь через локальный сервер Cognidoc');
  if (req.url === '/health' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': jsonType });
    // Только публичные возможности. Адреса и ключи остаются в процессе шлюза.
    return res.end(
      JSON.stringify({
        ok: true,
        service: 'cognidoc-gateway',
        model: settings.model || undefined,
        maxOutputTokens: settings.outputLimit,
        embeddingModel: settings.embeddingModel,
        dimensions: settings.embeddingDimensions,
      }),
    );
  }
  const embeddings = settings.embeddingUrl && embeddingRoutes.includes(req.url);
  if (!embeddings && !routes.includes(req.url)) return fail(res, 404, 'Нет такого метода');
  if (req.method !== 'POST') return fail(res, 405, 'Используйте POST');
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json')
    return fail(res, 415, 'Ожидается application/json');

  let body;
  let stream;
  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > maxBytes) return fail(res, 413, 'Запрос больше 4 МиБ');
      chunks.push(chunk);
    }
    const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    body = embeddings ? embeddingPayload(input, settings) : payload(input, settings);
    stream = req.url === '/stream' || (req.url === '/v1/chat/completions' && input.stream === true);
  } catch {
    if (embeddings) return fail(res, 400, 'Проверьте model, dimensions и массив строк input');
    return fail(res, 400, 'Проверьте модель, messages или userPrompt и параметры генерации');
  }

  if (res.destroyed) return;
  const controller = new AbortController();
  const { signal } = controller;
  res.once('close', () => controller.abort());
  const timeout = setTimeout(() => controller.abort(), settings.timeoutMs);
  const id = ++calls.total;
  const start = Date.now();
  let outcome = '';
  try {
    const send = embeddings ? callEmbeddings : callModel;
    const result = await send(settings, body, signal);
    if (!result.ok) {
      await result.body?.cancel();
      return fail(
        res,
        result.status >= 400 ? result.status : 502,
        'Сервер модели вернул HTTP ' + result.status,
      );
    }
    if (embeddings) {
      const vectors = embeddingResponse(await result.json(), body);
      res.writeHead(200, { 'Content-Type': jsonType });
      return res.end(JSON.stringify(vectors));
    }
    await relay(result.body, body.model, stream, res, signal);
  } catch {
    outcome = res.destroyed ? 'отмена' : signal.aborted ? 'таймаут' : 'ошибка';
    if (signal.aborted) return fail(res, 504, 'Время ожидания модели истекло');
    if (embeddings)
      return fail(res, 502, 'Ошибка соединения или неверный ответ модели эмбеддингов');
    return fail(res, 502, 'Ошибка соединения с моделью или незавершённый ответ SSE');
  } finally {
    clearTimeout(timeout);
    const status = res.headersSent ? res.statusCode : '—';
    calls.log(
      `#${id} ${req.url} · HTTP ${status} · ${Date.now() - start} мс` +
        (outcome && ' · ' + outcome),
    );
  }
}

export function createGateway(settings, log = () => {}) {
  const calls = { total: 0, log };
  return createServer({ requestTimeout: 30000 }, (req, res) => {
    handle(req, res, settings, calls).catch(() => fail(res, 500, 'Ошибка шлюза'));
  });
}
