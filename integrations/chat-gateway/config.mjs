import { readFileSync } from 'node:fs';

// Минимальный формат KEY=value без подстановок. Нужен и на Node 18.
function localEnv() {
  let text;
  try {
    text = readFileSync(new URL('./.env', import.meta.url), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw new Error('Не удалось прочитать .env шлюза');
  }
  const result = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^([A-Z][A-Z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) throw new Error('Проверьте формат KEY=value в .env шлюза');
    const [, key, value] = match;
    result[key] = value.replace(/^(['"])(.*)\1$/, '$2');
  }
  return result;
}

function number(value, field, max) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > max) throw new Error('Проверьте ' + field);
  return n;
}

function endpoint(value, field, port) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Укажите полный ' + field + ' в .env шлюза');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash)
    throw new Error(field + ' должен быть HTTP(S) без логина, пароля и фрагмента');
  if (
    url.protocol === 'http:' &&
    Number(url.port || 80) === port &&
    ['127.0.0.1', 'localhost', '0.0.0.0'].includes(url.hostname)
  )
    throw new Error(field + ' указывает на сам шлюз. Укажите адрес модели');
  return url.href;
}

function embeddings(env, port) {
  if (!env.GATEWAY_EMBEDDING_URL?.trim()) return {};
  const embeddingUrl = endpoint(env.GATEWAY_EMBEDDING_URL, 'GATEWAY_EMBEDDING_URL', port);
  const embeddingModel = env.GATEWAY_EMBEDDING_MODEL?.trim();
  if (!embeddingModel) throw new Error('Укажите GATEWAY_EMBEDDING_MODEL в .env шлюза');
  return {
    embeddingUrl,
    embeddingModel,
    embeddingDimensions: number(
      env.GATEWAY_EMBEDDING_DIMENSIONS,
      'GATEWAY_EMBEDDING_DIMENSIONS',
      2147483647,
    ),
  };
}

export function config(env = { ...localEnv(), ...process.env }) {
  const port = number(env.GATEWAY_PORT ?? 3031, 'GATEWAY_PORT', 65535);
  return {
    url: endpoint(env.GATEWAY_UPSTREAM_URL, 'GATEWAY_UPSTREAM_URL', port),
    ...embeddings(env, port),
    apiKey: env.GATEWAY_API_KEY?.trim(),
    model: env.GATEWAY_MODEL?.trim(),
    port,
    outputLimit: env.GATEWAY_MAX_OUTPUT_TOKENS
      ? number(env.GATEWAY_MAX_OUTPUT_TOKENS, 'GATEWAY_MAX_OUTPUT_TOKENS', 2147483647)
      : undefined,
    timeoutMs: number(env.GATEWAY_TIMEOUT_MS ?? 180000, 'GATEWAY_TIMEOUT_MS', 2147483647),
    responseFormat: env.GATEWAY_RESPONSE_FORMAT === '1',
  };
}
