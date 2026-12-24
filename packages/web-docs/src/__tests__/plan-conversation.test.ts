import { describe, expect, it } from 'vitest';
import { planContext, withPlanHistory } from '../ask/planConversation';

describe('продолжение чата планировщика', () => {
  it('ограничивает отдельную историю во вселенной, сохраняя последние уточнения', () => {
    const context = planContext([
      { role: 'assistant', content: 'x'.repeat(25000) },
      { role: 'user', content: 'Только backend' },
    ]);
    expect(context).toHaveLength(12000);
    expect(context.endsWith('Пользователь: Только backend')).toBe(true);
    expect(planContext([])).toBe('');
  });

  it('добавляет предыдущий план и уточнение текущей задачи', () => {
    const task = withPlanHistory('Добавь проверку ошибок', [
      { role: 'user', content: 'Поменяй поиск' },
      { role: 'assistant', content: 'Обновить функцию search в src/search.ts' },
    ]);
    expect(task).toContain('Пользователь: Поменяй поиск');
    expect(task).toContain('Планировщик: Обновить функцию search');
    expect(task.endsWith('ТЕКУЩАЯ ЗАДАЧА:\nДобавь проверку ошибок')).toBe(true);
  });

  it('не меняет первый вопрос и сохраняет новый вопрос при ограничении истории', () => {
    expect(withPlanHistory('Первый вопрос', [])).toBe('Первый вопрос');
    const question = 'Новая задача'.repeat(10000);
    const task = withPlanHistory(question, [
      { role: 'assistant', content: 'старый ответ'.repeat(20000) },
    ]);
    expect(task.length).toBeLessThanOrEqual(120000);
    expect(task.endsWith(question)).toBe(true);
  });
});
