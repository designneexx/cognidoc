import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { config } from '../config.mjs';
import { createGateway } from '../gateway.mjs';

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return 'http://127.0.0.1:' + server.address().port;
}

async function setup(t, reply, overrides = {}) {
  const sent = [];
  const upstream = await listen(
    t,
    createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      sent.push({ path: req.url, headers: req.headers, body: JSON.parse(raw) });
      reply(res, req);
    }),
  );
  const env = {
    GATEWAY_UPSTREAM_URL: upstream + '/internal/chat',
    GATEWAY_MODEL: 'local',
    ...(overrides.GATEWAY_EMBEDDING_MODEL && {
      GATEWAY_EMBEDDING_URL: upstream + '/internal/embed',
    }),
    ...overrides,
  };
  const logs = [];
  const url = await listen(
    t,
    createGateway(config(env), (line) => logs.push(line)),
  );
  const post = (path, data = { userPrompt: 'Привет' }, options = {}) =>
    fetch(url + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(data),
      signal: AbortSignal.timeout(4000),
      ...options,
    });
  return { sent, post, url, logs };
}

const frame = (content, finish_reason = null) =>
  'data: ' +
  JSON.stringify({
    id: 'chat-123',
    model: 'local',
    choices: [{ index: 0, delta: { content, reasoning_content: null }, finish_reason }],
  }) +
  '\r\n\r\n';
const done = 'data: [DONE]\n\n';

test('Ограничение выхода модели сохраняет меньший лимит запроса', async (t) => {
  const { sent, post } = await setup(t, (res) => res.end(frame('ok', 'stop') + done), {
    GATEWAY_MAX_OUTPUT_TOKENS: '16384',
  });
  for (const limit of [18000, 200])
    await (await post('/complete', { userPrompt: 'Привет', max_tokens: limit })).json();
  assert.deepEqual(
    sent.map((item) => item.body.max_tokens),
    [16384, 200],
  );
});

test('Без полного явно указанного URL сервер не запускается', () => {
  for (const url of [
    undefined,
    '',
    'chat',
    'file:///a',
    'http://bad:password@127.0.0.1',
    'http://localhost:3031/complete',
  ]) {
    assert.throws(() => config({ GATEWAY_UPSTREAM_URL: url }), /GATEWAY_UPSTREAM_URL/);
  }
});

test('В журнале видны только обращения к модели без адреса, ключа или промпта', async (t) => {
  const { post, logs, url } = await setup(
    t,
    (res) => res.end(frame('приватный ответ', 'stop') + done),
    {
      GATEWAY_API_KEY: 'test-token',
    },
  );
  await fetch(url + '/health');
  await post('/complete', {});
  await (await post('/complete', { userPrompt: 'приватный запрос' })).json();
  await (await post('/stream')).text();
  assert.equal(logs.length, 2);
  assert.match(logs[0], /^#1 \/complete · HTTP 200 · \d+ мс$/);
  assert.match(logs[1], /^#2 \/stream · HTTP 200 · \d+ мс$/);
});

test('Полный ответ из SSE, UTF-8 между чанками, JSON-режим выключен, причина length и usage сохранены', async (t) => {
  const { sent, post } = await setup(
    t,
    (res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(
        ': heartbeat\r\n\r\ndata: {"choices":[{"delta":{"role":"assistant","content":""}}]}\r\n\r\n',
      );
      const text = Buffer.from(frame('Прив'));
      const split = text.indexOf('П') + 1;
      res.write(text.subarray(0, split));
      setTimeout(() => {
        res.write(text.subarray(split));
        res.write(frame('ет', 'length'));
        res.end(
          'data: {"choices":[],\ndata: "usage":{"prompt_tokens":4,"completion_tokens":2}}\n\n' +
            done,
        );
      }, 15);
    },
    { GATEWAY_API_KEY: 'configured-test-value' },
  );
  const response = await post('/complete', {
    userPrompt: 'Скажи привет',
    systemPrompt: 'На русском',
    model: 'local',
    temperature: 0.3,
    max_tokens: 64000,
    response_format: { type: 'json_object' },
    url: 'http://127.0.0.1:1',
    headers: { Authorization: 'wrong' },
    extra: { stream: false },
  });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.id, 'chat-123');
  assert.equal(data.choices[0].message.content, 'Привет');
  assert.equal(data.choices[0].finish_reason, 'length');
  assert.deepEqual(data.usage, { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].path, '/internal/chat');
  assert.equal(sent[0].headers.authorization, 'Bearer configured-test-value');
  assert.deepEqual(sent[0].body, {
    model: 'local',
    temperature: 0.3,
    max_tokens: 64000,
    stream: true,
    messages: [
      { role: 'system', content: 'На русском' },
      { role: 'user', content: 'Скажи привет' },
    ],
  });
});

test('Поток приходит до конца генерации. Роли и включённый response_format доходят до модели', async (t) => {
  let finish;
  const { sent, post } = await setup(
    t,
    (res) => {
      res.write(frame('Начало'));
      finish = () => res.end(frame('Конец', 'stop') + done);
    },
    { GATEWAY_RESPONSE_FORMAT: '1' },
  );
  const messages = [
    { role: 'system', content: 'Кратко' },
    { role: 'user', content: 'Привет' },
    { role: 'assistant', content: 'Привет!' },
    { role: 'user', content: 'Дальше' },
  ];
  const response = await post('/stream', { messages, response_format: { type: 'json_object' } });
  assert.match(response.headers.get('content-type'), /event-stream/);
  const stream = response.body.pipeThrough(new TextDecoderStream()).getReader();
  assert.match((await stream.read()).value, /Начало/);
  finish();
  let rest = '';
  for (;;) {
    const { value, done } = await stream.read();
    if (done) break;
    rest += value;
  }
  assert.match(rest, /Конец.*"finish_reason":"stop"/);
  assert.ok(rest.endsWith(done));
  assert.deepEqual(sent[0].body.messages, messages);
  assert.deepEqual(sent[0].body.response_format, { type: 'json_object' });
  assert.equal(sent[0].headers.authorization, undefined);
});

test('Совместимый маршрут поддерживает обе формы ответа, включая чистый EOF после finish_reason', async (t) => {
  const { sent, post } = await setup(t, (res) => res.end(frame('ok', 'stop')), {
    GATEWAY_MODEL: '',
  });
  const payload = { messages: [{ role: 'user', content: 'Привет' }], model: 'explicit' };
  const path = '/v1/chat/completions';
  assert.equal((await (await post(path, payload)).json()).choices[0].message.content, 'ok');
  assert.ok((await (await post(path, { ...payload, stream: true })).text()).endsWith(done));
  assert.equal(sent[0].body.model, 'explicit');
  assert.equal(sent[0].body.stream, true);
});

test('Неверный ввод, чужая модель и браузерный Origin не вызывают модель', async (t) => {
  const { url, sent, post } = await setup(t, (res) => res.end());
  assert.deepEqual(await (await fetch(url + '/health')).json(), {
    ok: true,
    service: 'cognidoc-gateway',
    model: 'local',
  });
  for (const input of [
    {},
    { messages: [] },
    { userPrompt: 'a', model: 'other' },
    { messages: [{ role: 'user', content: { url: 'x' } }] },
    { userPrompt: 'a', max_tokens: -1 },
  ]) {
    assert.equal((await post('/complete', input)).status, 400);
  }
  assert.equal(
    (await post('/complete', undefined, { headers: { origin: 'http://127.0.0.1' } })).status,
    403,
  );
  assert.equal((await post('/embeddings')).status, 404);
  assert.equal((await post('/v1/embeddings')).status, 404);
  assert.equal(sent.length, 0);
});

test('Переадресации запрещены, ошибки не содержат тела модели', async (t) => {
  const { sent, post } = await setup(t, (res, req) => {
    if (sent.length === 1) res.writeHead(307, { Location: '/redirect' });
    else res.writeHead(429);
    res.end('sensitive-data');
  });
  const first = await post('/complete');
  assert.equal(first.status, 502);
  assert.equal(sent.length, 1);
  const second = await post('/complete');
  assert.equal(second.status, 429);
  assert.doesNotMatch(await second.text(), /sensitive-data/);
});

test('Оборванный или ошибочный SSE не превращается в успешный результат', async (t) => {
  const { sent, post } = await setup(t, (res) => {
    res.end(
      frame('часть') + (sent.length === 1 ? '' : 'data: {"error":"sensitive-data"}\n\n' + done),
    );
  });
  assert.equal((await post('/complete')).status, 502);
  const text = await (await post('/stream')).text();
  assert.match(text, /"error"/);
  assert.doesNotMatch(text, /sensitive-data|\[DONE\]/);
});

test('Таймаут распространяется на чтение тела ответа', async (t) => {
  const { post } = await setup(t, (res) => res.write(frame('часть')), {
    GATEWAY_TIMEOUT_MS: '100',
  });
  assert.equal((await post('/complete')).status, 504);
});

test('Отключение клиента закрывает запрос к модели', { timeout: 4000 }, async (t) => {
  let closed;
  const { post } = await setup(t, (res) => {
    closed = once(res, 'close');
    res.write(frame('часть'));
  });
  const signal = new AbortController();
  const response = await post('/stream', undefined, { signal: signal.signal });
  await response.body.getReader().read();
  signal.abort();
  await closed;
});

const vectors = {
  GATEWAY_EMBEDDING_MODEL: 'local-embed',
  GATEWAY_EMBEDDING_DIMENSIONS: '2',
  GATEWAY_API_KEY: 'local-token',
};
const batch = { model: 'local-embed', dimensions: 2, input: ['первый', 'второй'] };
const first = { index: 0, embedding: [-0.1, 0.2] };
const second = { index: 1, embedding: [0, 0.7] };

test('При настройке эмбеддингов проверяются URL, модель и размерность', () => {
  const env = {
    GATEWAY_UPSTREAM_URL: 'https://example.test/chat',
    GATEWAY_EMBEDDING_URL: 'https://example.test/embed',
    ...vectors,
  };
  for (const url of [
    'ftp://example.test',
    'https://user:pass@example.test',
    'http://127.0.0.1:3031/embeddings',
  ])
    assert.throws(() => config({ ...env, GATEWAY_EMBEDDING_URL: url }), /GATEWAY_EMBEDDING_URL/);
  assert.throws(() => config({ ...env, GATEWAY_EMBEDDING_MODEL: ' ' }), /GATEWAY_EMBEDDING_MODEL/);
  for (const size of [undefined, '', '-1', '1.5', 'Infinity'])
    assert.throws(
      () => config({ ...env, GATEWAY_EMBEDDING_DIMENSIONS: size }),
      /GATEWAY_EMBEDDING_DIMENSIONS/,
    );
  assert.equal(config({ ...env, GATEWAY_EMBEDDING_URL: '' }).embeddingUrl, undefined);
});

test('Оба маршрута эмбеддингов сохраняют порядок, скрывают лишние поля и не меняют чат', async (t) => {
  const { sent, post, url, logs } = await setup(
    t,
    (res, req) => {
      if (req.url === '/internal/chat') return res.end(frame('ok', 'stop') + done);
      res.end(
        JSON.stringify({
          model: batch.model,
          data: [{ ...second, extra: 'скрыто' }, first],
          private: 'скрыто',
        }),
      );
    },
    vectors,
  );
  assert.deepEqual(await (await fetch(url + '/health')).json(), {
    ok: true,
    service: 'cognidoc-gateway',
    model: 'local',
    embeddingModel: batch.model,
    dimensions: 2,
  });
  assert.equal(sent.length, 0);
  for (const path of ['/embeddings', '/v1/embeddings']) {
    const response = await post(path, {
      ...batch,
      url: 'http://127.0.0.1:1',
      headers: { Authorization: 'wrong' },
      stream: true,
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { model: batch.model, data: [first, second] });
    const request = sent.at(-1);
    assert.equal(request.path, '/internal/embed');
    assert.equal(request.headers.authorization, 'Bearer local-token');
    assert.equal(request.headers.accept, 'application/json');
    assert.deepEqual(request.body, batch);
  }
  assert.equal((await (await post('/complete')).json()).choices[0].message.content, 'ok');
  assert.equal(sent.length, 3);
  assert.doesNotMatch(logs.join(' '), /local-token|первый|второй|скрыто/);
});

test('Неверные параметры или Origin не приводят к запросу эмбеддингов', async (t) => {
  const { sent, post } = await setup(t, (res) => res.end(), vectors);
  for (const changes of [
    { dimensions: 1 },
    { dimensions: '2' },
    { dimensions: undefined },
    { model: 'local' },
    { model: undefined },
    { input: [] },
    { input: 'один' },
    { input: ['один', false] },
    { input: [' '] },
  ])
    assert.equal((await post('/embeddings', { ...batch, ...changes })).status, 400);
  assert.equal(
    (await post('/embeddings', batch, { headers: { origin: 'http://localhost' } })).status,
    403,
  );
  assert.equal(sent.length, 0);
});

test('Шлюз отклоняет неподходящую модель, неполную пачку, ошибки индексов и векторов', async (t) => {
  const invalid = [
    { model: 'wrong', data: [first, second] },
    { data: [first] },
    { data: [first, first] },
    ...[-1, 0.5, 2, '1'].map((index) => ({ data: [first, { ...second, index }] })),
    ...[[0], [0, '1'], [null, 1]].map((embedding) => ({ data: [first, { ...second, embedding }] })),
  ];
  const { sent, post } = await setup(
    t,
    (res) => res.end(JSON.stringify(invalid[sent.length - 1])),
    vectors,
  );
  for (const _ of invalid) assert.equal((await post('/embeddings', batch)).status, 502);
});

test('Эмбеддинги не следуют редиректам и не раскрывают тело ошибок', async (t) => {
  const { sent, post, logs } = await setup(
    t,
    (res) => {
      if (sent.length === 1) res.writeHead(307, { Location: '/redirect' });
      if (sent.length === 2) res.writeHead(403);
      res.end('local-token');
    },
    vectors,
  );
  for (const status of [502, 403, 502]) {
    const response = await post('/embeddings', batch);
    assert.equal(response.status, status);
    assert.doesNotMatch(await response.text(), /local-token/);
  }
  assert.equal(sent.length, 3);
  assert.doesNotMatch(logs.join(' '), /local-token/);
});

test('Таймаут прерывает загрузку ответа с векторами', async (t) => {
  const { post } = await setup(t, (res) => res.write('{"data":['), {
    ...vectors,
    GATEWAY_TIMEOUT_MS: '100',
  });
  assert.equal((await post('/embeddings', batch)).status, 504);
});

test('Отключение клиента отменяет вызов эмбеддингов', { timeout: 4000 }, async (t) => {
  const controller = new AbortController();
  let closed;
  const { post } = await setup(
    t,
    (res) => {
      closed = once(res, 'close');
      res.write('{"data":[');
      controller.abort();
    },
    vectors,
  );
  await assert.rejects(post('/embeddings', batch, { signal: controller.signal }), {
    name: 'AbortError',
  });
  await closed;
});
