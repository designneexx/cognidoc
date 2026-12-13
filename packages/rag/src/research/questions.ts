import type { ChatEvent } from '../chat/events';

export type ResearchQuestion = { id: string; text: string; status: 'open' | 'resolved' };
export type QuestionsSnapshot = {
  items: ResearchQuestion[];
  selectedIds: string[];
  revision: number;
  accepting: boolean;
};
export type QuestionGuidance = {
  snapshot(): QuestionsSnapshot;
  initialize(texts: string[], fallback: string): number;
  resolve(items: { id: string; sources: string[] }[], knownSources: Set<string>): number;
  focus(selectedIds: string[], note: string): number;
  close(): void;
  prompt(includeNote?: boolean): string;
  question(original: string): string;
};

export class FocusError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 409,
  ) {
    super(message);
  }
}

/** Пункты обозначают ход исследования; «resolved» — оценка исследователя по прочитанным источникам. */
export function createQuestionGuidance(emit: (event: ChatEvent) => void): QuestionGuidance {
  const board: QuestionsSnapshot = { items: [], selectedIds: [], revision: 0, accepting: false };
  let initialized = false;
  let closed = false;
  let focused = false;
  let note = '';
  const publish = (): number => {
    const revision = ++board.revision;
    emit({ type: 'research-questions', ...structuredClone(board) });
    return revision;
  };
  return {
    snapshot: () => structuredClone(board),
    initialize(texts, fallback) {
      if (initialized || closed) return board.revision;
      initialized = true;
      const unique = [...new Set(texts.map((text) => text.trim()).filter(Boolean))].slice(0, 12);
      board.items = (unique.length ? unique : [fallback]).map((text, index) => ({
        id: `q${index + 1}`,
        text,
        status: 'open',
      }));
      if (!focused) board.selectedIds = board.items.map((item) => item.id);
      board.accepting = true;
      return publish();
    },
    resolve(items, knownSources) {
      let changed = false;
      for (const proposal of items) {
        const item = board.items.find((candidate) => candidate.id === proposal.id);
        if (
          !item ||
          item.status === 'resolved' ||
          !proposal.sources.length ||
          !proposal.sources.every((path) => knownSources.has(path))
        )
          continue;
        item.status = 'resolved';
        changed = true;
      }
      return changed ? publish() : board.revision;
    },
    focus(selectedIds, nextNote) {
      if (closed)
        throw new FocusError('Исследование уже перешло к ответу; продолжите его уточнением', 409);
      if (selectedIds.some((id) => !board.items.some((item) => item.id === id))) {
        throw new FocusError('Неизвестный пункт исследования', 400);
      }
      if (!selectedIds.length && !nextNote.trim())
        throw new FocusError('Выберите вопрос или добавьте уточнение', 400);
      board.selectedIds = [...new Set(selectedIds)];
      note = nextNote.trim();
      focused = true;
      const revision = publish();
      emit({ type: 'research-focus', selectedIds: [...board.selectedIds], note, revision });
      return revision;
    },
    close() {
      if (closed) return;
      closed = true;
      if (!initialized) return;
      board.accepting = false;
      publish();
    },
    prompt(includeNote = true) {
      if (!initialized)
        return `Сначала разложи исходный вопрос на конкретные вопросы исследования в questions.${includeNote && note ? ` Дополнительное уточнение пользователя: ${note}` : ''}`;
      return JSON.stringify({
        items: focused
          ? board.items.filter((item) => board.selectedIds.includes(item.id))
          : board.items,
        selectedIds: board.selectedIds,
        ...(includeNote ? { note } : {}),
        instruction: focused
          ? 'Исследуй только выбранные пункты и дополнительное уточнение. Остальные сохраняются для истории.'
          : 'Исследуй все выбранные пункты. Сохраняй их id; отмечай resolvedQuestions только по прочитанным источникам.',
      });
    },
    question(original) {
      if (!focused) return original;
      const selected = board.items.filter((item) => board.selectedIds.includes(item.id));
      return `${original}\n\nТЕКУЩИЙ ВЫБОР ПОЛЬЗОВАТЕЛЯ — ответь только по этим пунктам:\n${selected.map((item) => `- ${item.text}`).join('\n')}${note ? `\nДОПОЛНИТЕЛЬНОЕ УТОЧНЕНИЕ: ${note}` : ''}`;
    },
  };
}
