import { focusRun, type ResearchQuestions, type RunCredentials, type RunState } from './chat';
import { isTerminal } from './lifecycle';
import type { ChatTurn } from './turn';
import type { ContinuationRead } from './verification';

export type Refine = (question: string, parent?: RunCredentials, read?: ContinuationRead[]) => void;

/** У прежних записей нет задания от RAG. Смешанный список unresolved
 * содержит технические сообщения и для нового вопроса непригоден. */
export function continuationPrompt(turn: ChatTurn, question?: string): string {
  const report = turn.verification;
  if (report?.continuation) return report.continuation;
  const details = report?.details;
  const questions =
    details?.questions ??
    turn.questions?.items.filter((item) => item.status === 'open').map((item) => item.text) ??
    [];
  const open = [...new Set(questions.map((text) => text.trim()).filter(Boolean))].slice(0, 12);
  const visible = turn.sections?.length
    ? turn.sections.map((item) => item.body || item.summary).join('\n')
    : turn.content;
  // В старом отчёте тезис и причина записаны вместе. Берём только полную
  // цитату, действительно видимую в ответе, без удалённых или сокращённых фраз.
  const claims = (details?.claims ?? []).flatMap((note) => {
    const claim = /^«(.{1,220})» — /.exec(note)?.[1];
    return claim && visible.includes(claim) ? [claim] : [];
  });
  return [
    'Продолжи исследование по исходному вопросу.' +
      (question ? '\n' + question.slice(0, 2000) : ''),
    'Дочитай недостающие исходники и укажи, какие выводы удалось проверить.',
    ...open.map((item) => '- ' + item.slice(0, 1000)),
    ...[...new Set(claims)]
      .slice(0, 6)
      .map((text) => '- Подтверждается ли по коду «' + text + '»?'),
  ].join('\n');
}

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
  return researchPrompt(questions, note);
}

export function researchPrompt(questions: string[], note: string): string {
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
