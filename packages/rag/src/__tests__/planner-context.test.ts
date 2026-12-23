import { describe, expect, it } from 'vitest';
import { planRequestSchema } from '../schemas/routing';

describe('контекст повторной правки', () => {
  it('принимает историю проверок отдельно от задачи и сохраняет старый формат', () => {
    const task = 'Исправь расчёт';
    const context = 'Ошибка в price.test.ts';
    expect(planRequestSchema.parse({ task })).toEqual({ task });
    expect(planRequestSchema.parse({ task, context })).toEqual({ task, context });
    expect(planRequestSchema.parse({ task, context, mode: 'instructions' })).toEqual({
      task,
      context,
      mode: 'instructions',
    });
    expect(planRequestSchema.safeParse({ task, context: 'x'.repeat(12001) }).success).toBe(false);
    expect(planRequestSchema.safeParse({ task, context, mode: 'outline' }).success).toBe(false);
  });
});
