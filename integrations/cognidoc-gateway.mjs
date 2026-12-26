// Точка входа для разработки Cognidoc. Автономный шлюз не читает корневой .env.
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { config } from './chat-gateway/config.mjs';
import { createGateway } from './chat-gateway/gateway.mjs';

function upstream(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Задайте OPEN_AI_BASE_URL в корневом .env, включая путь API.');
  }
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)))
  )
    throw new Error(
      'OPEN_AI_BASE_URL должен быть HTTPS или локальным HTTP без параметров и логина.',
    );
  return url.href.replace(/\/+$/, '');
}

async function start() {
  dotenv.config({ path: fileURLToPath(new URL('../.env', import.meta.url)), quiet: true });
  // Загружаем конфиг после dotenv, как CLI и RAG.
  const {
    llm: { gateway, embedding },
  } = await import('../cognidoc.config.mts');
  const api = upstream(process.env.OPEN_AI_BASE_URL);
  const settings = config({
    GATEWAY_PORT: new URL(gateway.baseURL).port || '80',
    GATEWAY_UPSTREAM_URL: api + '/chat/completions',
    GATEWAY_API_KEY: process.env.OPEN_AI_API_KEY,
    GATEWAY_MODEL: gateway.model,
    GATEWAY_MAX_OUTPUT_TOKENS: gateway.maxTokens,
    GATEWAY_TIMEOUT_MS: gateway.timeoutMs,
    GATEWAY_RESPONSE_FORMAT: '1',
    ...(embedding && {
      GATEWAY_EMBEDDING_URL: api + '/embeddings',
      GATEWAY_EMBEDDING_MODEL: embedding.model,
      GATEWAY_EMBEDDING_DIMENSIONS: embedding.dimensions,
    }),
  });
  const server = createGateway(settings, console.log);
  server.listen(settings.port, '127.0.0.1');
  await once(server, 'listening');
  console.log('Шлюз Cognidoc слушает', gateway.baseURL);
  console.log('Чат', settings.model, '· потолок ответа', settings.outputLimit ?? 'не задан');
  console.log(
    embedding ? `Эмбеддинги ${embedding.model} · ${embedding.dimensions}` : 'Поиск без эмбеддингов',
  );
}

start().catch((error) => {
  console.error(
    'Шлюз не запущен.',
    error.code === 'EADDRINUSE'
      ? 'Порт уже занят. Проверьте COGNIDOC_GATEWAY_URL и работающие экземпляры шлюза.'
      : error.message,
  );
  process.exitCode = 1;
});
