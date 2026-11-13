import type { CorePorts } from '@cognidoc/contracts';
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
 * Без `COGNIDOC_DATABASE_URL` возвращает `undefined`: ядро работает с файлами.
 */
export async function createRagPorts(projectDir: string): Promise<RagPortsResult | undefined> {
  try {
    const storeConfig = loadIndexStoreConfig(projectDir);
    if (!storeConfig) {
      process.stderr.write('[ports] COGNIDOC_DATABASE_URL не задан — работаем без базы\n');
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
