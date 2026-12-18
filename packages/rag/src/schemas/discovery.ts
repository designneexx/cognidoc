import { z } from 'zod';

/** Выбор маршрута не является фактом: пути дополнительно проверяются по показанному каталогу. */
export const discoverySchema = z.object({
  paths: z.array(z.string().min(1).max(1000)).max(12).default([]),
  queries: z.array(z.string().min(1).max(300)).max(5).default([]),
});
