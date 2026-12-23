import { join } from 'node:path';
import { loadProjectConfig } from '@cognidoc/config';
import {
  createDocIndex,
  loadIndexStoreConfig,
  type DocIndex,
  type RetrievedFragment,
} from '@cognidoc/rag/index-store';
import dotenv from 'dotenv';
import type { SemanticFinder } from './find';
import type { DocumentationSource } from './load';

/**
 * PostgreSQL в MCP: откуда сервер берёт документацию и где ищет по смыслу.
 *
 * База обязательна: документация живёт только в ней, файл `documentation.json`
 * — лишь артефакт генерации. Публикацией сервер не занимается: это делает
 * генерация или команда `npm run docs:index`, а MCP только читает. Прежде он
 * сам индексировал файл при каждом старте — и платил за эмбеддинги в фоне
 * каждой сессии клиента.
 *
 * Соединение создаётся один раз на процесс. Отдельный пул на каждый вызов
 * инструмента стоил бы рукопожатия на каждый вопрос и упирался бы в лимит
 * соединений сервера.
 */

export type IndexProvider = {
  /** Документация активного поколения. */
  documents: DocumentationSource;
  /** Поиск по смыслу; при сбое базы поиск откатывается на слова. */
  semantic: SemanticFinder;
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
 * Схема готовится при первом обращении, а не при старте: рукопожатие MCP
 * не должно ждать базы. Неудача не запоминается — база могла подняться.
 */
function lazyPrepare(index: DocIndex): () => Promise<void> {
  let prepared: Promise<void> | undefined;

  return () =>
    (prepared ??= index.prepare().catch((error: unknown) => {
      prepared = undefined;
      throw error;
    }));
}

/** Фабрика конфига тоже может читать .env. stdout зарезервирован для JSON-RPC. */
export async function createIndexProvider(projectDir: string): Promise<IndexProvider> {
  const { error } = dotenv.config({ path: join(projectDir, '.env'), quiet: true });
  if (error && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  const { settings } = await loadProjectConfig({ start: projectDir });
  const config = loadIndexStoreConfig(projectDir, process.env, settings.rag);
  if (!config) {
    throw new Error(
      'Укажите COGNIDOC_DATABASE_URL в окружении или .env проекта либо rag.database.url в cognidoc.config.*.',
    );
  }

  const index = createDocIndex(config);
  const prepare = lazyPrepare(index);

  return {
    documents: {
      generation: async () => (await prepare(), index.generation()),
      documentation: async () => (await prepare(), index.documentation()),
    },
    semantic: async (query, limit) => {
      await prepare();
      return fragmentsOf((await index.searcher.search(query, limit)).fragments);
    },
    close: () => index.close(),
  };
}
