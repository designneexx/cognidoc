import { z } from 'zod';

/** Подсказки продолжения могут прийти и из сохранённого чата без runId.
 * Право чтения проверяется заново по текущему каталогу или билету галактики. */
const line = z.number().int().positive().safe();
const continuationRead = z
  .array(
    z
      .object({
        path: z
          .string()
          .min(1)
          .max(400)
          .regex(/^[^\p{Cc}]+$/u),
        fromLine: line.optional(),
        toLine: line.optional(),
      })
      .refine(
        ({ fromLine = 1, toLine }) =>
          toLine === undefined || (toLine >= fromLine && toLine - fromLine < 200),
      ),
  )
  .max(6);

/** Запрос от фронта. Валидируется на границе: тело приходит из сети. */
export const askRequestSchema = z.object({
  question: z.string().min(1).max(120_000),
  mode: z.enum(['chat', 'reasoning', 'full', 'short']).default('chat'),
  parentRunId: z.string().uuid().optional(),
  parentToken: z.string().uuid().optional(),
  continuationRead: continuationRead.optional(),
  history: z
    .array(
      z.object({
        role: z.enum(['user', 'assistant']),
        content: z.string().max(240_000),
      }),
    )
    .max(20)
    .optional(),
});

export type AskRequest = z.infer<typeof askRequestSchema>;

export const controlRequestSchema = z.object({
  token: z.string().uuid(),
  action: z.enum(['pause', 'resume', 'stop']),
});

export const feedbackRequestSchema = z.object({
  token: z.string().uuid(),
  rating: z.enum(['good', 'bad']),
});

export const focusRequestSchema = z.object({
  token: z.string().uuid(),
  selectedIds: z.array(z.string().min(1).max(40)).max(12),
  note: z.string().max(12000).default(''),
});

/** Запрос на составление плана правок. */
const task = z.string().trim().min(1).max(128000);
export const planRequestSchema = z.union([
  z.object({
    task,
    mode: z.literal('instructions').optional(),
    context: z.string().max(12000).optional(),
  }),
  z.object({
    task,
    mode: z.literal('outline'),
    context: z.string().max(12000).optional(),
    workspace: z.string().min(1).max(4096),
    generation: z.string().min(1).max(512),
  }),
]);

export type PlanRequest = z.infer<typeof planRequestSchema>;
