import {
  contextInputTokens,
  resolveCallBudget,
  type CallBudgetOptions,
  type RagSettings,
} from '@cognidoc/contracts';
import { CHARS_PER_TOKEN } from './retrieve/budget';

export type RagConfig = {
  /** Модель-маршрутизатор: выбирает страницы по оглавлению. Задача простая. */
  routerModel: string;
  /** Модель-ответчик: читает выбранные страницы целиком. */
  answerModel: string;
  /**
   * Модель углублённого разбора. Отдельно от ответчика: планирование и письмо
   * длинных разделов — задача абстракции, и на быстрой модели разбор
   * вырождается в пересказ отобранных страниц.
   */
  heavyModel: string;

  /** Сколько страниц отдавать ответчику. Больше — дороже и шумнее. */
  maxPages: number;
  /**
   * Окно контекста модели в токенах.
   *
   * Это физический предел, а не пожелание: запрос больше окна провайдер
   * отвергает целиком, и ответа не будет вовсе. Поэтому бюджет в символах
   * выводится из него, а не задаётся вслепую. Прежде бюджета по умолчанию
   * было миллион символов — примерно триста тысяч токенов, то есть больше,
   * чем у любой модели; на слабой модели каждый разбор упирался в отказ.
   */
  contextTokens: number;
  /** Общий и модельный бюджет запросов. Окно остаётся максимальным пределом. */
  budget?: RagSettings['budget'];
  /** Потолок контекста ответчика в символах: страницы крупные, а окно конечно. */
  contextCharBudget: number;
  /** Сколько прошлых реплик диалога учитывать. */
  historyTurns: number;
  /** Потолок на одну единицу корпуса: без него крупная страница съедает весь контекст. */
  maxUnitChars: number;
  /**
   * Бюджет быстрого ответа. Отделён от общего: окно модели позволяет больше,
   * но режим обещает скорость и минимум, а платит за контекст тот, кто ждёт.
   */
  fastContextChars: number;

  /** Сколько возможностей показывать планировщику: карта, а не перечень. */
  mapCapabilities: number;
  /** Сколько единиц корпуса допускается в один раздел углублённого разбора. */
  deepUnitsPerSection: number;
  /** Какой объём вопроса считать длинным и сжимать перед планированием. */
  deepQuestionChars: number;
  /** Сколько частей отдавать планировщику правок: остальное — только перечнем. */
  planPages: number;
  /**
   * Размер одного куска исходника в запросе планировщика.
   *
   * Входное окно конечно, а файл правки может быть больше его целиком. Прежде
   * такой файл обрезался и отдавался модели молча — она писала правку по
   * началу файла и не знала об остальном. Теперь кусок, который не влезает,
   * разрезается на фрагменты по этому размеру, и на каждый идёт свой вызов.
   */
  planChunkChars: number;
  /** Строк перекрытия между фрагментами: шов не должен разрезать функцию. */
  planOverlapLines: number;
  /** Сколько фрагментов допускается на один файл: дальше — честно в «не хватило». */
  planMaxFragments: number;
  /** Независимый предел ответа провайдера, даже когда в окне остаётся больше места. */
  planMaxOutputTokens?: number;
  /**
   * Потолок ответа модели в символах.
   *
   * Выходное окно ограничено так же, как входное, и это было второй причиной
   * пустых операций: ответ обрывался на пределе, JSON не закрывался, и весь
   * план разом превращался в ничто. Теперь потолок известен заранее и на него
   * рассчитан размер запроса.
   */
  outputCharBudget: number;

  /**
   * Сколько кругов поиска допускается на один вопрос.
   *
   * Больше двух почти всегда означает, что проверка достаточности ищет
   * несуществующее: каждый круг — это вызовы и десятки секунд ожидания,
   * а ответ не меняется. Один круг — быстрый режим без добора.
   */
  maxRounds: number;
  /** Сколько кратких описаний отдавать проверке достаточности. Проверка, не чтение. */
  gateBriefs: number;
  /** Со скольких единиц вопроса «про всё сразу» ответ разбивается на разделы. */
  sectionsMinPages: number;

  requestTimeoutMs: number;
};

function env(name: string): string | undefined {
  const value = process.env[name];

  return value && value.trim() ? value.trim() : undefined;
}

function intEnv(name: string, fallback: number): number {
  const parsed = Number.parseInt(env(name) ?? '', 10);

  return Number.isFinite(parsed) ? parsed : fallback;
}

/** Значение из конфига важнее окружения: файл проекта конкретнее машины. */
function pick<T>(value: T | undefined, fallback: T): T {
  return value === undefined ? fallback : value;
}

/**
 * Сколько знаков влезает в окно модели.
 *
 * Четверть окна оставлена ответу: без запаса модель упирается в предел
 * вывода и обрывает текст, а обрыв неотличим от отказа. Расчёт в символах,
 * потому что токенизатора конкретной модели здесь нет, — по той же причине,
 * что и в `retrieve/budget`: промах внутрь только сокращает материал,
 * промах наружу ломает ответ целиком.
 */
function budgetFor(
  config: Pick<RagConfig, 'contextTokens' | 'budget'>,
  model?: string,
  maxTokens?: number,
): number {
  const call = resolveCallBudget(config, { model, maxTokens });
  // Стартовая оценка объёма; готовый запрос дополнительно проверяет токенизатор.
  return Number.isFinite(call.inputTokens)
    ? Math.floor(call.inputTokens * CHARS_PER_TOKEN)
    : Number.POSITIVE_INFINITY;
}

/**
 * Бюджет, который нельзя превысить.
 *
 * Настроенный бюджет — пожелание, окно модели — физический предел. Запрос
 * больше окна провайдер отвергает целиком, поэтому действует меньшее из двух.
 * Этим пользуются все места, где режется материал: прежде каждое считало
 * от `contextCharBudget` напрямую, и одно значение в миллион символов
 * протекало в каждый запрос.
 *
 * Нижнего порога в 4 000 знаков здесь больше нет: на окне меньше этого он сам
 * нарушал предел. Маленькое окно даёт маленький бюджет, а запрос, который
 * не влезает даже в него, отвергается до отправки — см. `context-window.ts`.
 */
export function contextCharsOf(config: RagConfig, model?: string, maxTokens?: number): number {
  /**
   * Ноль (значение по умолчанию) — бюджета нет: материал ограничивает только
   * нарезка на фрагменты. Адаптивный общий бюджет пересчитывается для каждой
   * модели и этапа. Старые конфиги без adaptive сохраняют прежний статический
   * расчёт, чтобы изменение окна не меняло размер материалов неожиданно.
   */
  const decision = resolveContextBudget(config, { model, maxTokens });
  const physical = config.budget
    ? Number.isFinite(decision.inputTokens)
      ? Math.floor(decision.inputTokens * CHARS_PER_TOKEN)
      : Number.POSITIVE_INFINITY
    : config.contextTokens > 0
      ? Math.floor(contextInputTokens(config.contextTokens) * CHARS_PER_TOKEN)
      : Number.POSITIVE_INFINITY;
  const budget =
    Number.isFinite(config.contextCharBudget) && config.contextCharBudget > 0
      ? config.contextCharBudget
      : Number.POSITIVE_INFINITY;
  const limit = Math.min(budget, physical);

  return Number.isFinite(limit) ? Math.max(0, limit) : Number.POSITIVE_INFINITY;
}

/** Material planning honors a model's physical window even when adaptive request-cap
 * shrinking is disabled. The hard request cap remains enforced at final preflight. */
export function resolveContextBudget(
  config: Pick<RagConfig, 'contextTokens' | 'budget'>,
  options: CallBudgetOptions,
) {
  return resolveCallBudget(config, { ...options, forMaterial: true });
}

export function loadRagConfig(settings: RagSettings = {}): RagConfig {
  // Для нескольких разных моделей назначение каждой роли должно быть явным.
  const { router, answer, heavy } = settings.models ?? {};
  const names = new Set([router?.trim(), answer?.trim(), heavy?.trim()].filter(Boolean));
  const common = names.size === 1 ? [...names][0]! : '';
  const routerModel = router?.trim() ?? common;
  const answerModel = answer?.trim() ?? common;
  const heavyModel = heavy?.trim() ?? common;
  if ((settings.provider || settings.customLlm) && !(routerModel && answerModel && heavyModel))
    throw new Error(
      'Для провайдера Вики укажите rag.models в cognidoc.config.*. Задайте одну модель для всех ролей или заполните router, answer, heavy.',
    );
  /**
   * Пока бюджет не нужен: по умолчанию окно не ограничивает материал, и
   * сильная модель получает файлы целиком. Ограничение — явное решение:
   * `RAG_CONTEXT_TOKENS` или `rag.contextTokens` в конфиге проекта.
   */
  const contextTokens = pick(settings.contextTokens, intEnv('RAG_CONTEXT_TOKENS', 0));
  const envRequestTokens = intEnv('COGNIDOC_MAX_TOKENS', 0);
  const envMaxOutputTokens = intEnv('COGNIDOC_MAX_OUTPUT_TOKENS', 0);
  const envBudget = {
    ...(envRequestTokens > 0 ? { requestTokens: envRequestTokens } : {}),
    ...(envMaxOutputTokens > 0 ? { maxOutputTokens: envMaxOutputTokens } : {}),
  };
  const budget =
    Object.keys(envBudget).length > 0 || settings.budget
      ? { ...envBudget, ...(settings.budget ?? {}), models: settings.budget?.models }
      : undefined;

  return {
    routerModel,
    answerModel,
    heavyModel,

    maxPages: pick(settings.maxPages, intEnv('RAG_MAX_PAGES', 10)),
    contextTokens,
    /**
     * Бюджет контекста в символах. Выводится из окна модели, а не берётся
     * с потолка: миллион символов по умолчанию — это ~300 тысяч токенов,
     * больше любого окна, и провайдер отвергал запрос целиком.
     *
     * Ноль в `RAG_CONTEXT_CHARS` означает «не задано, посчитай сам»: раньше
     * здесь стоял литерал, и на слабой модели переполнение было неизбежным.
     */
    budget,
    contextCharBudget:
      pick(settings.contextCharBudget, intEnv('RAG_CONTEXT_CHARS', 0)) ||
      // С общим budget физический предел пересчитывается на каждый вызов/model.
      // Без него сохраняем прежний статический бюджет окна для старых проектов.
      (contextTokens > 0 && !budget ? budgetFor({ contextTokens }) : Number.POSITIVE_INFINITY),
    historyTurns: intEnv('RAG_HISTORY_TURNS', 4),
    maxUnitChars: intEnv('RAG_MAX_UNIT_CHARS', 48_000),
    fastContextChars: pick(settings.fastContextChars, intEnv('RAG_FAST_CONTEXT_CHARS', 28_000)),

    /** Сколько возможностей показывать планировщику: карта, а не перечень. */
    mapCapabilities: intEnv('RAG_MAP_CAPABILITIES', 40),
    /** Сколько единиц корпуса допускается в один раздел углублённого разбора. */
    deepUnitsPerSection: intEnv('RAG_DEEP_UNITS', 5),
    /** Какой объём вопроса считать «длинным» и сжимать до плана. */
    deepQuestionChars: intEnv('RAG_DEEP_QUESTION_CHARS', 12_000),
    planPages: intEnv('RAG_PLAN_PAGES', 12),
    planChunkChars: intEnv('RAG_PLAN_CHUNK_CHARS', 22_000),
    planOverlapLines: intEnv('RAG_PLAN_OVERLAP', 10),
    planMaxFragments: intEnv('RAG_PLAN_MAX_FRAGMENTS', 28),
    planMaxOutputTokens: intEnv('RAG_PLAN_MAX_OUTPUT_TOKENS', 16_384),
    outputCharBudget: intEnv('RAG_OUTPUT_CHARS', 120_000),

    maxRounds: Math.max(1, pick(settings.maxRounds, intEnv('RAG_MAX_ROUNDS', 2))),
    gateBriefs: intEnv('RAG_GATE_BRIEFS', 12),
    sectionsMinPages: intEnv('RAG_SECTIONS_MIN_PAGES', 4),

    requestTimeoutMs: pick(settings.requestTimeoutMs, intEnv('RAG_TIMEOUT_MS', 120_000)),
  };
}
