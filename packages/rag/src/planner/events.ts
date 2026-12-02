import type { PlanStep } from '@cognidoc/apply';
import type { FileDiff } from './diff';

/**
 * События планировщика.
 *
 * Составление плана — самый долгий ответ сервиса: отбор файлов, чтение
 * исходников, затем один большой ответ модели. Прежде всё это было одним
 * ожиданием без признаков жизни, и десятки секунд тишины неотличимы
 * от зависания.
 *
 * Событий немного и они названы по смыслу, а не по месту в коде: что делает
 * система, что она читает, что уже написала. Шаг приходит сразу, как только
 * модель его дописала, — читатель начинает читать план, пока тот пишется.
 */

export type PlanStage = 'select' | 'write' | 'diff';

export type PlanEvent =
  /** Что происходит прямо сейчас. Одна строка для индикатора. */
  | { type: 'stage'; stage: PlanStage; note: string }
  /** Какие файлы отобраны менять и читать. Показывает, что план не наугад. */
  | { type: 'selection'; edit: string[]; read: string[]; missing: string[]; create?: string[] }
  /** Что попало в контекст: видно, по каким исходникам составлен план. */
  | { type: 'reading'; path: string; chars: number; truncated: boolean }
  /** Сводка плана, дописанная моделью: первое, что читатель может оценить. */
  | { type: 'summary'; text: string }
  /** Готовый шаг. Приходит по мере написания, в порядке плана. */
  | { type: 'step'; step: PlanStep };

export type PlanEmitter = (event: PlanEvent) => void;

/** Что сервис отдаёт в конце: план целиком, уже разложенный для показа. */
export type PlanPayload = {
  summary: string;
  steps: PlanStep[];
  operations: { op: string; target: string; reason: string }[];
  diffs: FileDiff[];
  /** Чего не хватило при отборе: честная причина неполного плана. */
  missing: string[];
};
