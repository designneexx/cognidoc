import type { CorePorts, PublicationProgress, RagSettings } from '@cognidoc/contracts';
import { createDocIndex, loadIndexStoreConfig, type DocIndex } from '@cognidoc/rag';
import { createRagOutputSink } from './ragOutputSink';
import { createRagSearchProvider } from './ragSearchProvider';

export type RagPortsResult = {
  ports: CorePorts;
  index: DocIndex;
  readonly publicationFailed: boolean;
  readonly publicationConfirmed: boolean;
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
  let index: DocIndex | undefined;
  try {
    const storeConfig = loadIndexStoreConfig(projectDir, process.env, settings);
    if (!storeConfig) {
      process.stderr.write(
        '[ports] база не настроена (COGNIDOC_DATABASE_URL или rag.database.url) — работаем без неё\n',
      );
      return undefined;
    }

    index = createDocIndex(storeConfig);
    await index.prepare();

    // sync() завершился и при новом поколении, и при совпадении с активным.
    // Одного отсутствия ошибки мало: ядро могло вообще не дойти до индекса.
    const prepared = index;
    let synced = false;
    const output = createRagOutputSink(projectDir, {
      ...prepared,
      async sync(input) {
        const result = await prepared.sync(input);
        synced = true;
        return result;
      },
    });
    // Запись файла может завершиться успешно и при сбое публикации в БД.
    let publicationFailed = false;
    const report =
      (progress?: PublicationProgress): PublicationProgress =>
      (event) => {
        if (event.stage === 'failed') publicationFailed = true;
        progress?.(event);
      };
    const ports: CorePorts = {
      output: {
        ...output,
        writeDocumentation(doc, progress) {
          return output.writeDocumentation(doc, report(progress));
        },
        ...(output.reuseDocumentation && {
          reuseDocumentation: (content, progress) =>
            output.reuseDocumentation!(content, report(progress)),
        }),
      },
      search: createRagSearchProvider(index),
    };

    return {
      ports,
      index,
      get publicationFailed() {
        return publicationFailed;
      },
      get publicationConfirmed() {
        return synced && !publicationFailed;
      },
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    process.stderr.write(`[ports] не удалось создать RAG-порты: ${reason}\n`);
    // При отказе подготовки индекс не будет передан генератору для закрытия.
    if (index) {
      try {
        await index.close();
      } catch (closeError) {
        const detail = closeError instanceof Error ? closeError.message : String(closeError);
        process.stderr.write(`[ports] не удалось закрыть пул генератора: ${detail}\n`);
      }
    }
    return undefined;
  }
}

export { createRagOutputSink } from './ragOutputSink';
export { createRagSearchProvider } from './ragSearchProvider';
