import type { RagConfig } from '../../config';
import { contextCharsOf } from '../../config';
import type { Llm } from '../../llm';
import { account, type ChatState } from '../state';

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
].join('\n');

function chunksOf(question: string, size: number): string[] {
  const chunks: string[] = [];

  for (let index = 0; index < question.length; index += size) {
    chunks.push(question.slice(index, index + size));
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
  const limit = params.config.deepQuestionChars;

  if (params.question.length <= limit) {
    return { ask: params.question, normalised: false };
  }

  // Порция — не больше половины безопасного бюджета и никогда больше самого
  // бюджета: на маленьком окне прежний нижний порог в `deepQuestionChars`
  // сам выводил запрос за предел.
  const budget = contextCharsOf(params.config);
  const size = Number.isFinite(budget)
    ? Math.max(1, Math.floor((budget - SYSTEM.length) / 2))
    : Math.max(limit, Math.floor(budget / 2));
  const parts: string[] = [];

  for (const chunk of chunksOf(params.question, size)) {
    const messages = [
      { role: 'system' as const, content: SYSTEM },
      { role: 'user' as const, content: chunk },
    ];

    account(params.state, messages);
    const summary = await params.llm.complete({
      model: params.config.heavyModel,
      messages,
    });

    parts.push(summary.trim());
  }

  return { ask: parts.join('\n\n---\n\n'), normalised: true };
}
