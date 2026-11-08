import { describe, expect, it } from 'vitest';
import {
  acceptCapabilities,
  draftCapabilities,
  nodeKey,
  normaliseName,
  refineCapabilities,
  withAliases,
} from '../system/emit/capabilities';
import type { Capability } from '../types';

/**
 * Словарь возможностей проверяется по свойствам, от которых зависит вся
 * навигация: он устойчив между прогонами, замкнут (выдуманное имя не проходит)
 * и не тянет за собой догадку Архитектора, которую отчёты не подтвердили.
 */

function capability(name: string, parent?: string): Capability {
  return {
    id: name.toLowerCase(),
    name,
    rationale: `признак «${name}»`,
    aliases: [],
    ...(parent ? { parent } : {}),
    origin: 'final',
    confidence: 0.8,
  };
}

describe('черновик возможностей', () => {
  it('превращает догадки Архитектора в направления, помеченные черновиком', () => {
    const draft = draftCapabilities([
      { name: 'Работа с кэшем', rationale: 'есть каталог cache', confidence: 0.6 },
    ]);

    expect(draft).toEqual([
      {
        id: 'работа-с-кэшем',
        name: 'Работа с кэшем',
        rationale: 'есть каталог cache',
        aliases: [],
        origin: 'draft',
        confidence: 0.6,
      },
    ]);
  });

  it('не создаёт двух возможностей с одним адресом', () => {
    const draft = draftCapabilities([
      { name: 'Кэш', rationale: 'первый', confidence: 0.5 },
      { name: 'КЭШ', rationale: 'второй', confidence: 0.5 },
    ]);

    expect(draft).toHaveLength(1);
  });

  it('держит уверенность в границах шкалы, даже если модель вышла за них', () => {
    const draft = draftCapabilities([
      { name: 'A', rationale: 'r', confidence: 4 },
      { name: 'B', rationale: 'r', confidence: -3 },
    ]);

    expect(draft.map((item) => item.confidence)).toEqual([1, 0]);
  });
});

describe('уточнение по отчётам', () => {
  const drafts = [capability('Доступ'), capability('Платежи')];

  it('отбрасывает направление, которого отчёты не подтвердили', () => {
    const refined = refineCapabilities(drafts, ['Доступ'], []);

    expect(refined.map((item) => item.name)).toEqual(['Доступ']);
    expect(refined[0]?.origin).toBe('final');
  });

  it('добавляет возможность, найденную в отчётах сверх черновика', () => {
    const refined = refineCapabilities(
      drafts,
      ['Доступ'],
      [{ name: 'Аудит изменений', rationale: 'есть в двух частях' }],
    );

    expect(refined.map((item) => item.name)).toEqual(['Доступ', 'Аудит изменений']);
  });

  it('не добавляет возможность, если её адрес уже занят', () => {
    const refined = refineCapabilities(
      drafts,
      ['Доступ'],
      [{ name: 'доступ', rationale: 'повтор' }],
    );

    expect(refined.filter((item) => normaliseName(item.name) === 'доступ')).toHaveLength(1);
  });

  it('убирает пункт черновика, разбитый на несколько — он назван заново', () => {
    const refined = refineCapabilities(
      [capability('Ядро')],
      [],
      [
        { name: 'Проверка путей', rationale: 'r' },
        { name: 'Запись файлов', rationale: 'r' },
      ],
    );

    expect(refined.map((item) => item.name)).toEqual(['Проверка путей', 'Запись файлов']);
  });
});

describe('написания и приём имён', () => {
  it('сливает повторы и не копит больше двенадцати написаний', () => {
    const aliases = withAliases(capability('Кэш'), [
      'кэш',
      'Кэширование',
      ...Array.from({ length: 15 }, (_, index) => `вариант ${index}`),
    ]);

    expect(aliases.aliases).toHaveLength(12);
    expect(aliases.aliases).toContain('кэш');
  });

  it('пропускает только имена из словаря и приводит их к канону', () => {
    const accepted = acceptCapabilities(
      ['доступ', 'Выдуманная', 'Доступ', 'Хранение'],
      [capability('Доступ'), capability('Хранение')],
    );

    expect(accepted).toEqual(['Доступ', 'Хранение']);
  });

  it('возвращает пусто, если модель не назвала ни одной известной возможности', () => {
    expect(acceptCapabilities(['своё имя'], [capability('Доступ')])).toEqual([]);
  });
});

describe('ключ узла', () => {
  it('различает одноимённые сущности из разных файлов', () => {
    const first = nodeKey({ relPath: 'a.ts', name: 'load', fromLine: 1, toLine: 3 });
    const second = nodeKey({ relPath: 'b.ts', name: 'load', fromLine: 1, toLine: 3 });

    expect(first).not.toBe(second);
  });

  it('устойчив к повторному вычислению: из него выходят ссылки и навигация', () => {
    const node = { relPath: 'src/a.ts', name: 'run', fromLine: 10, toLine: 20 };

    expect(nodeKey(node)).toBe(nodeKey({ ...node }));
    expect(nodeKey(node)).toBe('src/a.ts#run:10-20');
  });
});
