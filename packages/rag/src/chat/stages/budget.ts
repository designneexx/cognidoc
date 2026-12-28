import { estimateContextMessagesTokens } from '@cognidoc/contracts';
import { contextCharsOf, resolveContextBudget, type RagConfig } from '../../config';
import type { ChatMessage } from '../../llm';
import { allocateByNeed, truncate } from '../../retrieve/budget';
import type { ChatState } from '../state';

/** После сжатия в последующие вызовы идёт список требований, а не исходный гигантский запрос. */
export function promptQuestion(state: ChatState): string {
  return state.normalised ? state.ask : state.question;
}

/** Одинаковый предел для отбора файлов и ответа. slice(-0) вернул бы весь диалог. */
export function historyMessages(history: ChatMessage[] | undefined, turns: number): ChatMessage[] {
  if (turns <= 0) return [];
  return (history ?? []).filter((message) => message.content.trim().length > 0).slice(-turns);
}

/** История ограничена отдельно: приоритет у последних реплик, сокращение обозначено. */
export function historyWithin(history: ChatMessage[], budget: number): ChatMessage[] {
  const kept: ChatMessage[] = [];
  let left = Math.max(0, budget);
  for (const message of [...history].reverse()) {
    if (left <= 0) break;
    const marker = '\n[Середина предыдущей реплики сокращена]\n';
    const content =
      message.content.length <= left
        ? message.content
        : left <= marker.length
          ? truncate(message.content, left)
          : message.content.slice(0, Math.floor((left - marker.length) / 4)) +
            marker +
            message.content.slice(-Math.ceil(((left - marker.length) * 3) / 4));
    kept.unshift({ ...message, content });
    left -= content.length;
  }
  return kept;
}

/** Системная инструкция и вопрос обязательны; материал и история делят оставшееся окно. */
export function contextMessages(params: {
  system: string;
  question: string;
  blocks: {
    heading: string;
    text: string;
    render?: (limit: number) => string;
    /** Только фактически отправляемый фрагмент после всех примерок к окну. */
    shown?: (text: string) => void;
  }[];
  config: RagConfig;
  history?: ChatMessage[];
  cap?: number;
  /** Имя фактической модели. Профиль может иметь собственное окно и потолок. */
  model?: string;
  /** Потолок ответа этого этапа, если он отличается от резерва по умолчанию. */
  maxTokens?: number;
}): ChatMessage[] {
  const decision = resolveContextBudget(params.config, {
    model: params.model,
    maxTokens: params.maxTokens,
  });
  let budget = Math.min(
    contextCharsOf(params.config, params.model, params.maxTokens),
    params.cap ?? Infinity,
  );
  const input = decision.inputTokens;
  for (let attempt = 0; attempt < 12; attempt++) {
    const { messages, pieces } = sizedMessages(params, budget);
    const tokens = Number.isFinite(input) ? estimateContextMessagesTokens(messages) : 0;
    if (tokens <= input) {
      params.blocks.forEach((block, i) => block.shown?.(pieces[i]!));
      return messages;
    }
    budget = Math.floor(((budget * input) / tokens) * 0.9);
  }
  throw new Error('Вопрос и инструкции не помещаются в окно модели после сжатия');
}

function sizedMessages(
  params: Parameters<typeof contextMessages>[0],
  budget: number,
): { messages: ChatMessage[]; pieces: string[] } {
  const headers = params.blocks.map((block) => block.heading.length + 4).reduce((a, b) => a + b, 0);
  const available = budget - params.system.length - params.question.length - headers - 4;
  if (available < 0)
    throw new Error('Вопрос и инструкции не помещаются в окно модели после сжатия');
  const history = historyWithin(params.history ?? [], Math.floor(available / 6));
  const left = available - history.reduce((total, message) => total + message.content.length, 0);
  const limits = allocateByNeed(
    params.blocks.map((block) => (block.render ? Number.MAX_SAFE_INTEGER : block.text.length)),
    left,
  );
  const pieces = params.blocks.map((block, index) =>
    truncate(block.render?.(limits[index] ?? 0) ?? block.text, limits[index] ?? 0),
  );
  const content = [
    params.question,
    ...params.blocks.map((block, index) => `${block.heading}\n${pieces[index]}`),
  ].join('\n\n');
  return {
    messages: [{ role: 'system', content: params.system }, ...history, { role: 'user', content }],
    pieces,
  };
}
