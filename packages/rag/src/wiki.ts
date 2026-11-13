import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'pathe';
import type { ChatEvent } from './chat/events';
import { runChat } from './chat/session';
import type { SemanticSearch } from './chat/stages/search';
import { loadRagConfig, type RagConfig } from './config';
import { corpusOf, parseDocumentation, renderInventory, type CorpusSource } from './corpus/load';
import {
  createDocIndex,
  loadIndexStoreConfig,
  type DocIndex,
  type StoredDocumentation,
} from './index-store';
import { createLlm, type ChatMessage, type Llm } from './llm';
import type { PlanEmitter } from './planner/events';
import { buildPlan, type PlanBuildResult } from './planner/plan';
import { buildCorpusMap, type CorpusMap } from './retrieve/map';

/**
 * «Спроси Вики» целиком: корпус и карта связей в памяти, один разговор.
 *
 * Документация читается из PostgreSQL — активного поколения индекса — и
 * превращается в корпус тем же `toPages`, что и прежде файл: база хранит
 * документацию целиком, поэтому ответы не беднее, чем по артефакту.
 *
 * Карта связей строится при старте: она не зависит от вопроса.
 * Перечитать можно через reload() — перезапускать сервис ради новой
 * документации не нужно.
 */

export type Wiki = {
  /**
   * Разговор. Отдаёт события потоками, потому что ответ приходит по мере
   * написания: ждать его целиком значит держать читателя перед пустым экраном,
   * а на длинном вопросе — ещё и упереться в таймаут прокси.
   */
  chat(
    question: string,
    emit: (event: ChatEvent) => void,
    options?: { history?: ChatMessage[]; isAlive?: () => boolean },
  ): Promise<void>;
  /**
   * Составить план правки: пошаговое руководство и, если удастся,
   * полное новое содержимое файлов. Отдельно от разговора.
   *
   * `emit` необязателен, но именно он делает ожидание осмысленным: шаги
   * уходят по мере написания, а не одним куском в конце.
   */
  plan(task: string, emit?: PlanEmitter): Promise<PlanBuildResult>;
  reload(): Promise<number>;
  size(): number;
  index(): DocIndex;
  /** Документация активного поколения — для фронта, в том виде, как её пишет ядро. */
  documentation(): Promise<StoredDocumentation | undefined>;
};

export type WikiOptions = {
  config?: RagConfig;
  llm?: Llm;
  /** Готовый индекс: тесты и MCP передают свой, чтобы не поднимать второй пул. */
  index?: DocIndex;
};

/**
 * Семантический поиск из индекса.
 *
 * Ошибки не гасятся здесь: решение «откатиться на лексику» принимает поиск,
 * потому что он же и знает, что делать без семантики.
 */
function semanticOf(index: DocIndex | undefined): SemanticSearch | undefined {
  if (!index) return undefined;

  let prepared: Promise<void> | undefined;

  return async (query, limit) => {
    /**
     * Схема готовится при первом поиске, а не при создании: сервис должен
     * подниматься и отвечать, даже если база ещё не развёрнута. Ошибка отсюда
     * уходит в откат на лексику — решение принимает поиск.
     */
    prepared ??= index.prepare();

    try {
      await prepared;

      const outcome = await index.searcher.search(query, limit);

      return outcome.pages.map((page: { path: string; score: number }) => ({
        path: page.path,
        score: page.score,
      }));
    } catch (error) {
      // Повторная попытка при следующем вопросе: база могла подняться.
      prepared = undefined;
      throw error;
    }
  };
}

/**
 * Индекс обязателен: документация живёт только в базе.
 *
 * Без `COGNIDOC_DATABASE_URL` сервису не по чему отвечать, и сказать об этом
 * при старте честнее, чем подниматься с пустым корпусом.
 */
async function openIndex(projectDir: string, given: DocIndex | undefined): Promise<DocIndex> {
  if (given) return given;

  const storeConfig = loadIndexStoreConfig(projectDir);
  if (!storeConfig) {
    throw new Error(
      'Не задан COGNIDOC_DATABASE_URL: документация хранится в PostgreSQL, без базы отвечать не по чему.',
    );
  }

  const index = createDocIndex(storeConfig);
  await index.prepare();
  return index;
}

/** Корпус и карта связей активного поколения. Пустой корпус — ещё не публиковали. */
async function loadKnowledge(
  index: DocIndex,
  projectDir: string,
): Promise<{ source: CorpusSource; map: CorpusMap }> {
  const stored = await index.documentation();
  const source = corpusOf(stored ? parseDocumentation(stored.content) : undefined, projectDir);

  return { source, map: buildCorpusMap(source.pages) };
}

/**
 * Исходники проекта для дерева вызовов.
 *
 * Список путей собирается один раз и кэшируется: обход дерева проекта на
 * каждый вопрос стоил бы дороже самого ответа. Текст читается по требованию
 * и тоже кэшируется — дерево трогает десятки файлов, а не тысячи.
 *
 * Каталоги сборки и зависимостей пропускаются: в них нет исходников, которые
 * кто-то вызывал бы осознанно.
 */
const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', 'coverage', '.cognidoc']);

function sourceTree(projectDir: string): {
  files: string[];
  read: (relPath: string) => string | undefined;
} {
  const files: string[] = [];
  const cache = new Map<string, string | undefined>();

  const walk = (rel: string): void => {
    let entries: import('node:fs').Dirent[];
    try {
      entries = readdirSync(join(projectDir, rel), { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;

      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(childRel);
      } else if (/.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
        files.push(childRel);
      }
    }
  };

  walk('');

  return {
    files,
    read(relPath: string): string | undefined {
      const cached = cache.get(relPath);
      if (cached !== undefined) return cached;

      let text: string | undefined;
      try {
        text = readFileSync(join(projectDir, relPath), 'utf8');
      } catch {
        text = undefined;
      }

      cache.set(relPath, text);
      return text;
    },
  };
}

const NOT_GENERATED =
  'Документации в базе нет: выполни генерацию или импорт (`npm run docs:index`).';

export async function createWiki(projectDir: string, options: WikiOptions = {}): Promise<Wiki> {
  const resolved = options.config ?? loadRagConfig();
  const llm: Llm = options.llm ?? createLlm(resolved);
  const index = await openIndex(projectDir, options.index);
  const semantic = semanticOf(index);
  let knowledge = await loadKnowledge(index, projectDir);

  /**
   * Исходники нужны только дереву вызовов, поэтому обход ленивый: первый
   * вопрос о пайплайне соберёт список, остальные возьмут готовый.
   */
  let sources: ReturnType<typeof sourceTree> | undefined;
  const tree = (): ReturnType<typeof sourceTree> => (sources ??= sourceTree(projectDir));

  return {
    async chat(question, emit, chatOptions): Promise<void> {
      if (knowledge.source.pages.length === 0) {
        emit({ type: 'error', message: NOT_GENERATED });
        return;
      }

      await runChat({
        question,
        ...knowledge,
        llm,
        config: resolved,
        emit,
        ...(semantic ? { semantic } : {}),
        ...(chatOptions?.history ? { history: chatOptions.history } : {}),
        ...(chatOptions?.isAlive ? { isAlive: chatOptions.isAlive } : {}),
        sourceFiles: tree().files,
        readSource: tree().read,
      });
    },

    async plan(task: string, emit?: PlanEmitter): Promise<PlanBuildResult> {
      const { source } = knowledge;
      if (source.pages.length === 0) throw new Error(NOT_GENERATED);

      const inventory = renderInventory(source.pages);
      return buildPlan({
        task,
        source,
        inventory,
        projectDir,
        llm,
        config: resolved,
        ...(emit ? { emit } : {}),
      });
    },

    async reload(): Promise<number> {
      knowledge = await loadKnowledge(index, projectDir);
      index.searcher.invalidate();
      return knowledge.source.pages.length;
    },

    size: (): number => knowledge.source.pages.length,
    index: (): DocIndex => index,
    documentation: (): Promise<StoredDocumentation | undefined> => index.documentation(),
  };
}
