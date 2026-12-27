import type { CoreSettings, TokenBudget } from '@cognidoc/contracts';
import type { Provider } from './llm/provider';

/**
 * Роли авторов. Каждая роль — отдельный AuthorModel со своим промптом,
 * своей схемой ответа и своей моделью.
 */
export enum AuthorRole {
  Architect = 'architect',
  Engineer = 'engineer',
  Epistemologist = 'epistemologist',
  Classifier = 'classifier',
  Synthesist = 'synthesist',
  Methodologist = 'methodologist',
  Resolver = 'resolver',
  Critic = 'critic',
  Writer = 'writer',
  Anatomist = 'anatomist',
  RoleAnalyst = 'role-analyst',
  /**
   * Сущности и их роли одним вызовом.
   *
   * Отдельная роль, а не переиспользование тира Анатома: задача теперь
   * обобщающая (роль для системы), а не только извлекающая, и медианная
   * модель на ней вырождается в пересказ. Тир решается ниже.
   */
  AnatomyRoles = 'anatomy-roles',
  /** Уточняет черновой перечень возможностей по отчётам Инженера. */
  Vocabulary = 'vocabulary',
}

/**
 * Два класса моделей. Fast — извлечение по одному файлу, высокий объём вызовов.
 * Heavy — абстракция и синтез верхних уровней, где nano систематически проваливается.
 */
export type ModelTier = 'fast' | 'heavy';

/** Режим одного прогона; не меняет доступность авторов в других сценариях. */
export type GenerationMode = 'fast' | 'full';

export const FAST_AUTHORS: readonly AuthorRole[] = [
  AuthorRole.Architect,
  AuthorRole.Methodologist,
  AuthorRole.Epistemologist,
  AuthorRole.Critic,
  AuthorRole.Classifier,
  AuthorRole.Writer,
];

const TIER_BY_ROLE: Record<AuthorRole, ModelTier> = {
  [AuthorRole.Engineer]: 'heavy',
  [AuthorRole.Epistemologist]: 'heavy',
  [AuthorRole.Classifier]: 'heavy',
  [AuthorRole.Methodologist]: 'heavy',
  // Разрешитель работает по файлу, как Инженер, поэтому вызовов много и тир быстрый.
  // Против выдумки его держит не размер модели, а обязательная ссылка на строки,
  // которую проверяет код. Нужно качественнее — поменяйте эту строку на 'heavy'.
  [AuthorRole.Resolver]: 'heavy',
  [AuthorRole.Synthesist]: 'heavy',
  [AuthorRole.Architect]: 'heavy',
  [AuthorRole.Critic]: 'heavy',
  [AuthorRole.Writer]: 'heavy',
  // Анатом работает по файлу, как Инженер: вызовов много, задача извлекающая.
  // От выдумки его держит не размер модели, а обязательная ссылка на строки.
  [AuthorRole.Anatomist]: 'fast',
  // Аналитик роли обобщает по всему файлу и по местам использования —
  // задача абстрагирующая, на быстрой модели вырождается в пересказ.
  [AuthorRole.RoleAnalyst]: 'heavy',
  // Объединённый вызов делает обе работы сразу: извлечение и обобщение.
  // Тир берётся от более тяжёлой из двух, поэтому объединение не ухудшает
  // качество ролей — но и не экономит на модели, только на вызовах.
  [AuthorRole.AnatomyRoles]: 'heavy',
  // Словарь по отчётам — одна задача на весь проект: свести 128 назначений
  // в закрытый перечень. На быстрой модели синонимы снова расползутся.
  [AuthorRole.Vocabulary]: 'heavy',
};

function env(name: string): string | undefined {
  const value = process.env[name];
  return value && value.trim() ? value.trim() : undefined;
}

function intEnv(name: string, fallback: number): number {
  const raw = env(name);
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export type Config = {
  nodeGraph?: boolean;
  /** Граф для навигации в fast. Явный --node-graph запрашивает исследование узлов. */
  structuralOnly?: true;
  nodeOptions?: CoreSettings['nodeGraph'];
  mode: GenerationMode;
  /** Пустые имена допустимы для dry, инспекции документации и программного Provider. */
  models: Record<ModelTier, string>;
  /** Явный транспорт программного запуска. */
  provider?: Provider;

  /**
   * Окно контекста выбранной модели в токенах. Ноль — без ограничения.
   *
   * Ограничение действует на каждый запрос отдельно: вход вместе с резервом
   * на ответ обязан укладываться в окно. `maxFileChars` и `chunkChars` не
   * заменяют его — они режут материал, но системная установка и склейка чанков
   * тоже занимают место.
   */
  contextTokens: number;
  /** Единый бюджет одного запроса, включая вход и ответ. */
  budget?: TokenBudget;

  /** Максимум одновременных запросов к LLM. */
  concurrency: number;
  /** Таймаут одного запроса, мс. */
  requestTimeoutMs: number;
  /** Формат ответа авторов; XTXT включается явно вместо JSON. */
  responseFormat: NonNullable<CoreSettings['responseFormat']>;
  /** Число попыток получить ответ нужной формы, включая первую. По умолчанию 3. */
  maxRetries: number;

  /** Файл крупнее — режется на чанки. Символы, не токены: считаем дёшево. */
  maxFileChars: number;
  /** Размер одного чанка в символах. */
  chunkChars: number;
  /** Файл крупнее этого не читается вовсе (минифицированные бандлы, дампы). */
  hardFileCharLimit: number;

  /** Жёсткий потолок объёма ответа Синтетика. Проверяется кодом, не промптом. */
  synthesisCharBudget: number;
  /**
   * Допуск сверх потолка, при котором ответ принимается без переспроса.
   * Без него почти каждая пара уходит на второй вызов: модель стабильно
   * промахивается на 10-40%, а рост всё равно остаётся ограниченным.
   */
  synthesisTolerance: number;
  /** Ниже этого порога уверенности Инженера зовём Методолога. */
  methodologistThreshold: number;

  /** Сколько вопросов на файл отдавать Разрешителю: остальные — за границей разбора. */
  resolveQuestionLimit: number;
  /** Сколько итераций разбора с поиском для Инженера (при открытых вопросах). */
  engineerIterationLimit: number;
  /** Сколько строк показывать вокруг найденного объявления. */
  inquiryExcerptLines: number;
  /** Сколько мест использования показывать на идентификатор. */
  inquiryUsageLimit: number;

  /** Сколько утверждений отдавать Критику на смысловую проверку. */
  verifyClaimLimit: number;
  /** Квота на компоненту, чтобы один файл не занял всю выборку. */
  maxClaimsPerComponent: number;

  /** Потолок токенов на прогон. 0 — без ограничения. */
  tokenBudget: number;

  dryRun: boolean;
  useCache: boolean;
  verbose: boolean;
};

export type ConfigOverrides = Partial<
  Pick<
    Config,
    'mode' | 'nodeGraph' | 'dryRun' | 'useCache' | 'verbose' | 'tokenBudget' | 'concurrency'
  >
>;

/** Настройка из конфига важнее окружения: файл проекта конкретнее машины. */
function pick<T>(value: T | undefined, fallback: T): T {
  return value === undefined ? fallback : value;
}

function readResponseFormat(value: unknown): Config['responseFormat'] {
  if (value === undefined) return 'json';
  if (value === 'json' || value === 'xtxt') return value;
  throw new Error('core.responseFormat / COGNIDOC_RESPONSE_FORMAT: ожидается json или xtxt');
}

/**
 * Собирает конфигурацию прогона.
 *
 * Имена моделей задаются только в настройках галактики. Один явно заданный
 * вариант обслуживает оба класса задач. Для параметров прогона приоритет
 * имеют флаги командной строки, затем конфиг и окружение.
 */
export function loadConfig(overrides: ConfigOverrides = {}, settings: CoreSettings = {}): Config {
  const fast = settings.models?.fast?.trim();
  const heavy = settings.models?.heavy?.trim();
  // Выбор профиля отделён от настроек построения самого графа.
  const { enabled, ...nodeOptions } = settings.nodeGraph ?? {};
  const nodeGraph = overrides.nodeGraph ?? enabled ?? false;

  const requestTokens = intEnv('COGNIDOC_MAX_TOKENS', 0);
  const maxOutputTokens = intEnv('COGNIDOC_MAX_OUTPUT_TOKENS', 0);
  const envBudget: TokenBudget = {
    ...(requestTokens > 0 ? { requestTokens } : {}),
    ...(maxOutputTokens > 0 ? { maxOutputTokens } : {}),
  };
  const budget: TokenBudget | undefined =
    Object.keys(envBudget).length > 0 || settings.budget
      ? { ...envBudget, ...(settings.budget ?? {}) }
      : undefined;

  return {
    mode: 'full',
    models: { fast: fast || heavy || '', heavy: heavy || fast || '' },

    contextTokens: pick(settings.contextTokens, intEnv('COGNIDOC_CONTEXT_TOKENS', 0)),
    budget,
    concurrency: pick(settings.concurrency, intEnv('COGNIDOC_CONCURRENCY', 4)),
    requestTimeoutMs: pick(settings.requestTimeoutMs, intEnv('COGNIDOC_TIMEOUT_MS', 120_000)),
    responseFormat: readResponseFormat(settings.responseFormat ?? env('COGNIDOC_RESPONSE_FORMAT')),
    maxRetries: pick(settings.maxRetries, intEnv('COGNIDOC_MAX_RETRIES', 3)),

    maxFileChars: pick(settings.maxFileChars, intEnv('COGNIDOC_MAX_FILE_CHARS', 24_000)),
    chunkChars: pick(settings.chunkChars, intEnv('COGNIDOC_CHUNK_CHARS', 12_000)),
    hardFileCharLimit: pick(
      settings.hardFileCharLimit,
      intEnv('COGNIDOC_HARD_FILE_LIMIT', 400_000),
    ),

    synthesisCharBudget: intEnv('COGNIDOC_SYNTHESIS_BUDGET', 1_800),
    synthesisTolerance: 1.25,
    methodologistThreshold: 0.4,

    resolveQuestionLimit: intEnv('COGNIDOC_RESOLVE_LIMIT', 5),
    engineerIterationLimit: intEnv('COGNIDOC_ENGINEER_ITERATIONS', 2),
    inquiryExcerptLines: intEnv('COGNIDOC_INQUIRY_EXCERPT_LINES', 40),
    inquiryUsageLimit: intEnv('COGNIDOC_INQUIRY_USAGE_LIMIT', 6),

    verifyClaimLimit: intEnv('COGNIDOC_VERIFY_LIMIT', 40),
    maxClaimsPerComponent: intEnv('COGNIDOC_MAX_CLAIMS_PER_COMPONENT', 2),

    tokenBudget: pick(settings.tokenBudget, intEnv('COGNIDOC_TOKEN_BUDGET', 0)),

    dryRun: false,
    useCache: pick(settings.useCache, true),
    verbose: false,
    ...overrides,
    nodeGraph,
    ...(nodeGraph && overrides.mode === 'fast' && !overrides.nodeGraph
      ? { structuralOnly: true as const }
      : {}),
    ...(nodeGraph ? { nodeOptions } : {}),
  };
}

export function modelFor(config: Config, role: AuthorRole): string {
  return config.models[TIER_BY_ROLE[role]];
}

export function tierFor(role: AuthorRole): ModelTier {
  return TIER_BY_ROLE[role];
}
