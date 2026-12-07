import type { RagSettings } from '@cognidoc/contracts';
import type { ChatEvent } from './chat/events';
import { runChat } from './chat/session';
import type { SemanticSearch } from './chat/stages/search';
import { loadRagConfig, type RagConfig } from './config';
import {
  corpusOf,
  parseDocumentation,
  renderCatalog,
  renderInventory,
  type CorpusSource,
} from './corpus/load';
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
    options?: { history?: ChatMessage[]; isAlive?: () => boolean; mode?: 'short' | 'full' },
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
  suggestions(): Promise<string[]>;
};

export type WikiOptions = {
  config?: RagConfig;
  llm?: Llm;
  /** Готовый индекс: тесты и MCP передают свой, чтобы не поднимать второй пул. */
  index?: DocIndex;
  /**
   * Настройки из `cognidoc.config.*`: модели, транспорт диалога, база
   * и поставщик векторов. Пусто — работает окружение, как прежде.
   */
  settings?: RagSettings;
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

      /**
       * Фрагменты сущностей не выбрасываются.
       *
       * Прежде наружу уходили только страницы, и точное попадание в метод
       * превращалось в «страница целиком». Здесь сохраняется адрес участка:
       * по нему материал читает тело, а не пересказ о нём.
       */
      const seen = new Set<string>();
      const entities = outcome.fragments.flatMap((fragment) => {
        const { name, relPath, fromLine, toLine } = fragment;
        if (!name || !relPath || fromLine === undefined || toLine === undefined) return [];

        const key = `${fragment.path}:${relPath}:${name}:${fromLine}`;
        if (seen.has(key)) return [];
        seen.add(key);

        return [
          {
            path: fragment.path,
            score: fragment.score,
            entity: { name, relPath, fromLine, toLine },
          },
        ];
      });

      return [
        ...outcome.pages.map((page: { path: string; score: number }) => ({
          path: page.path,
          score: page.score,
        })),
        ...entities,
      ];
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
async function openIndex(
  projectDir: string,
  given: DocIndex | undefined,
  settings: RagSettings,
): Promise<DocIndex> {
  if (given) return given;

  const storeConfig = loadIndexStoreConfig(projectDir, process.env, settings);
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

const NOT_GENERATED =
  'Документации в базе нет: выполни генерацию или импорт (`npm run docs:index`).';

async function suggestionsFor(
  source: CorpusSource,
  llm: Llm,
  config: RagConfig,
): Promise<string[]> {
  const fallback = source.pages
    .filter((page) => page.kind === 'category')
    .slice(0, 3)
    .map((page) => `Что в проекте отвечает за «${page.title}»?`);

  if (source.pages.length === 0) return [];

  try {
    const catalog = renderCatalog(source.pages).slice(0, 20_000);
    const text = await llm.complete({
      model: config.routerModel,
      json: true,
      messages: [
        {
          role: 'system',
          content: [
            'Составь ровно три коротких вопроса-подсказки для раздела «Спроси Вики».',
            'Вопросы должны быть разными, конкретными и отвечаться по предоставленному каталогу документации.',
            'Не придумывай названия компонентов и факты. Верни JSON вида {"questions":["...","...","..."]}.',
          ].join('\n'),
        },
        { role: 'user', content: catalog },
      ],
    });
    const parsed = JSON.parse(text) as { questions?: unknown };
    const questions = Array.isArray(parsed.questions)
      ? [
          ...new Set(
            parsed.questions
              .filter((item): item is string => typeof item === 'string')
              .map((item) => item.trim())
              .filter(Boolean),
          ),
        ].slice(0, 3)
      : [];

    return questions.length === 3 ? questions : fallback;
  } catch {
    return fallback;
  }
}

export async function createWiki(projectDir: string, options: WikiOptions = {}): Promise<Wiki> {
  const settings: RagSettings = options.settings ?? {};
  const resolved = options.config ?? loadRagConfig(settings);
  const llm: Llm = options.llm ?? createLlm(resolved, settings.provider, settings.customLlm);
  const index = await openIndex(projectDir, options.index, settings);
  const semantic = semanticOf(index);
  let knowledge = await loadKnowledge(index, projectDir);
  let suggestions: Promise<string[]> | undefined;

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
        ...(chatOptions?.mode ? { mode: chatOptions?.mode } : {}),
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
      suggestions = undefined;
      index.searcher.invalidate();
      return knowledge.source.pages.length;
    },

    size: (): number => knowledge.source.pages.length,
    suggestions: (): Promise<string[]> => {
      suggestions ??= suggestionsFor(knowledge.source, llm, resolved);
      return suggestions;
    },
    index: (): DocIndex => index,
    documentation: (): Promise<StoredDocumentation | undefined> => index.documentation(),
  };
}
