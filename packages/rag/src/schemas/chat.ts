import { z } from 'zod';

/**
 * Что модель возвращает на служебных шагах разговора.
 *
 * Отдельно от `routing.ts`: там маршрутизатор выбирал страницы, здесь модель
 * раскладывает вопрос на запросы, проверяет достаточность материала и,
 * если его мало, называет, чего именно не хватает. Формы разные, потому что
 * и задачи разные, а общая схема заставила бы один шаг описывать чужое поле.
 */

/**
 * Разбор вопроса до поиска.
 *
 * `queries` пишутся словами документации, а не вопроса: механизм работает
 * по совпадению слов, и перевод «как запустить» в «скрипты package.json,
 * команда запуска» — вся польза этого шага. `expects` нужен, чтобы выбрать
 * форму ответа: инструкция и обзор — разные документы.
 */
export const chatPlanSchema = z.object({
  queries: z.array(z.string().min(1).max(200)).min(1).max(8),
  expects: z.enum(['fact', 'howto', 'overview', 'change']).default('fact'),
  /** Ответ заведомо большой: несколько подвопросов, а не один факт. */
  expectsLong: z.boolean().default(false),
});

export type ChatPlan = z.infer<typeof chatPlanSchema>;

/**
 * Проверка достаточности.
 *
 * Модель отвечает не «хорош ли ответ», а «хватит ли материала, чтобы ответить
 * на вопрос целиком». При `enough: false` она обязана назвать, чего не хватает,
 * и откуда это взять: без кандидатов добор был бы повторным поиском теми же
 * словами, то есть тем же результатом.
 */
export const gateSchema = z.object({
  enough: z.boolean(),
  missing: z
    .array(
      z.object({
        what: z.string().min(1).max(200),
        candidates: z.array(z.string()).default([]),
        queries: z.array(z.string()).default([]),
      }),
    )
    .default([]),
});

export type Gate = z.infer<typeof gateSchema>;

/** План разбора, когда ответ не влезает в один вызов. */
export const sectionsSchema = z.object({
  thesis: z.string().min(1),
  sections: z
    .array(
      z.object({
        title: z.string().min(1),
        question: z.string().min(1),
        why: z.string().default(''),
        queries: z.array(z.string()).min(1).max(4),
      }),
    )
    .min(1)
    .max(9),
});

export type SectionsPlan = z.infer<typeof sectionsSchema>;
export type SectionPlan = SectionsPlan['sections'][number];
