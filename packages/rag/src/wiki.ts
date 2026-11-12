import type { ChatEvent } from './chat/events';
import { runChat } from './chat/session';
import type { SemanticSearch } from './chat/stages/search';
import { loadRagConfig, type RagConfig } from './config';
import { loadCorpus, loadDocumentation, renderInventory, type CorpusSource } from './corpus/load';
import { createDocIndex, loadIndexStoreConfig, type DocIndex } from './index-store';
import { createLlm, type ChatMessage, type Llm } from './llm';
import type { PlanEmitter } from './planner/events';
import { buildPlan, type PlanBuildResult } from './planner/plan';
import { buildCorpusMap, type CorpusMap } from './retrieve/map';

/**
 * «Спроси Вики» целиком: корпус и карта связей в памяти, один разговор.
 *
 * Корпус читается один раз при старте. Карта связей строится там же: она
 * не зависит от вопроса, а обход связей на каждый вопрос — работа впустую.
 * Перечитать можно через reload() — перезапускать сервис ради новой
 * документации не нужно.
 *
 * Индекс в PostgreSQL необязателен. Без `COGNIDOC_DATABASE_URL` сервис работает
 * на отборе по словам ровно как прежде: документация должна отвечать и без
 * базы, а поиск — улучшаться, когда она есть, а не становиться обязательным.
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
  /** Индекс документации, если база настроена. */
  index(): DocIndex | undefined;
  /** Публикует поколение индекса, если база настроена и артефакт изменился. */
  syncIndex(): Promise<{ generation: string } | undefined>;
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

      return outcome.pages.map((page) => ({ path: page.path, score: page.score }));
    } catch (error) {
      // Повторная попытка при следующем вопросе: база могла подняться.
      prepared = undefined;
      throw error;
    }
  };
}

export async function createWiki(projectDir: string, options: WikiOptions = {}): Promise<Wiki> {
  const resolved = options.config ?? loadRagConfig();
  const llm: Llm = options.llm ?? createLlm(resolved);

  let source: CorpusSource = await loadCorpus(projectDir);
  let map: CorpusMap = buildCorpusMap(source.pages);

  /**
   * Индекс поднимается только при настроенной базе. Ошибка конфигурации
   * (например, нет ключа эмбеддингов) не должна отменять запуск сервиса:
   * вопросы к документации работают и без базы.
   */
  let index: DocIndex | undefined = options.index;

  if (!index) {
    try {
      const storeConfig = loadIndexStoreConfig(projectDir);
      if (storeConfig) index = createDocIndex(storeConfig);
    } catch (error) {
      process.stderr.write(
        `[вики] индекс не настроен: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
  }

  const semantic = semanticOf(index);

  return {
    async chat(question, emit, chatOptions): Promise<void> {
      if (source.pages.length === 0) {
        emit({ type: 'error', message: 'Представление не сгенерировано: отвечать не по чему.' });
        return;
      }

      await runChat({
        question,
        source,
        map,
        llm,
        config: resolved,
        emit,
        ...(semantic ? { semantic } : {}),
        ...(chatOptions?.history ? { history: chatOptions.history } : {}),
        ...(chatOptions?.isAlive ? { isAlive: chatOptions.isAlive } : {}),
      });
    },

    async plan(task: string, emit?: PlanEmitter): Promise<PlanBuildResult> {
      if (source.pages.length === 0) {
        throw new Error('Представление не сгенерировано: планировать правки не по чему.');
      }

      return buildPlan({
        task,
        source,
        inventory: renderInventory(source.pages),
        projectDir,
        llm,
        config: resolved,
        ...(emit ? { emit } : {}),
      });
    },

    async reload(): Promise<number> {
      source = await loadCorpus(projectDir);
      map = buildCorpusMap(source.pages);

      return source.pages.length;
    },

    size: (): number => source.pages.length,

    index: (): DocIndex | undefined => index,

    /**
     * Синхронизация из уже прочитанного корпуса.
     *
     * Артефакт читается заново: `generatedAt` нужен текущий, а не тот, с которым
     * корпус читали при старте. Переиндексация при неизменном артефакте
     * отменяется внутри индекса, так что вызов дешёвый.
     */
    async syncIndex(): Promise<{ generation: string } | undefined> {
      if (!index) return undefined;

      const doc = await loadDocumentation(projectDir);
      if (!doc) throw new Error('Документация не сгенерирована: синхронизировать нечего.');

      /**
       * Артефакт без `generatedAt` — из старых версий генератора. Индексировать
       * его без отпечатка значит не иметь возможности понять, актуален он или
       * нет; честнее сказать об этом, чем публиковать поколение, о котором
       * нечего утверждать.
       */
      if (!doc.generatedAt) {
        throw new Error('В documentation.json нет generatedAt — перегенерируй документацию.');
      }

      await index.prepare();

      const result = await index.sync(source.pages, doc.generatedAt);
      if (!result) return undefined;

      // Поколение сменилось — поиск должен увидеть новое, не дожидаясь TTL.
      index.searcher.invalidate();

      return { generation: result.generation };
    },
  };
}
