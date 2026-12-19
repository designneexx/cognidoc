import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withPublicationProgress } from '../system/io/publicationProgress';

describe('ход публикации', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('считает прогресс каждой операции отдельно и выводит итог только по подтверждению', async () => {
    const lines: string[] = [];
    const result = await withPublicationProgress(
      (line) => lines.push(line),
      async (progress) => {
        const mib = 1024 * 1024;
        const file = { stage: 'file', total: 4 * mib, message: 'Запись документации.' } as const;
        progress({ ...file, done: 0 });
        progress({ ...file, done: mib });
        progress({ ...file, done: file.total, message: 'Файл сохранён.' });
        const split = { stage: 'split', total: 400, message: 'Разбиваю документы.' } as const;
        for (let done = 0; done <= split.total; done++) progress({ ...split, done });
        expect(lines).toHaveLength(8);
        expect(lines[1]).toContain('файл · 25% · 1/4 МиБ · осталось 3 МиБ');
        expect(lines[2]).toContain('файл · 100% · 4/4 МиБ] Файл сохранён.');
        expect(lines[5]).toContain('разбиение · 50% · документов 200/400 · осталось 200');
        expect(lines.join(' ')).not.toMatch(/фаза завершена|≈|NaN|Infinity/);
        progress({ stage: 'done', done: 0, total: 0, message: 'Документация опубликована.' });
        return 'путь';
      },
    );
    expect(result).toBe('путь');
    expect(lines.at(-1)).toContain('фаза завершена · 100%');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('оценивает остаток по скорости подтверждённых записей и показывает ожидание вместо прогноза', async () => {
    const lines: string[] = [];
    await withPublicationProgress(
      (line) => lines.push(line),
      async (progress) => {
        const batch = { stage: 'vectors', total: 1000, message: 'Запрашиваю векторы.' } as const;
        progress({ ...batch, done: 0 });
        vi.advanceTimersByTime(5000);
        progress({ ...batch, done: 100, message: 'Порция сохранена.' });
        expect(lines.at(-1)).toContain('10% · фрагментов 100/1000 · осталось 900 · ≈ 45 с');
        vi.advanceTimersByTime(3000);
        progress({ ...batch, done: 100, message: 'Записываю порцию в базу.' });
        vi.advanceTimersByTime(6999);
        expect(lines).toHaveLength(2);
        vi.advanceTimersByTime(1);
        expect(lines.at(-1)).toContain('ожидание 10 с] Записываю порцию в базу.');
        expect(lines.at(-1)).not.toContain('≈');
        vi.advanceTimersByTime(10000);
        expect(lines.at(-1)).toContain('ожидание 20 с');
        progress({ ...batch, done: 1000, message: 'Все векторы записаны.' });
        expect(lines.at(-1)).toContain('векторы · 100%');
      },
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it('не переносит длительность большого вводного документа на весь корпус', async () => {
    const lines: string[] = [];
    await withPublicationProgress(
      (line) => lines.push(line),
      async (progress) => {
        const split = { stage: 'split', total: 2000, message: 'Готовлю фрагменты.' } as const;
        progress({ ...split, done: 0 });
        vi.advanceTimersByTime(8000);
        progress({ ...split, done: 1 });
        expect(lines.at(-1)).toContain('<1%');
        expect(lines.at(-1)).not.toContain('≈');
        vi.advanceTimersByTime(5000);
        progress({ ...split, done: 200 });
        expect(lines.at(-1)).toContain('≈');
      },
    );
  });

  it('ждёт блокировку без вымышленного процента и останавливает таймер при ошибке', async () => {
    const lines: string[] = [];
    await expect(
      withPublicationProgress(
        (line) => lines.push(line),
        async (progress) => {
          progress({ stage: 'lock', done: 0, total: 0, message: 'Жду доступа к проекту.' });
          vi.advanceTimersByTime(10000);
          progress({ stage: 'failed', done: 0, total: 0, message: 'Проект занят.' });
          throw new Error('таймаут');
        },
      ),
    ).rejects.toThrow('таймаут');
    expect(vi.getTimerCount()).toBe(0);
    expect(lines).toHaveLength(3);
    expect(lines[1]).toContain('блокировка проекта · ожидание 10 с');
    expect(lines[2]).toContain('ошибка публикации');
    expect(lines.join(' ')).not.toMatch(/%|фаза завершена|≈|NaN/);
  });
});
