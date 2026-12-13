import { focusRun, type ResearchQuestions, type RunCredentials, type RunState } from './chat';
import { isTerminal } from './lifecycle';

export function canFocus(
  run: RunCredentials & { state: RunState },
  board: ResearchQuestions,
): boolean {
  return board.accepting && !isTerminal(run.state);
}

export function focusQuestion(
  board: ResearchQuestions,
  selectedIds: string[],
  note: string,
): string {
  const questions = board.items
    .filter((item) => selectedIds.includes(item.id))
    .map((item) => item.text);
  return [
    questions.length
      ? `Исследуй следующие вопросы:\n${questions.map((text) => `- ${text}`).join('\n')}`
      : '',
    note.trim(),
  ]
    .filter(Boolean)
    .join('\n\n');
}

export async function submitResearchFocus(
  run: RunCredentials & { state: RunState },
  board: ResearchQuestions,
  selectedIds: string[],
  note: string,
  refine: (question: string, parent: RunCredentials) => void,
): Promise<'focused' | 'refinement'> {
  if (canFocus(run, board)) {
    await focusRun(run, selectedIds, note.trim());
    return 'focused';
  }
  const question = focusQuestion(board, selectedIds, note);
  if (!question) throw new Error('Выберите вопрос или добавьте уточнение');
  refine(question, run);
  return 'refinement';
}
