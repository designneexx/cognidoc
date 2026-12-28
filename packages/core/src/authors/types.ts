import { resolveCallBudget } from '@cognidoc/contracts';
import { FAST_AUTHORS, modelFor, type AuthorRole, type Config } from '../config';
import type { AuthorProvider, CompletionResult } from '../llm/provider';
import { isAbortError, throwIfAborted } from '../system/io/abort';
import type { Budget } from '../system/io/budget';
import type { Cache, RunArtifacts } from '../system/io/cache';
import {
  JsonExtractionError,
  describeShape,
  extractJson,
  validate,
  type Shape,
} from '../system/io/json';
import { step, warn } from '../system/io/logger';
import { describeXtxt, extractXtxt, XtxtExtractionError } from '../system/io/xtxt';
import { fitAuthorInput } from './inputBudget';

/**
 * AuthorModels. Всё, что здесь, обращается к LLM; всё, что в system/, — нет.
 *
 * Автор описывается декларативно: роль, версия промпта, схема ответа,
 * системная установка и построитель запроса. Вызовом, разбором, проверкой,
 * кэшированием и повторами занимается consult — одинаково для всех восьми ролей.
 */

export type AuthorContext = {
  signal?: AbortSignal;
  config: Config;
  provider: AuthorProvider;
  budget: Budget;
  cache: Cache;
  artifacts: RunArtifacts;
  /** Сбой автора делает опубликованный прогон частичным, даже при fallback. */
  onFailure?: (role: AuthorRole, error: unknown) => void;
};

export type AuthorSpec<In, Out> = {
  role: AuthorRole;
  /** Меняется вместе с промптом: старый кэш обесценивается автоматически. */
  promptVersion: string;
  shape: Shape;
  system: string;
  buildPrompt(input: In): string;
  /** Доводка после валидации: то, что должен решать код, а не модель. */
  finalize?(raw: unknown, input: In): Out;
  /**
   * Над чем идёт работа, человеческими словами: путь файла, имя группы.
   * Без этого сообщение о сбое не привязано ни к чему и бесполезно.
   */
  describe?(input: In): string;
};

const JSON_CONTRACT = [
  '',
  'ФОРМАТ ОТВЕТА.',
  'Верни только JSON. Без пояснений до или после, без markdown-ограждений.',
  'Строго по этой схеме (комментарии /* */ — подсказки, в ответ их не включай):',
].join('\n');

function systemPrompt(
  spec: AuthorSpec<unknown, unknown>,
  format: Config['responseFormat'],
): string {
  if (format === 'xtxt') return `${spec.system}\n${describeXtxt(spec.shape)}`;
  return `${spec.system}\n${JSON_CONTRACT}\n${describeShape(spec.shape)}`;
}

/**
 * Один заход к автору: кэш → вызов → разбор → проверка формы → доводка.
 *
 * Битую форму чиним повторным запросом с перечислением ошибок. Это дешевле,
 * чем ронять прогон на девятой фазе, и честнее, чем угадывать за модель.
 */
export async function consult<In, Out>(
  ctx: AuthorContext,
  spec: AuthorSpec<In, Out>,
  input: In,
): Promise<Out> {
  try {
    throwIfAborted(ctx.signal);
    ensureAuthorEnabled(ctx, spec.role);
    return await consultWithRetry(ctx, spec, input);
  } catch (error) {
    throwIfAborted(ctx.signal);
    if (isAbortError(error)) throw error;
    ctx.onFailure?.(spec.role, error);
    throw error;
  }
}

/** Ошибку формата после всех попыток можно отличить от отказа провайдера и отмены. */
export class AuthorFormatError extends Error {}

function ensureAuthorEnabled(ctx: AuthorContext, role: AuthorRole): void {
  // В узловой ветке fast ограничивает размер контекста и глубину вопросов.
  if (ctx.config.nodeGraph && (role === 'engineer' || role === 'resolver')) return;
  if (ctx.config.mode === 'fast' && !FAST_AUTHORS.includes(role)) {
    throw new Error(`Автор ${role} не участвует в быстром прогоне`);
  }
}

async function consultWithRetry<In, Out>(
  ctx: AuthorContext,
  spec: AuthorSpec<In, Out>,
  input: In,
): Promise<Out> {
  const format = ctx.config.responseFormat ?? 'json';
  const system = systemPrompt(spec as AuthorSpec<unknown, unknown>, format);
  const model = modelFor(ctx.config, spec.role);
  const fitted = fitAuthorInput(
    input,
    spec.buildPrompt,
    system,
    ctx.config.contextTokens,
    spec.role === 'engineer' ? ['source'] : [],
    ctx.config.budget,
    model,
  );
  const user = fitted.user;
  const label = spec.describe?.(input);
  const who = label ? `${spec.role} · ${label}` : spec.role;
  if (fitted.limited) {
    const error = new Error(
      `context-limited: ${who}: контекст сокращён до окна модели; анализ неполный`,
    );
    // При сокращении могли исчезнуть процитированные строки или опровержение.
    if (spec.role === 'critic' || (ctx.config.nodeGraph && spec.role === 'resolver')) throw error;
    ctx.onFailure?.(spec.role, error);
    warn(error.message);
  }

  /**
   * Ключ считаем по готовому промпту и модели.
   *
   * Модель входит в ключ обязательно: после перехода со слабой модели на
   * сильную старые ответы иначе считались бы годными, и прогон молча
   * продолжал бы опираться на прежнее качество. Смена модели — смена ответа,
   * а не только способа его получить.
   */
  const cacheKey = ctx.cache.key(spec.role, spec.promptVersion, {
    label,
    model,
    contextTokens: ctx.config.contextTokens,
    contextPolicy: 'token-budget.v1',
    budget: ctx.config.budget ?? null,
    resolvedBudget: resolveCallBudget(ctx.config, { model }),
    dryRun: ctx.config.dryRun,
    system,
    user,
  });
  const cached = fitted.limited ? undefined : await ctx.cache.get<Out>(cacheKey);
  throwIfAborted(ctx.signal);
  if (cached !== undefined) {
    ctx.budget.recordCacheHit(spec.role, label);
    step(`${who}: из кэша`);
    return cached;
  }

  let request = user;
  let lastErrors: string[] = [];

  for (let attempt = 1; attempt <= ctx.config.maxRetries; attempt++) {
    throwIfAborted(ctx.signal);
    const completion = await ctx.provider.complete(
      {
        signal: ctx.signal,
        role: spec.role,
        system,
        user: request,
        shape: spec.shape,
        responseFormat: format,
        ...(label ? { label } : {}),
      },
      attempt > 1,
    );
    throwIfAborted(ctx.signal);

    const attemptsLeft = ctx.config.maxRetries - attempt;

    if (completion.finishReason === 'length') {
      lastErrors = ['ответ оборван по пределу вывода (finish_reason=length)'];
      request = [
        repairPrompt(user, lastErrors, format),
        '',
        'Сократи значения полей и верни целую структуру. Не обрывай ответ. Сохрани все обязательные поля.',
      ].join('\n');
      warn(
        `${who}: ответ упёрся в предел вывода. ` +
          nextStep(attemptsLeft, attempt, ctx.config.maxRetries),
      );
      continue;
    }

    let parsed: unknown;
    try {
      parsed =
        format === 'xtxt' ? extractXtxt(completion.text, spec.shape) : extractJson(completion.text);
    } catch (error) {
      lastErrors = [describeExtractionFailure(error)];
      request = repairPrompt(user, lastErrors, format);
      warn(
        `${who}: ${await explainExtractionFailure(error, completion, ctx, spec, attempt)} ` +
          nextStep(attemptsLeft, attempt, ctx.config.maxRetries),
      );
      continue;
    }

    const result = validate<unknown>(parsed, spec.shape);
    if (!result.ok) {
      lastErrors = result.errors;
      request = repairPrompt(user, lastErrors, format);
      warn(
        `${who}: ${format.toUpperCase()} разобран, но форма не та — ${result.errors.slice(0, 3).join('; ')}. ` +
          `Это значит, модель ответила структурой другого вида, чем требует схема роли. ` +
          nextStep(attemptsLeft, attempt, ctx.config.maxRetries),
      );
      continue;
    }

    const value = (spec.finalize?.(result.value, input) ?? result.value) as Out;
    if (!fitted.limited) await ctx.cache.set(cacheKey, spec.role, value);
    return value;
  }

  throw new AuthorFormatError(
    `${who}: ответ нужной формы не получен за ${ctx.config.maxRetries} попыток. ` +
      `Последнее, что мешало: ${lastErrors.join('; ')}`,
  );
}

/** Короткая формулировка для промпта починки: модели нужен диагноз, не рассказ. */
function describeExtractionFailure(error: unknown): string {
  if (error instanceof XtxtExtractionError) return error.message;
  if (error instanceof JsonExtractionError) {
    switch (error.reason) {
      case 'empty':
        return 'ответ был пустым';
      case 'no-json':
        return 'в ответе не было JSON — только проза';
      case 'unterminated':
        return 'JSON оборвался, не дойдя до закрывающей скобки';
      case 'unparsable':
        return 'JSON найден, но с синтаксической ошибкой';
    }
  }
  return 'ответ не удалось разобрать';
}

/**
 * Сообщение человеку: что случилось, что это значит, где полный текст.
 * Полный ответ уходит в артефакты прогона — по одной строке в консоли
 * причину такого ответа не понять никогда.
 */
async function explainExtractionFailure<In, Out>(
  error: unknown,
  completion: CompletionResult,
  ctx: AuthorContext,
  spec: AuthorSpec<In, Out>,
  attempt: number,
): Promise<string> {
  if (!(error instanceof JsonExtractionError) && !(error instanceof XtxtExtractionError)) {
    return `ответ не разобран (${error instanceof Error ? error.message : String(error)}).`;
  }

  const parts: string[] = [`${error.message}.`];

  if (completion.jsonModeRefused) {
    parts.push('Режим JSON этим эндпоинтом не поддерживается, форму держит только промпт.');
  }
  if (error instanceof JsonExtractionError && error.reason === 'no-json' && error.excerpt) {
    parts.push(`Ответ начинается так: «${error.excerpt.slice(0, 80)}».`);
  }

  const dump = await ctx.artifacts.writeText(
    `${spec.role}-${spec.promptVersion}-${attempt}`,
    error.raw,
  );
  if (dump) parts.push(`Полный ответ: ${dump}`);

  return parts.join(' ');
}

function nextStep(attemptsLeft: number, attempt: number, maxRetries: number): string {
  if (attemptsLeft <= 0) return 'Попытки исчерпаны.';
  return `Переспрашиваю с перечислением ошибок (попытка ${attempt + 1} из ${maxRetries}).`;
}

function repairPrompt(
  original: string,
  errors: string[],
  format: Config['responseFormat'],
): string {
  return [
    original,
    '',
    'ПРЕДЫДУЩИЙ ОТВЕТ НЕ ПРИНЯТ.',
    'Ошибки формы:',
    errors
      .slice(0, 10)
      .map((error) => `- ${error}`)
      .join('\n')
      .slice(0, 1000),
    '',
    format === 'xtxt'
      ? 'Повтори весь ответ в блоках XTXT по указанным полям и типам. Заверши строкой @complete.'
      : 'Повтори ответ, строго соблюдая схему. Только JSON.',
  ].join('\n');
}

/**
 * Тексты Писателя и рабочие заметки адресного исследования передаются
 * напрямую, без дополнительного экранирования Markdown в строковых полях.
 */
export type ProseSpec<In> = {
  role: AuthorRole;
  promptVersion: string;
  system: string;
  buildPrompt(input: In): string;
};

export async function consultProse<In>(
  ctx: AuthorContext,
  spec: ProseSpec<In>,
  input: In,
): Promise<string> {
  throwIfAborted(ctx.signal);
  ensureAuthorEnabled(ctx, spec.role);
  const model = modelFor(ctx.config, spec.role);
  const fitted = fitAuthorInput(
    input,
    spec.buildPrompt,
    spec.system,
    ctx.config.contextTokens,
    [],
    ctx.config.budget,
    model,
  );
  const user = fitted.user;
  if (fitted.limited) {
    const error = new Error(
      `context-limited: ${spec.role}: контекст сокращён до окна модели; документ неполный`,
    );
    ctx.onFailure?.(spec.role, error);
    warn(error.message);
  }
  const cacheKey = ctx.cache.key(spec.role, spec.promptVersion, {
    model,
    contextTokens: ctx.config.contextTokens,
    contextPolicy: 'token-budget.v1',
    budget: ctx.config.budget ?? null,
    resolvedBudget: resolveCallBudget(ctx.config, { model }),
    dryRun: ctx.config.dryRun,
    system: spec.system,
    user,
  });

  const cached = fitted.limited ? undefined : await ctx.cache.get<string>(cacheKey);
  if (cached !== undefined) {
    ctx.budget.recordCacheHit(spec.role);
    step(`${spec.role}: из кэша`);
    return cached;
  }

  let completion: CompletionResult | undefined;
  let request = user;
  for (let attempt = 1; attempt <= ctx.config.maxRetries; attempt++) {
    completion = await ctx.provider.complete({
      signal: ctx.signal,
      role: spec.role,
      system: spec.system,
      user: request,
      shape: { kind: 'string', hint: 'markdown-документ' },
    });
    throwIfAborted(ctx.signal);
    if (completion.finishReason !== 'length') break;

    const attemptsLeft = ctx.config.maxRetries - attempt;
    warn(
      `${spec.role}: документ оборван на пределе ответа. ` +
        nextStep(attemptsLeft, attempt, ctx.config.maxRetries),
    );
    request = [
      user,
      '',
      'Предыдущий документ оборвался из-за лимита длины ответа. Подготовь более короткий, но завершённый документ. ' +
        'Сохрани ключевые выводы и закончи текст полностью.',
    ].join('\n');
  }
  if (!completion || completion.finishReason === 'length') {
    const error = new Error(
      `${spec.role}: документ не завершён за ${ctx.config.maxRetries} попыток из-за лимита длины ответа`,
    );
    ctx.onFailure?.(spec.role, error);
    throw error;
  }

  // Снимаем лишь общую обёртку статьи. Ограда последнего примера принадлежит коду.
  const raw = completion.text.trim();
  const wrapped = /^```(?:markdown|md)?[ \t]*\r?\n([\s\S]*)\r?\n```$/i.exec(raw);
  const text = wrapped ? wrapped[1].trim() : raw;
  if (!fitted.limited) await ctx.cache.set(cacheKey, spec.role, text);
  return text;
}

/**
 * Мягкий вариант: при провале возвращает запасное значение вместо исключения.
 * Нужен там, где мнение одного автора об одном файле не должно останавливать
 * разбор всего проекта.
 */
export async function consultOrFallback<In, Out>(
  ctx: AuthorContext,
  spec: AuthorSpec<In, Out>,
  input: In,
  fallback: Out,
): Promise<Out> {
  try {
    return await consult(ctx, spec, input);
  } catch (error) {
    throwIfAborted(ctx.signal);
    if (isAbortError(error)) throw error;
    const label = spec.describe?.(input);
    warn(
      `${label ? `${spec.role} · ${label}` : spec.role}: ` +
        `${error instanceof Error ? error.message : String(error)} — ` +
        `беру запасное значение, эта работа останется несделанной.`,
    );
    return fallback;
  }
}
