import { createHash } from 'node:crypto';
import { getEncoding } from 'js-tiktoken';

const CACHE_ENTRIES = 128;
const TOKEN_CHUNK_CHARS = 512;
const cachedCounts = new Map<string, number>();
let encoders: ReturnType<typeof getEncoding>[] | undefined;

/**
 * Консервативная оценка по двум распространённым кодировкам OpenAI.
 * Это не точный токенизатор произвольной модели; запас окна учитывается отдельно.
 * В кэше только хеши и числа: исходники не удерживаются между запросами.
 */
export function estimateContextTokens(text: string): number {
  if (!text) return 0;
  const key = createHash('sha256').update(text).digest('hex');
  const cached = cachedCounts.get(key);
  if (cached !== undefined) {
    cachedCounts.delete(key);
    cachedCounts.set(key, cached);
    return cached;
  }
  encoders ??= [getEncoding('cl100k_base'), getEncoding('o200k_base')];
  const count = text.length > TOKEN_CHUNK_CHARS ? countChunks(text) : countSmall(text);
  cachedCounts.set(key, count);
  if (cachedCounts.size > CACHE_ENTRIES) cachedCounts.delete(cachedCounts.keys().next().value!);
  return count;
}

function countSmall(text: string): number {
  // Последовательности вроде <|endoftext|> в исходнике — обычный текст.
  return Math.max(...encoders!.map((encoder) => encoder.encode(text, [], []).length));
}

/** BPE над огромной одной строкой дорог; независимые порции не дают скидку на их стыках. */
function countChunks(text: string): number {
  let count = 0;
  for (let start = 0; start < text.length;) {
    let end = Math.min(text.length, start + TOKEN_CHUNK_CHARS);
    const previous = text.charCodeAt(end - 1);
    if (end < text.length && previous >= 0xd800 && previous <= 0xdbff) end--;
    count += estimateContextTokens(text.slice(start, end));
    start = end;
  }
  return count;
}

/** Оценивает весь запрос вместе с обрамлением сообщений и приглашением к ответу. */
export function estimateContextMessagesTokens(messages: readonly { content: string }[]): number {
  return messages.reduce((total, message) => total + estimateContextTokens(message.content) + 8, 3);
}

/** Четверть окна под ответ, не меньше 2000 токенов и не больше половины окна. */
export function contextReserveTokens(window: number): number {
  if (!Number.isFinite(window) || window <= 0) return 0;
  return Math.min(Math.max(2000, Math.floor(window * 0.25)), Math.max(1, Math.floor(window / 2)));
}

/** Бюджет входа после резерва ответа и 10% запаса на отличие токенизатора провайдера. */
export function contextInputTokens(window: number, maxTokens?: number): number {
  if (!Number.isFinite(window) || window <= 0) return Number.POSITIVE_INFINITY;
  const output =
    maxTokens !== undefined && Number.isFinite(maxTokens) && maxTokens > 0
      ? Math.ceil(maxTokens)
      : contextReserveTokens(window);
  return Math.max(0, Math.floor(window - output - Math.ceil(window * 0.1)));
}
