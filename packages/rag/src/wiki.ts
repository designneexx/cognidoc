import type { Instructions } from '@cognidoc/apply';
import { answerQuestion, type Answer } from './answer';
import { loadRagConfig, type RagConfig } from './config';
import { loadCorpus, renderInventory, type CorpusPage } from './corpus';
import { createLlm, type ChatMessage, type Llm } from './llm';
import { buildPlan } from './plan';
import { selectPages } from './retrieve/router';

/**
 * «Спроси Вики» целиком: корпус в памяти, два шага на вопрос.
 *
 * Корпус читается один раз при старте. Перечитать его после новой генерации
 * можно через reload() — перезапускать сервис ради этого не нужно.
 */

export type Wiki = {
  ask(question: string, history?: ChatMessage[]): Promise<Answer>;
  /** Составить инструкции по правке проекта под задачу. */
  plan(task: string): Promise<Instructions>;
  reload(): Promise<number>;
  size(): number;
};

export async function createWiki(projectDir: string, config?: RagConfig): Promise<Wiki> {
  const resolved = config ?? loadRagConfig();
  const llm: Llm = createLlm(resolved);

  let pages: CorpusPage[] = await loadCorpus(projectDir);

  return {
    async ask(question: string, history?: ChatMessage[]): Promise<Answer> {
      if (pages.length === 0) {
        return {
          answer:
            'Представление ещё не сгенерировано: отвечать не по чему. Запустите `npm run generate:jsdoc`.',
          sources: [],
        };
      }

      const selected = await selectPages(question, pages, llm, resolved);

      return answerQuestion({
        question,
        pages: selected,
        inventory: renderInventory(pages),
        history,
        llm,
        config: resolved,
      });
    },

    async plan(task: string): Promise<Instructions> {
      if (pages.length === 0) {
        throw new Error('Представление не сгенерировано: планировать правки не по чему.');
      }

      const selected = await selectPages(task, pages, llm, resolved);

      return buildPlan({
        task,
        pages: selected,
        inventory: renderInventory(pages),
        llm,
        config: resolved,
      });
    },

    async reload(): Promise<number> {
      pages = await loadCorpus(projectDir);

      return pages.length;
    },

    size: (): number => pages.length,
  };
}
