import { loadCorpus, loadDocumentation } from '@cognidoc/rag';
import {
  createDocIndex,
  loadIndexStoreConfig,
  type DocIndex,
  type RetrievedFragment,
} from '@cognidoc/rag/index-store';
import { log } from '../logger';
import type { SemanticFinder } from './find';

/**
 * Индекс в MCP: необязательная надстройка над документацией.
 *
 * Плагин работает и без базы — отбор по словам не требует ничего, кроме
 * `documentation.json`. База добавляет смысловой поиск, и её отсутствие не
 * должно ни менять формат ответа, ни мешать серверу подняться: документация
 * нужна чаще, чем индекс.
 *
 * Соединение создаётся один раз на процесс. Отдельный пул на каждый вызов
 * инструмента стоил бы рукопожатия на каждый вопрос и упирался бы в лимит
 * соединений сервера.
 */

export type IndexProvider = {
  /** Поиск по смыслу; `undefined`, если база не настроена или индекс не готов. */
  semantic: SemanticFinder | undefined;
  /** Публикует поколение и уходит; ошибки не роняют сервер. */
  warmUp(pages: Parameters<DocIndex['sync']>[0], generatedAt: string): void;
  close(): Promise<void>;
};

function fragmentsOf(items: RetrievedFragment[]): {
  path: string;
  score: number;
  name?: string;
  relPath?: string;
}[] {
  return items.map((item) => ({
    path: item.path,
    score: item.score,
    ...(item.name ? { name: item.name } : {}),
    ...(item.relPath ? { relPath: item.relPath } : {}),
  }));
}

/**
 * Создаёт провайдер, если база настроена.
 *
 * Ошибка конфигурации (например, база задана, а ключа эмбеддингов нет) —
 * не повод не запускаться. Причина пишется в stderr, поиск остаётся
 * лексическим, и пользователь видит работающий инструмент, а не пустоту.
 */
export function createIndexProvider(projectDir: string): IndexProvider {
  let index: DocIndex | undefined;

  try {
    const config = loadIndexStoreConfig(projectDir);
    if (config) index = createDocIndex(config);
  } catch (error) {
    log.warn(`индекс недоступен: ${error instanceof Error ? error.message : String(error)}`);
  }

  if (!index) {
    return { semantic: undefined, warmUp: () => undefined, close: async () => undefined };
  }

  const ready = index;
  let prepared: Promise<void> | undefined;

  const prepare = (): Promise<void> =>
    (prepared ??= ready.prepare().catch((error: unknown) => {
      prepared = undefined;
      throw error;
    }));

  const semantic: SemanticFinder = async (query, limit) => {
    await prepare();

    const outcome = await ready.searcher.search(query, limit);

    return fragmentsOf(outcome.fragments);
  };

  return {
    semantic,

    warmUp(pages, generatedAt): void {
      /**
       * Не ждём: индексация корпуса — это сотни вызовов модели эмбеддингов,
       * и держать из-за неё рукопожатие MCP значит получить таймаут клиента.
       * До публикации поколения поиск честно откатывается на слова, а после —
       * начинает отвечать по смыслу.
       */
      void (async () => {
        try {
          await prepare();

          const result = await ready.sync(pages, generatedAt);
          if (result) {
            ready.searcher.invalidate();
            log.info(`индекс: поколение ${result.generation}, фрагментов ${result.chunks}`);
          }
        } catch (error) {
          log.warn(
            `индекс не синхронизирован: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      })();
    },

    async close(): Promise<void> {
      await ready.close();
    },
  };
}

/**
 * Артефакт для стартовой синхронизации.
 *
 * Читается здесь, а не в `bin.ts`: провайдер сам решает, нужна ли ему
 * документация, и вызывающему не нужно знать про `generatedAt`.
 */
export async function startupArtifact(
  projectDir: string,
): Promise<
  { pages: Awaited<ReturnType<typeof loadCorpus>>['pages']; generatedAt: string } | undefined
> {
  const doc = await loadDocumentation(projectDir);
  if (!doc?.generatedAt) return undefined;

  const corpus = await loadCorpus(projectDir);
  if (corpus.pages.length === 0) return undefined;

  return { pages: corpus.pages, generatedAt: doc.generatedAt };
}
