import type { ChatMode } from './chat';

/** Режим задаётся при создании разговора и не меняет историю другого режима. */
export type Mode = 'ask' | 'reasoning' | 'plan' | 'askShort';
export const MODES: readonly Mode[] = ['ask', 'reasoning', 'plan', 'askShort'];
export const MODE_LABELS: Record<Mode, string> = {
  ask: 'Спроси Вики',
  reasoning: 'Рассуждения',
  plan: 'Планировщик правок',
  askShort: 'Спроси Вики (коротко)',
};
export const MODE_PLACEHOLDERS: Record<Mode, string> = {
  ask: 'Вопрос о галактике',
  reasoning: 'Вопрос для подробного исследования',
  plan: 'Задача для планировщика',
  askShort: 'Спроси Вики (коротко)',
};

/** Режим представления в транспортном контракте исследования. */
export function chatModeOf(mode: Exclude<Mode, 'plan'>): ChatMode {
  return mode === 'askShort' ? 'short' : mode === 'reasoning' ? 'reasoning' : 'chat';
}
