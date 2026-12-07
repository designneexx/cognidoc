import type { ResponseCache } from './cache.js';
import type { CustomLlmProvider } from './custom-llm.js';
import type { FileSource } from './file-source.js';
import type { LlmProvider } from './llm.js';
import type { OutputSink } from './output.js';
import type { QuestionResolver } from './questions.js';
import type { SearchProvider } from './search.js';
import type { StorageProvider } from './storage.js';

/**
 * Всё внешнее, с чем работает ядро.
 *
 * Каждый порт необязателен. Без порта ядро ведёт себя как прежде: читает
 * диск, ходит в OpenAI-совместимый эндпоинт из окружения, пишет документацию
 * и след прогона в каталог проекта, на вопросы отвечает своим Разрешителем.
 */
export type CorePorts = {
  /** Откуда берутся файлы проекта. */
  files?: FileSource;
  /** Вызовы языковой модели. В режиме dry не используется. */
  llm?: LlmProvider;
  /** Единый пользовательский провайдер. Уступает дорогу явному `llm`. */
  customLlm?: CustomLlmProvider;
  /** Куда уходят документация и след прогона. */
  output?: OutputSink;
  /** Где хранятся ответы модели между прогонами. */
  cache?: ResponseCache;
  /** Дополнительный контекст для вопросов, оставшихся после разбора. */
  search?: SearchProvider;
  /** Кто отвечает на вопросы, оставшиеся после разбора. */
  questions?: QuestionResolver;
  /**
   * Хранилище снимков состояния с отпечатками и провенансом.
   * Отличается от cache (ответы модели) и output (логи прогона).
   */
  storage?: StorageProvider;
};
