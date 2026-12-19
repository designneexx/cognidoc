import type { CustomLlmProvider, CustomLlmResponse, LlmProvider } from '@cognidoc/contracts';
import { AuthorRole, modelFor, tierFor, type Config } from '../config';
import { abortable, throwIfAborted } from '../system/io/abort';
import type { Budget } from '../system/io/budget';
import { stubFromShape, type Shape } from '../system/io/json';
import { step } from '../system/io/logger';
import { serializeXtxt } from '../system/io/xtxt';
import { assertFitsWindow, reserveFor } from './contextWindow';
import { createOpenAiProvider } from './openaiProvider';

/**
 * Единственная точка выхода наружу. Ни один SystemModel сюда не обращается —
 * граница AuthorModels / SystemModels проходит ровно по этому файлу.
 *
 * Прежняя реализация перенесена в openaiProvider. Этот файл теперь только
 * адаптирует старый интерфейс к новому порту LlmProvider.
 */

export type CompletionRequest = {
  signal?: AbortSignal;
  role: AuthorRole;
  system: string;
  user: string;
  /** Потолок вывода согласован с резервом окна. */
  maxTokens?: number;
  /** Ожидаемая форма ответа. Провайдеру нужна: по ней включается режим JSON. */
  shape: Shape;
  /** Текстовый формат структуры. XTXT не включает режим JSON у провайдера. */
  responseFormat?: 'json' | 'xtxt';
  /** Над чем работает автор: `src/llm/provider.ts`, «Инфраструктура», уровень 2. */
  label?: string;
};

/**
 * Ответ вместе с обстоятельствами. Одного текста мало: обрыв по длине выглядит
 * в тексте так же, как отказ отвечать структурой, а лечится совсем иначе.
 */
export type CompletionResult = {
  text: string;
  /** 'stop' | 'length' | иное, что вернул провайдер. */
  finishReason: string;
  model: string;
  /** Провайдер отказался от режима JSON и запрос ушёл без него. */
  jsonModeRefused?: boolean;
  /** Фактический расход; без него ядро оценивает число токенов по тексту. */
  usage?: { promptTokens: number; completionTokens: number };
};

export interface Provider {
  complete(request: CompletionRequest): Promise<CompletionResult>;
}

/** Флаг повтора передаётся только внутренним адаптерам, не пользовательским портам. */
export interface AuthorProvider {
  complete(request: CompletionRequest, authorRetry?: boolean): Promise<CompletionResult>;
}

export function createProvider(
  config: Config,
  budget: Budget,
  external?: LlmProvider,
  custom?: CustomLlmProvider,
): AuthorProvider {
  if (config.provider) {
    const provider = config.provider;
    return {
      async complete(request, authorRetry) {
        request = prepareRequest(request, config);
        throwIfAborted(request.signal);
        budget.assertAvailable();
        assertFitsWindow({
          contextTokens: config.contextTokens,
          system: request.system,
          user: request.user,
          label: describe(request),
          model: modelFor(config, request.role),
        });
        budget.observer?.sent(request.role, request.label, authorRetry ? 'author' : undefined);
        const result = await abortable(provider.complete(request), request.signal);
        throwIfAborted(request.signal);
        budget.recordCompletion(request, result.text, result.usage);
        rejectEmptyProse(request, result.text);
        return result;
      },
    };
  }

  // Внешний провайдер через порт: он работает от своего ключа и не смотрит
  // на конфиг, а core только ведёт учёт расхода.
  if (external) {
    return {
      async complete(request, authorRetry): Promise<CompletionResult> {
        request = prepareRequest(request, config);
        throwIfAborted(request.signal);
        budget.assertAvailable();
        assertFitsWindow({
          contextTokens: config.contextTokens,
          system: request.system,
          user: request.user,
          label: describe(request),
          model: modelFor(config, request.role),
        });
        const wantsJson = wantsJsonResponse(request);

        budget.observer?.sent(request.role, request.label, authorRetry ? 'author' : undefined);
        const response = await abortable(
          external.complete({
            signal: request.signal,
            role: request.role,
            tier: tierFor(request.role),
            system: request.system,
            user: request.user,
            json: wantsJson,
            maxTokens: request.maxTokens,
            label: describe(request),
          }),
          request.signal,
        );
        throwIfAborted(request.signal);

        budget.recordCompletion(request, response.text, response.usage);

        rejectEmptyProse(request, response.text);

        return {
          text: response.text,
          finishReason: response.finishReason,
          model: response.model,
          jsonModeRefused: response.jsonModeRefused,
          usage: response.usage,
        };
      },
    };
  }

  if (custom) return createCustomProvider(config, budget, custom);

  if (!config.apiKey) {
    throw new Error(
      'Не задан ключ. Пропишите OPEN_AI_API_KEY в .env или запустите с флагом --dry.',
    );
  }

  // Адаптер OpenAI: внутренний провайдер для каждой модели.
  const providers = new Map<string, ReturnType<typeof createOpenAiProvider>>();

  function providerFor(role: AuthorRole): ReturnType<typeof createOpenAiProvider> {
    const model = modelFor(config, role);
    let provider = providers.get(model);
    if (provider) return provider;

    provider = createOpenAiProvider(
      {
        apiKey: config.apiKey,
        baseURL: config.baseURL,
        model,
        contextTokens: config.contextTokens,
        requestTimeoutMs: config.requestTimeoutMs,
        maxRetries: config.maxRetries,
      },
      budget,
    );
    providers.set(model, provider);
    return provider;
  }

  return {
    async complete(request, authorRetry): Promise<CompletionResult> {
      request = prepareRequest(request, config);
      throwIfAborted(request.signal);
      const provider = providerFor(request.role);
      const wantsJson = wantsJsonResponse(request);

      const response = await provider.complete(
        {
          signal: request.signal,
          role: request.role,
          tier: tierFor(request.role),
          system: request.system,
          user: request.user,
          json: wantsJson,
          maxTokens: request.maxTokens,
          label: describe(request),
        },
        authorRetry,
      );
      rejectEmptyProse(request, response.text);

      return {
        text: response.text,
        finishReason: response.finishReason,
        model: response.model,
        jsonModeRefused: response.jsonModeRefused,
        usage: response.usage,
      };
    },
  };
}

/** Роль и то, над чем она работала: без этого сообщение не привязано ни к чему. */
function describe(request: CompletionRequest): string {
  return request.label ? `${request.role} · ${request.label}` : request.role;
}

/**
 * Единый пользовательский провайдер под внутренний `Provider`.
 *
 * Провайдер получает и сообщения, и готовый `text`: простому callback хватает
 * второго, а тому, кто различает системную установку и вопрос, нужен первый.
 * Модель и тир подставляет ядро — оно решает, кто отвечает, а не пользователь.
 */
function createCustomProvider(
  config: Config,
  budget: Budget,
  custom: CustomLlmProvider,
): AuthorProvider {
  return {
    async complete(request, authorRetry): Promise<CompletionResult> {
      request = prepareRequest(request, config);
      throwIfAborted(request.signal);
      budget.assertAvailable();
      const model = modelFor(config, request.role);

      assertFitsWindow({
        contextTokens: config.contextTokens,
        system: request.system,
        user: request.user,
        label: describe(request),
        model,
      });

      budget.observer?.sent(request.role, request.label, authorRetry ? 'author' : undefined);
      const response = await abortable(
        custom.complete({
          signal: request.signal,
          text: [request.system, request.user].filter(Boolean).join('\n\n'),
          messages: [
            { role: 'system', content: request.system },
            { role: 'user', content: request.user },
          ],
          model,
          json: wantsJsonResponse(request),
          maxTokens: request.maxTokens,
          module: 'core',
          ...(request.label === undefined ? {} : { label: request.label }),
          role: request.role,
          tier: tierFor(request.role),
        }),
        request.signal,
      );
      throwIfAborted(request.signal);

      return customResult(budget, request, response, model);
    },
  };
}

function prepareRequest(request: CompletionRequest, config: Config): CompletionRequest {
  const reserved = reserveFor(config.contextTokens);
  return {
    ...request,
    responseFormat: request.responseFormat ?? config.responseFormat ?? 'json',
    ...(reserved ? { maxTokens: Math.min(request.maxTokens ?? reserved, reserved) } : {}),
  };
}

function wantsJsonResponse(request: CompletionRequest): boolean {
  return request.shape.kind !== 'string' && request.responseFormat !== 'xtxt';
}

/** Пустую структуру повторно запрашивает consult; прозу публиковать пустой нельзя. */
function rejectEmptyProse(request: CompletionRequest, text: string): void {
  if (request.shape.kind === 'string' && !text.trim()) {
    throw new Error(`${request.role}: модель вернула пустой ответ`);
  }
}

/** Учёт расхода и проверка ответа: общие для любого пользовательского пути. */
function customResult(
  budget: Budget,
  request: CompletionRequest,
  response: CustomLlmResponse,
  model: string,
): CompletionResult {
  budget.recordCompletion(request, response.text, response.usage);

  rejectEmptyProse(request, response.text);

  return {
    text: response.text,
    finishReason: response.finishReason ?? 'stop',
    model: response.model ?? model,
    usage: response.usage,
  };
}

/**
 * Провайдер для --dry: строит валидную по схеме заглушку и не тратит ни токена.
 * Нужен, чтобы проверять каркас — слои, порядок, кэш, бюджет — бесплатно.
 */
export function createDryProvider(): Provider {
  return {
    async complete(request) {
      step(`dry: ${describe(request)} (${request.user.length} симв. промпта)`);
      const value = stubFromShape(request.shape, request.role);
      return {
        text:
          request.responseFormat === 'xtxt' && request.shape.kind !== 'string'
            ? serializeXtxt(value, request.shape)
            : JSON.stringify(value),
        finishReason: 'stop',
        model: 'dry',
      };
    },
  };
}
