import type { ChatProvider } from './chat.js';
import type { CustomLlmProvider } from './custom-llm.js';
import type { EmbeddingProvider } from './embedding.js';
import type { LlmProvider } from './llm.js';
import type { NodeGraphSettings } from './node-graph.js';

/** Per-model overrides. Values are token counts except safetyMargin, a ratio in [0, 0.5]. */
export type ModelTokenBudget = {
  contextTokens?: number;
  requestTokens?: number;
  maxOutputTokens?: number;
  safetyMargin?: number;
};

/** Shared request budget, resolved for the model that receives each call. */
export type TokenBudget = {
  /** Maximum input + output tokens in a call. */
  requestTokens?: number;
  /** Upper bound for output tokens across stages. */
  maxOutputTokens?: number;
  /** Fraction of the effective window reserved for estimator/provider differences. */
  safetyMargin?: number;
  /** Reduce input/task sizes to the resolved budget. Defaults true with requestTokens. */
  adaptive?: boolean;
  /** Optional limits keyed by exact model name. */
  models?: Record<string, ModelTokenBudget>;
};

/**
 * Что проект может задать о себе в `cognidoc.config.*`.
 *
 * Это не копия внутренних конфигураций пакетов. Ядро (`Config`) и Вики
 * (`RagConfig`) содержат десятки тонких настроек конвейера, и выносить их все
 * наружу значило бы обещать стабильность тому, что меняется вместе с кодом.
 * Здесь только то, что действительно принадлежит проекту: каким провайдером
 * считать, какие модели, какой каталог читать, какую базу использовать.
 *
 * Секретов здесь нет намеренно. Ключи остаются в окружении: конфиг лежит
 * в репозитории и попадает в историю, а .env — нет.
 */

export type CoreSettings = {
  budget?: TokenBudget;
  nodeGraph?: NodeGraphSettings;
  /** Классы моделей: `fast` — извлечение по файлу, `heavy` — синтез и письмо. */
  models?: { fast?: string; heavy?: string };
  /** @deprecated Транспорт и его адрес задаются в llm или customLlm. */
  baseURL?: string;
  /** Явный транспорт к модели. */
  llm?: LlmProvider;
  /**
   * Единый пользовательский провайдер. По сравнению с `llm` получает ещё
   * `messages`, `text`, `module` и потолок ответа — то же, что видит Вики.
   */
  customLlm?: CustomLlmProvider;
  /**
   * Окно контекста выбранной модели в токенах. Ноль — без ограничения.
   * Вход и резерв на ответ обязаны укладываться в это окно.
   */
  contextTokens?: number;
  concurrency?: number;
  /** Потолок токенов на прогон, 0 — без ограничения. */
  tokenBudget?: number;
  maxFileChars?: number;
  chunkChars?: number;
  hardFileCharLimit?: number;
  requestTimeoutMs?: number;
  /** Формат ответа авторов: JSON по умолчанию, XTXT — явное включение текстовой структуры. */
  responseFormat?: 'json' | 'xtxt';
  /** Число попыток получить ответ нужной формы, включая первую. По умолчанию 3. */
  maxRetries?: number;
  /** Ложь — не читать и не писать кэш ответов. */
  useCache?: boolean;
};

export type RagSettings = {
  budget?: TokenBudget;
  /** Модели разговора: маршрутизатор, ответчик и углублённый разбор. */
  models?: { router?: string; answer?: string; heavy?: string };
  /** @deprecated Передайте транспорт через provider или customLlm. */
  baseURL?: string;
  /** Явный транспорт диалога. */
  provider?: ChatProvider;
  /** Единый пользовательский провайдер, общий с ядром. */
  customLlm?: CustomLlmProvider;
  /** Явный провайдер для семантического индекса. Без него доступен lexical. */
  embedding?: EmbeddingProvider;
  database?: {
    /** lexical — поиск по словам, именам и путям без сервиса эмбеддингов. */
    searchMode?: 'semantic' | 'lexical';
    /** Строка подключения PostgreSQL. Без неё индекс выключен. */
    url?: string;
    projectId?: string;
    chunkSize?: number;
    chunkOverlap?: number;
    topK?: number;
    connectionTimeoutMs?: number;
    generationTtlMs?: number;
  };
  maxPages?: number;
  /**
   * Окно контекста модели в токенах.
   *
   * Бюджет материала выводится из него. Значение по умолчанию (32 000)
   * рассчитано на слабую модель; сильной оно занижает материал, и крупные
   * файлы уходят фрагментами без необходимости.
   */
  contextTokens?: number;
  contextCharBudget?: number;
  fastContextChars?: number;
  maxRounds?: number;
  requestTimeoutMs?: number;
};

export type WorldMember = {
  galaxyName: string;
  /** Корневой HTTP(S)-адрес локального сервиса Cognidoc. */
  url: string;
  tags?: string[];
};

export type WorldSettings = {
  world?: boolean;
  universe?: string;
  galaxyName?: string;
  tags?: string[];
  galaxies?: WorldMember[];
  /** @deprecated Во входных конфигах до перехода на galaxyName. */
  projectName?: string;
  /** @deprecated Заменено на galaxies. */
  members?: (WorldMember | (Omit<WorldMember, 'galaxyName'> & { projectName: string }))[];
};

export type ProjectSettings = WorldSettings & {
  /**
   * Каталог проекта для разбора. Относительный путь считается от каталога
   * самого конфига, а не от cwd: `--dir` из чужого каталога иначе читал бы
   * не тот проект, который описан рядом с конфигом.
   */
  projectDir?: string;
  core?: CoreSettings;
  rag?: RagSettings;
};

/** Конфиг вместе с тем, откуда он взят. `path` пуст, когда конфига нет. */
export type LoadedConfig = {
  path: string | undefined;
  settings: ProjectSettings;
};
