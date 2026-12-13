import { z } from 'zod';

const questionText = z.string().trim().min(1).max(1000);
// UI передаёт модели пункты с text/id/status. Возвращённый text имеет тот же
// смысл, что строка; идентификаторы и статусы по-прежнему назначает сервер.
const question = z.union([
  questionText,
  z.object({ text: questionText }).transform((item) => item.text),
]);

/** Пути проверяются ещё раз по фактическому каталогу; схема ограничивает стоимость шага. */
const decision = z.object({
  questions: z.array(question).max(12).default([]),
  resolvedQuestions: z
    .array(
      z.object({
        id: z.string().min(1).max(40),
        sources: z.array(z.string()).min(1).max(12),
      }),
    )
    .max(12)
    .default([]),
  read: z.array(z.string()).max(12).default([]),
  analyse: z.array(z.string()).max(6).default([]),
  list: z.array(z.string()).max(6).default([]),
  queries: z.array(z.string()).max(5).default([]),
  contexts: z.record(z.string(), z.array(z.string()).max(8)).default({}),
  reanalyse: z.record(z.string(), z.string().trim().min(1).max(500)).default({}),
  inspect: z
    .array(
      z
        .object({
          path: z.string(),
          fromLine: z.number().int().min(1),
          toLine: z.number().int().min(1),
        })
        .refine(
          (range) => range.toLine >= range.fromLine && range.toLine - range.fromLine < 200,
          'За один раз можно просмотреть до 200 строк',
        ),
    )
    .max(6)
    .default([]),
  enough: z.boolean().default(false),
  note: z.string().default(''),
  fileDescriptions: z
    .array(z.object({ path: z.string().min(1), description: z.string().trim().min(1).max(2000) }))
    .max(18)
    .default([]),
  findings: z
    .array(z.object({ text: z.string().max(3000), sources: z.array(z.string()).min(1).max(12) }))
    .max(5)
    .default([]),
});

/** null в необязательном поле означает отсутствие действия, как пропущенное поле. */
export const researchDecisionSchema = z.preprocess((value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, item === null ? undefined : item]),
  );
}, decision);
export type ResearchDecision = z.infer<typeof researchDecisionSchema>;
