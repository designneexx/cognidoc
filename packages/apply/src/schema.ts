import { z } from 'zod';

/**
 * Формат инструкций над проектом.
 *
 * Операция — это полное содержимое файла, а не патч. Патч компактнее, но
 * требует, чтобы модель точно знала текущий текст до строки; промах даёт
 * не отказ, а испорченный файл. Полное содержимое дороже в токенах и честнее
 * в последствиях: применяется либо целиком, либо никак.
 */

export const operationSchema = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('write'),
    /** Путь относительно корня проекта. Абсолютные и выходящие наружу отклоняются. */
    path: z.string().min(1).max(400),
    content: z.string(),
    /** Зачем эта правка. Показывается человеку до применения. */
    reason: z.string().optional(),
  }),
  z.object({
    op: z.literal('delete'),
    path: z.string().min(1).max(400),
    reason: z.string().optional(),
  }),
  z.object({
    op: z.literal('install'),
    packages: z.array(z.string().min(1).max(200)).min(1).max(50),
    dev: z.boolean().optional(),
    reason: z.string().optional(),
  }),
]);

export type Operation = z.infer<typeof operationSchema>;

export const instructionsSchema = z.object({
  version: z.literal(1),
  /** Что это за набор правок одной фразой. */
  summary: z.string().min(1).max(2000),
  /**
   * Пустой список допустим и осмыслен: это отказ составить план —
   * например, когда нужного исходника не показали. Отказ, не прошедший
   * по схеме, превращается в «ошибку формата» и выглядит как поломка,
   * хотя это самый правильный из возможных ответов.
   */
  operations: z.array(operationSchema).max(200),
});

export type Instructions = z.infer<typeof instructionsSchema>;
