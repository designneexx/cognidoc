import { defineConfig } from '@cognidoc/config';
import { createLocalLlm } from './integrations/local-llm.ts';

const localModel = 'gpt-4o-mini';
const localLlm = createLocalLlm({
  baseURL: 'http://localhost:3000',
  model: localModel,
  timeoutMs: 120_000,
});

/**
 * Настройки cognidoc для этого репозитория.
 *
 * Читают все три потребителя: CLI (генерация), ядро и «Спроси Вики».
 * Формат — `.mts`, а не `.ts`: в корневом `package.json` нет `"type": "module"`,
 * и Node при нативном импорте `.ts` ругался бы предупреждением о типе модуля
 * перед каждым запуском. `.mts` задаёт ESM явно и не шумит.
 *
 * Все запросы к модели идут через локальный сервер: /complete и /stream.
 * Ключ провайдера хранится на сервере; Cognidoc его не передаёт.
 * Строка подключения к PostgreSQL остаётся в COGNIDOC_DATABASE_URL.
 *
 * Порядок источников: флаги CLI → этот файл → окружение → встроенные значения.
 * Модель задана явно, чтобы прежние LLM_MODEL_* / RAG_* из окружения
 * не отправляли локальному серверу имя другой модели.
 */
export default defineConfig({
  /** Относительный путь считается от каталога конфига, не от текущего каталога процесса. */
  projectDir: '.',

  core: {
    llm: localLlm.core,
    models: { fast: localModel, heavy: localModel },
    /** Окно одного запроса; часть оставляется ответу и служебному запасу. */
    contextTokens: 32_768,
    /** Сколько запросов к модели идёт одновременно. */
    concurrency: 25,
    /** Файл крупнее — режется на куски по `chunkChars`. */
    maxFileChars: 12_000,
    chunkChars: 6_000,
    /** Файл крупнее этого не читается вовсе: бандлы, дампы, минификаты. */
    hardFileCharLimit: 400_000,
    requestTimeoutMs: 120_000,
    /** 'xtxt' — текстовая структура вместо JSON в ответах авторов; включается вручную. */
    responseFormat: 'json',
    /** Всего три попытки получить ответ нужной формы, включая первую. */
    maxRetries: 3,
    /** Кэш ответов между прогонами: выключайте, если меняли промпты ролей. */
    useCache: true,
  },

  rag: {
    // provider: localLlm.rag,
    // models: { router: localModel, answer: localModel, heavy: localModel },
    /** Каждый этап исследования и ответа укладывается в окно 32K. */
    contextTokens: 32_768,
    /** Сколько страниц отдавать ответчику. Больше — дороже и шумнее. */
    maxPages: 10,
    /** Потолок контекста ответчика в символах. */
    contextCharBudget: 60_000,
    /** Бюджет быстрого ответа: режим обещает скорость, а за контекст платит ждущий. */
    fastContextChars: 28_000,
    /** Кругов поиска на вопрос: больше двух почти всегда ищет несуществующее. */
    maxRounds: 2,
    requestTimeoutMs: 120_000,

    database: {
      /** Запасной режим без векторов: лексика + выбор маршрутов чат-моделью в Вики. */
      // searchMode: 'lexical',
      /**
       * Адрес базы не задан намеренно — он с паролем, его место в `.env`
       * (`COGNIDOC_DATABASE_URL`). Без него индекс выключен, и ядро работает
       * с файлами.
       */
      projectId: 'first-project',
      /** Размер фрагмента и перекрытие: от них зависит, что вообще найдётся. */
      chunkSize: 512,
      chunkOverlap: 64,
      /** Сколько фрагментов запрашивать с запасом: страница собирается из нескольких. */
      topK: 24,
      connectionTimeoutMs: 30_000,
      generationTtlMs: 30_000,
    },
  },
});
