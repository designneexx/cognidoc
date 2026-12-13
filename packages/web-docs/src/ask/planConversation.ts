import { historyOf } from './lifecycle';
import type { ChatTurn } from './turn';

/** Планировщик получает историю только текущего чата в пределах бюджета API. */
export function withPlanHistory(question: string, turns: readonly ChatTurn[]): string {
  if (!turns.length) return question;
  const remaining = Math.max(0, 120_000 - question.length - 200);
  if (!remaining) return question;
  const history = historyOf(turns)
    .map((turn) => `${turn.role === 'user' ? 'Пользователь' : 'Планировщик'}: ${turn.content}`)
    .join('\n\n')
    .slice(-Math.min(remaining, 60_000));
  return `ПРЕДЫДУЩИЕ СООБЩЕНИЯ ЭТОГО ЧАТА:\n${history}\n\nТЕКУЩАЯ ЗАДАЧА:\n${question}`;
}
