import type { CorePorts, RagSettings } from '@cognidoc/contracts';
import { createDocIndex, loadIndexStoreConfig, type DocIndex } from '@cognidoc/rag';
import { createRagOutputSink } from './ragOutputSink';
import { createRagSearchProvider } from './ragSearchProvider';

export type RagPortsResult = {
  ports: CorePorts;
  index: DocIndex;
};

/**
 * Порты ядра поверх PostgreSQL + pgvector: запись документации и поиск.
 *
 * Порта вопросов здесь нет намеренно. Ответ на вопрос обязан ссылаться на
 * строки кода, а «Спроси Вики» возвращает страницы, а не строки. Знание
 * из базы доходит до вопросов через поиск: найденное становится материалом
 * встроенного Разрешителя, и его ссылки проверяются как обычно.
 *
 * Без адреса базы — в окружении или в конфиге проекта — возвращает
 * `undefined`: ядро работает с файлами.
 */
export async function createRagPorts(
  projectDir: string,
  settings: RagSettings = {},
): Promise<RagPortsResult | undefined> {
  try {
    const storeConfig = loadIndexStoreConfig(projectDir, process.env, settings);
    if (!storeConfig) {
      process.stderr.write(
        '[ports] база не настроена (COGNIDOC_DATABASE_URL или rag.database.url) — работаем без неё\n',
      );
      return undefined;
    }

    const index = createDocIndex(storeConfig);
    await index.prepare();

    const ports: CorePorts = {
      output: createRagOutputSink(projectDir, index),
      search: createRagSearchProvider(index),
    };

    return { ports, index };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    process.stderr.write(`[ports] не удалось создать RAG-порты: ${reason}\n`);
    return undefined;
  }
}

export { createRagOutputSink } from './ragOutputSink';
export { createRagSearchProvider } from './ragSearchProvider';
