import {
  parseInstructionsLenient,
  type Dropped,
  type Instructions,
  type PlanStep,
} from '@cognidoc/apply';
import type { Llm, StopReason } from '../llm';
import { readSummary, createStepScanner } from './stream';

/**
 * Один запрос к модели и разбор его ответа.
 *
 * Отдельно от сборки плана, потому что сборка — это последовательность таких
 * запросов с эскалацией, а здесь только один шаг: отправить материал, показать
 * шаги по мере написания, разобрать то, что пришло. Причина разделения
 * практическая: при обрыве ответа сборка повторяет вызов с меньшим куском,
 * и повтор обязан идти ровно через тот же код, иначе разбор разойдётся.
 */

export type Attempt = {
  instructions: Instructions;
  dropped: Dropped[];
  /** Чем закончился ответ: `length` означает обрыв на пределе вывода. */
  stop: StopReason;
};

export type AttemptParams = {
  llm: Llm;
  model: string;
  system: string;
  content: string;
  maxTokens: number;
  /** Куда отдавать шаги и сводку по мере написания. */
  onStep?: (step: PlanStep) => void;
  onSummary?: (text: string) => void;
};

/**
 * Поток и разбор.
 *
 * Куски текста накапливаются, и по накопленному идёт сканер шагов: как только
 * в массиве `steps` закрылся очередной объект, шаг показывается сразу. Иначе
 * поток был бы виден только как бегущий курсор, а самый полезный его фрагмент —
 * готовый шаг — ждал бы конца вместе со всеми.
 */
export async function attempt(params: AttemptParams): Promise<Attempt> {
  const scanner = createStepScanner();
  let text = '';
  let summarySent = false;

  const result = await params.llm.stream(
    {
      model: params.model,
      json: true,
      maxTokens: params.maxTokens,
      messages: [
        { role: 'system', content: params.system },
        { role: 'user', content: params.content },
      ],
    },
    (delta) => {
      text += delta;

      for (const step of scanner.push(text)) params.onStep?.(step);

      if (summarySent) return;

      const summary = readSummary(text);
      if (summary === undefined) return;

      summarySent = true;
      params.onSummary?.(summary);
    },
  );

  /**
   * Шаги, показанные из потока, обязаны попасть и в итог.
   *
   * Если ответ дошёл целиком, разбор сам найдёт их все. Но ответ может
   * оборваться — тогда `JSON.parse` упадёт, а люди уже читают показанные шаги.
   * Терять их из-за этого нельзя.
   */
  const parsed = parseLenientOrEmpty(result.text);

  return {
    instructions: {
      ...parsed.instructions,
      steps: mergeSteps(parsed.instructions.steps, scanner.steps()),
    },
    dropped: parsed.dropped,
    stop: result.stop,
  };
}

function parseLenientOrEmpty(raw: string): ReturnType<typeof parseInstructionsLenient> {
  try {
    return parseInstructionsLenient(readJson(raw));
  } catch {
    return parseInstructionsLenient({ steps: [], operations: [] });
  }
}

/** Шаги из потока дополняют разбор: порядок — по номеру, дубли отброшены. */
function mergeSteps(parsed: PlanStep[], streamed: PlanStep[]): PlanStep[] {
  const byOrder = new Map<number, PlanStep>();

  for (const step of [...parsed, ...streamed]) {
    if (!byOrder.has(step.order)) byOrder.set(step.order, step);
  }

  return [...byOrder.values()].sort((left, right) => left.order - right.order);
}

/** Модель оборачивает объект в прозу: берём от первой скобки до последней. */
function readJson(raw: string): unknown {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');

  if (start === -1 || end === -1) throw new Error('модель вернула не JSON');

  try {
    return JSON.parse(raw.slice(start, end + 1));
  } catch {
    throw new Error('модель вернула повреждённый JSON');
  }
}
