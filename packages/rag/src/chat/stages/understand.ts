import { estimateContextTokens } from '@cognidoc/contracts';
import type { RagConfig } from '../../config';
import { resolveContextBudget, contextCharsOf } from '../../config';
import type { Llm } from '../../llm';
import { account, type ChatState } from '../state';
import { contextMessages } from './budget';

/**
 * Подготовка вопроса к поиску.
 *
 * Две задачи, и обе обязательны. Первая: вопрос может быть больше окна —
 * требования, лог, переписка на сотни тысяч знаков. Целиком его не прочтёт
 * ни планировщик, ни разложение на запросы, поэтому он сжимается до списка
 * требований, а не до трёх предложений: последнее теряет как раз то, ради
 * чего вопрос задавали.
 *
 * Вторая: вопрос может быть короче окна и всё равно не годиться для поиска —
 * см. `decompose`.
 */

const SYSTEM = [
  'Ты сжимаешь длинный запрос, не теряя требований.',
  'Верни: что именно требуется установить или изменить, какие ограничения',
  'названы, какие части системы упомянуты. Сохрани номера пунктов, если они были.',
  'Не пересказывай вступления и общие слова. Обычный текст, без заголовков.',
  'Сожми до 2000 знаков. Все конкретные требования сохрани; если не помещаются, явно обозначь ограничение.',
].join('\n');

function chunksOf(question: string, size: number, tokenLimit: number): string[] {
  const chunks: string[] = [];

  for (let index = 0; index < question.length; index += size) {
    const chunk = question.slice(index, index + size);
    if (Number.isFinite(tokenLimit) && estimateContextTokens(chunk) > tokenLimit && size > 1)
      chunks.push(...chunksOf(chunk, Math.max(1, Math.floor(size / 2)), tokenLimit));
    else chunks.push(chunk);
  }

  return chunks;
}

/**
 * Сжатие длинного вопроса.
 *
 * Порциями по половине окна, а не целым: одна порция на окно означала бы
 * обрезку, а обрезка длинного запроса — это молча потерянное требование.
 */
export async function reduceQuestion(params: {
  question: string;
  llm: Llm;
  config: RagConfig;
  state: ChatState;
}): Promise<{ ask: string; normalised: boolean }> {
  const limit = Math.min(
    params.config.deepQuestionChars,
    Math.floor(contextCharsOf(params.config, params.config.heavyModel) / 5),
  );

  if (params.question.length <= limit) {
    return { ask: params.question, normalised: false };
  }

  // Порция — не больше половины безопасного бюджета и никогда больше самого
  // бюджета: на маленьком окне прежний нижний порог в `deepQuestionChars`
  // сам выводил запрос за предел.
  const budget = contextCharsOf(params.config, params.config.heavyModel);
  const size = Number.isFinite(budget)
    ? Math.max(1, Math.floor((budget - SYSTEM.length) / 2))
    : Math.max(limit, Math.floor(budget / 2));
  const tokenLimit = resolveContextBudget(params.config, {
    model: params.config.heavyModel,
  }).inputTokens;
  let text = params.question;
  for (let pass = 0; pass < 4; pass++) {
    const parts: string[] = [];
    for (const chunk of chunksOf(text, Math.min(size, 20_000), tokenLimit / 2)) {
      const messages = contextMessages({
        system: SYSTEM,
        question: chunk,
        blocks: [],
        config: params.config,
        model: params.config.heavyModel,
      });
      account(params.state, messages);
      parts.push((await params.llm.complete({ model: params.config.heavyModel, messages })).trim());
    }
    const reduced = parts.join('\n\n---\n\n');
    if (reduced.length <= limit) return { ask: reduced, normalised: true };
    if (reduced.length >= text.length) break;
    text = reduced;
  }
  throw new Error(
    'Не удалось сжать вопрос с сохранением требований до окна модели. Разделите его на несколько вопросов.',
  );
}
