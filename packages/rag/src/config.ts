import dotenv from 'dotenv';
import { join } from 'pathe';
import { findProjectRoot } from './root';

/**
 * Конфигурация читает те же переменные, что и @cognidoc/core: ключ и эндпоинт
 * у них общие, и второй .env означал бы, что один из двух рано или поздно
 * отстанет, а расхождение проявится отказом в рантайме.
 *
 * Путь к .env считается от корня проекта, а не от cwd: иначе запуск через
 * workspace-скрипт ищет его внутри пакета и не находит.
 */
dotenv.config({ path: join(findProjectRoot(), '.env'), quiet: true });

export type RagConfig = {
  apiKey: string;
  baseURL: string;
  /** Модель-маршрутизатор: выбирает страницы по оглавлению. Задача простая. */
  routerModel: string;
  /** Модель-ответчик: читает выбранные страницы целиком. */
  answerModel: string;

  /** Сколько страниц отдавать ответчику. Больше — дороже и шумнее. */
  maxPages: number;
  /** Потолок контекста ответчика в символах: страницы крупные, а окно конечно. */
  contextCharBudget: number;
  /** Сколько прошлых реплик диалога учитывать. */
  historyTurns: number;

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

/**
 * Модель по умолчанию согласована с базовым путём по умолчанию.
 *
 * Это не вкусовщина, а жёсткая связка: у proxyapi на каждого поставщика свой
 * путь, и `/openai/v1` отвечает «Model not supported» на любой идентификатор
 * вида `vendor/model`, а `/openrouter/v1` — наоборот. Меняя модель на чужую
 * для текущего пути, обязательно меняйте и RAG_BASE_URL, иначе получите отказ
 * на каждом вопросе.
 */
const FALLBACK_MODEL = 'gpt-6.1-terra';

export function loadRagConfig(): RagConfig {
  const fast = env('LLM_MODEL_FAST') ?? env('OPENAI_MODEL') ?? FALLBACK_MODEL;

  return {
    apiKey: env('OPEN_AI_API_KEY') ?? env('OPENAI_API_KEY') ?? '',
    // RAG_BASE_URL отделяет Вики от генерации: у них может быть разный
    // поставщик, и тогда общий OPEN_AI_BASE_URL ведёт один из двух не туда.
    baseURL:
      env('RAG_BASE_URL') ??
      env('OPEN_AI_BASE_URL') ??
      env('OPENAI_BASE_URL') ??
      'https://api.openai.com/v1',
    routerModel: env('RAG_ROUTER_MODEL') ?? fast,
    answerModel: env('RAG_ANSWER_MODEL') ?? env('LLM_MODEL_HEAVY') ?? fast,

    maxPages: intEnv('RAG_MAX_PAGES', 6),
    contextCharBudget: intEnv('RAG_CONTEXT_CHARS', 60_000),
    historyTurns: intEnv('RAG_HISTORY_TURNS', 4),

    requestTimeoutMs: intEnv('RAG_TIMEOUT_MS', 120_000),
  };
}
