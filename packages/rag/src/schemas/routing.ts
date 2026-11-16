import { z } from 'zod';

/** Ответ маршрутизатора: какие страницы представления нужны для ответа. */
export const routingSchema = z.object({
  pages: z.array(z.string()).max(20),
  /** Короткое обоснование выбора. Нужно для отладки, пользователю не показывается. */
  reason: z.string().optional(),
});

export type Routing = z.infer<typeof routingSchema>;

/** Запрос от фронта. Валидируется на границе: тело приходит из сети. */
export const askRequestSchema = z.object({
  question: z.string().min(1).max(120_000),
  mode: z.enum(['full', 'short']).default('full'),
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

/** Запрос на составление плана правок. */
export const planRequestSchema = z.object({
  task: z.string().min(1).max(4000),
});

export type PlanRequest = z.infer<typeof planRequestSchema>;
