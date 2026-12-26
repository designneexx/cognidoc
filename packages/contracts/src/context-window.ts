import { createHash } from 'node:crypto';
import { getEncoding } from 'js-tiktoken';
import type { TokenBudget } from './settings.js';

const CACHE_ENTRIES = 128;
const TOKEN_CHUNK_CHARS = 512;
const cachedCounts = new Map<string, number>();
let encoders: ReturnType<typeof getEncoding>[] | undefined;

export type CallBudgetInput = {
  contextTokens: number;
  budget?: TokenBudget;
};

export type CallBudgetOptions = {
  /** Exact model name. Model-specific window/caps can only tighten shared caps. */
  model?: string;
  /** Stage output ceiling, for example a planner or summary call limit. */
  maxTokens?: number;
  /** Estimated input tokens for this fully assembled call, when available. */
  inputTokens?: number;
  /** Stage-specific input room kept for a follow-up repair request. */
  inputReserveTokens?: number;
  /** Preparing input may ignore the request cap only when adaptive is disabled. */
  forMaterial?: boolean;
  /** Minimum viable response size required by this stage. */
  minOutputTokens?: number;
};

export type CallBudgetDecision = {
  /** Configured physical context window, or 0 when unknown. */
  windowTokens: number;
  /** Effective total input + output ceiling, or 0 when unlimited. */
  requestTokens: number;
  /** Available input after output allocation and safety reserve. Infinity when unlimited. */
  inputTokens: number;
  /** Output ceiling to send to the provider, or 0 when the provider decides. */
  maxTokens: number;
  safetyTokens: number;
  adaptive: boolean;
  feasible: boolean;
};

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

/**
 * Resolve the request budget once for the model and stage that will receive the call.
 * Legacy maxTokens remains a stage/output ceiling. requestTokens caps input plus output.
 */
export function resolveCallBudget(
  input: CallBudgetInput,
  options: CallBudgetOptions = {},
): CallBudgetDecision {
  const profile = options.model ? input.budget?.models?.[options.model] : undefined;
  const window = minPositive(input.contextTokens, profile?.contextTokens) ?? 0;
  const adaptive = input.budget?.adaptive ?? input.budget !== undefined;
  const requestCap =
    options.forMaterial && !adaptive
      ? undefined
      : minPositive(input.budget?.requestTokens, profile?.requestTokens);
  const total = minPositive(window, requestCap) ?? 0;
  const safetyRatio = profile?.safetyMargin ?? input.budget?.safetyMargin ?? 0.1;
  const safetyTokens = total ? Math.ceil(total * clamp(safetyRatio, 0, 0.5)) : 0;
  const hardOutputCap = minPositive(input.budget?.maxOutputTokens, profile?.maxOutputTokens);
  // Верхняя граница сама по себе не должна занимать всё окно небольшой модели.
  const requestedOutput = positive(options.maxTokens) ?? contextReserveTokens(total);
  const outputCap = minPositive(requestedOutput, hardOutputCap) ?? 0;
  const usable = total
    ? Math.max(0, total - safetyTokens - (positive(options.inputReserveTokens) ?? 0))
    : Number.POSITIVE_INFINITY;
  const remaining = Math.max(0, usable - (positive(options.inputTokens) ?? 0));
  const maxTokens = Math.min(outputCap, remaining);
  const inputTokens = usable - maxTokens;
  const minOutput = positive(options.minOutputTokens) ?? (total ? 1 : 0);

  return {
    windowTokens: window,
    requestTokens: total,
    inputTokens,
    maxTokens,
    safetyTokens,
    adaptive,
    feasible: maxTokens === 0 ? minOutput === 0 : maxTokens >= minOutput,
  };
}

function positive(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) && value > 0 ? Math.ceil(value) : undefined;
}

function minPositive(...values: (number | undefined)[]): number | undefined {
  const finite = values.map(positive).filter((value): value is number => value !== undefined);
  return finite.length ? Math.min(...finite) : undefined;
}

function clamp(value: number, low: number, high: number): number {
  return Number.isFinite(value) ? Math.max(low, Math.min(value, high)) : low;
}
