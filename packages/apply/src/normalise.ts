import {
  instructionsSchema,
  operationSchema,
  planStepSchema,
  type Instructions,
  type Operation,
  type PlanStep,
} from './schema';

/**
 * Разбор инструкций, который не падает из-за одной плохой операции.
 *
 * Строгая схема нужна там, где инструкцию применяют: частично понятая
 * инструкция применяется частично, и это худший из исходов. Но тот же строгий
 * разбор стоял и на входе плана от модели — и одна операция без `content`
 * обнуляла весь план, включая шаги, которые были верны.
 *
 * Здесь разбор идёт по частям: каждая операция проверяется отдельно, и
 * непрошедшая отбрасывается с причиной, а не роняет остальное. Шаги
 * проверяются так же. Отброшенное возвращается наружу, чтобы это можно
 * было показать, а не потерять молча.
 */

export type Dropped = {
  /** Где именно: `operations[2]`, `steps[0]`. */
  where: string;
  /** Почему отброшено — формулировка схемы, без пересказа. */
  reason: string;
};

export type ParsedInstructions = {
  instructions: Instructions;
  dropped: Dropped[];
};

function describeIssues(issues: { path: (string | number)[]; message: string }[]): string {
  return issues
    .slice(0, 4)
    .map((issue) => `${issue.path.join('.') || 'значение'}: ${issue.message}`)
    .join('; ');
}

/** Что прислала модель: поля не обязаны быть на месте. */
function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function parseOperations(raw: unknown, dropped: Dropped[]): Operation[] {
  if (!Array.isArray(raw)) return [];

  const result: Operation[] = [];

  raw.forEach((item, index) => {
    const parsed = operationSchema.safeParse(item);

    if (parsed.success) {
      result.push(parsed.data);
      return;
    }

    dropped.push({
      where: `operations[${index}]`,
      reason: describeIssues(parsed.error.issues),
    });
  });

  return result;
}

export type StepParse = { ok: true; step: PlanStep } | { ok: false; reason: string };

/**
 * Разбор одного шага без общего контекста.
 *
 * Нужен и здесь, и в потоковом разборе на стороне сервиса: там шаг приходит
 * из ещё не дописанного JSON, и правила терпимости должны совпадать. Два
 * разных разбора одного формата разошлись бы на первом же шаге без `order`.
 */
export function parseStepLenient(item: unknown, index: number): StepParse {
  const candidate = asRecord(item);
  // `order` у модели бывает и строкой, и вовсе отсутствует: номер шага —
  // это порядок в массиве, и терять шаг из-за него незачем.
  const order =
    typeof candidate.order === 'number'
      ? candidate.order
      : typeof candidate.order === 'string'
        ? Number.parseInt(candidate.order, 10) || index + 1
        : index + 1;

  const parsed = planStepSchema.safeParse({ ...candidate, order });

  return parsed.success
    ? { ok: true, step: parsed.data }
    : { ok: false, reason: describeIssues(parsed.error.issues) };
}

function parseSteps(raw: unknown, dropped: Dropped[]): PlanStep[] {
  if (!Array.isArray(raw)) return [];

  const result: PlanStep[] = [];

  raw.forEach((item, index) => {
    const parsed = parseStepLenient(item, index);

    if (parsed.ok) result.push(parsed.step);
    else dropped.push({ where: `steps[${index}]`, reason: parsed.reason });
  });

  return result;
}

/**
 * Разбор с терпимостью к форме, но не к смыслу.
 *
 * `version` приводится к 1: модель иногда пишет `"version": "1"` или не пишет
 * вовсе, и это не повод отказывать — версия формата одна.
 */
export function parseInstructionsLenient(input: unknown): ParsedInstructions {
  const raw = asRecord(input);
  const dropped: Dropped[] = [];

  const steps = parseSteps(raw.steps, dropped);
  const operations = parseOperations(raw.operations, dropped);
  // Потеря повреждённого снимка превратила бы план в старую инструкцию без защиты.
  const baseFiles = instructionsSchema.shape.baseFiles.safeParse(raw.baseFiles);
  if (!baseFiles.success) throw new Error('Некорректный снимок файлов baseFiles');
  const target = instructionsSchema.shape.target.safeParse(raw.target);
  if (!target.success) throw new Error('Некорректный целевой проект target');

  const summary =
    typeof raw.summary === 'string' && raw.summary.trim().length > 0
      ? raw.summary
      : steps.length > 0
        ? steps.map((step) => step.title).join('; ')
        : 'План правки';

  return {
    instructions: {
      version: 1,
      summary,
      steps,
      operations,
      ...(baseFiles.data ? { baseFiles: baseFiles.data } : {}),
      ...(target.data ? { target: target.data } : {}),
    },
    dropped,
  };
}

/**
 * Строгая проверка уже собранного плана.
 *
 * Нужна на границе применения: то, что прошло сюда, будет записано на диск.
 */
export function isApplicable(instructions: Instructions): boolean {
  return instructionsSchema.safeParse(instructions).success;
}
