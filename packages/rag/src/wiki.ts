import type { ChatEvent } from './chat/events';
import { runChat } from './chat/session';
import { loadRagConfig, type RagConfig } from './config';
import { loadCorpus, type CorpusSource } from './corpus/load';
import { renderInventory } from './corpus/load';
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
};

export type WikiOptions = {
  config?: RagConfig;
  llm?: Llm;
};

export async function createWiki(projectDir: string, options: WikiOptions = {}): Promise<Wiki> {
  const resolved = options.config ?? loadRagConfig();
  const llm: Llm = options.llm ?? createLlm(resolved);

  let source: CorpusSource = await loadCorpus(projectDir);
  let map: CorpusMap = buildCorpusMap(source.pages);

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
  };
}
