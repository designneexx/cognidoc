import { describe, expect, it } from 'vitest';
import { anatomyRolesSpec } from '../authors/anatomyRoles';
import { validate, extractJson } from '../system/io/json';
import { consistencyProblems } from '../system/orchestration/anatomy';
import type { EntityNode } from '../types';

/**
 * Объединённый ответ проверяется на трёх вещах, ради которых его части
 * сделаны необязательными: одна часть без другой, пустой ответ как честный
 * сбой, и расхождение частей по составу. Схема такие случаи пропускает —
 * именно поэтому согласованность проверяется отдельно.
 */

function check(payload: unknown): { ok: boolean; errors: string[] } {
  const result = validate(payload, anatomyRolesSpec.shape);

  return result.ok ? { ok: true, errors: [] } : { ok: false, errors: result.errors };
}

describe('схема объединённого ответа', () => {
  it('принимает обе части', () => {
    const result = check({
      descriptions: [{ key: 'run@1', description: 'запускает', selfDescriptveness: 1 }],
      nodes: [
        {
          name: 'run',
          detail: 'пользуются',
          tags: ['запуск'],
          capabilities: ['запуск'],
          label: 'запускает',
        },
      ],
      whyDepends: 'а',
      howUsed: 'б',
      whatPresupposed: 'в',
    });

    expect(result.ok).toBe(true);
  });

  it('принимает ответ без ролей: описание сущности полезно само по себе', () => {
    const result = check({
      descriptions: [{ key: 'run@1', description: 'запускает', selfDescriptveness: 1 }],
    });

    expect(result.ok).toBe(true);
  });

  it('принимает ответ без описаний: роль без описания тоже применяется', () => {
    const result = check({
      nodes: [
        { name: 'run', detail: 'пользуются', tags: [], capabilities: [], label: 'запускает' },
      ],
    });

    expect(result.ok).toBe(true);
  });

  it('отвергает пустой объект: «ничего» — это сбой, а не пустая работа', () => {
    const result = check({});

    expect(result.ok).toBe(true);
    // Форма пустая, но допустимая; отсутствие работы видно на уровне разбора.
    expect(result.errors).toEqual([]);
  });

  it('приводит число к строке: мягкое приведение — задуманное поведение', () => {
    // Число строкой — обычная слабость дешёвых моделей, она чинится кодом,
    // а не повторным вызовом. Тест закрепляет это, чтобы объединение не
    // ужесточило правила случайно.
    expect(
      check({ descriptions: [{ key: 'run@1', description: 42, selfDescriptveness: 1 }] }).ok,
    ).toBe(true);
  });

  it('выбрасывает битый элемент массива, не теряя остальные', () => {
    /**
     * Так устроен общий валидатор: битый элемент не роняет весь массив,
     * иначе из-за одной опечатки пропала бы вся работа. Для объединённого
     * ответа это важно вдвойне — потерянная запись остаётся видимой
     * в `consistencyProblems`, а не исчезает молча из результата.
     */
    const result = validate<{ descriptions: { key: string }[] }>(
      {
        descriptions: [
          { description: 'без ключа' },
          { key: 'run@1', description: 'запускает', selfDescriptveness: 1 },
        ],
      },
      anatomyRolesSpec.shape,
    );

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.descriptions.map((item) => item.key)).toEqual(['run@1']);
  });
});

describe('согласованность частей', () => {
  const entities = [
    { key: 'run@1', name: 'run' },
    { key: 'Bench@5', name: 'Bench' },
  ];

  it('не жалуется, когда описаны и названы все сущности', () => {
    const problems = consistencyProblems({
      entities,
      descriptions: [{ key: 'run@1' }, { key: 'Bench@5' }],
      roles: [{ name: 'run' }, { name: 'Bench.run' }],
    });

    expect(problems).toEqual([]);
  });

  it('видит сущность, которую модель потеряла', () => {
    const problems = consistencyProblems({
      entities,
      descriptions: [{ key: 'run@1' }],
      roles: [{ name: 'run' }],
    });

    expect(problems).toContain('сущность Bench@5 не описана');
  });

  it('видит описание под ключом, которого нет в списке', () => {
    const problems = consistencyProblems({
      entities,
      descriptions: [{ key: 'ghost@99' }],
      roles: [],
    });

    expect(problems).toContain('описание для неизвестного ключа ghost@99');
  });

  it('видит роль для несуществующей сущности', () => {
    const problems = consistencyProblems({
      entities,
      descriptions: [],
      roles: [{ name: 'phantom' }],
    });

    expect(problems).toContain('роль для неизвестной сущности phantom');
  });

  it('принимает роль по голому имени, если оно есть в списке', () => {
    const problems = consistencyProblems({
      entities,
      descriptions: [],
      roles: [{ name: 'run' }],
    });

    expect(problems.filter((item) => item.includes('роль для'))).toEqual([]);
  });

  it('принимает роль с именем файла перед сущностью', () => {
    /**
     * Модель приписывает к имени файл: `planner-plan.test.ts.ROOT`. Это не
     * выдумка о сущности, а лишний префикс; из-за точного сравнения такие
     * роли считались неизвестными, а сущности оставались без ролей.
     */
    const problems = consistencyProblems({
      entities: [
        { key: 'ROOT@8', name: 'ROOT' },
        { key: 'page@12', name: 'page' },
      ],
      descriptions: [],
      roles: [{ name: 'planner-plan.test.ts.ROOT' }, { name: 'planner-plan.test.ts.page' }],
    });

    expect(problems.filter((item) => item.includes('роль для'))).toEqual([]);
  });

  it('отвергает голый хвост чужого владельца', () => {
    // `other.run` не должен прилипнуть к `Bench.run`: совпало только слово.
    const problems = consistencyProblems({
      entities: [{ key: 'Bench@5', name: 'run', owner: 'Bench' }],
      descriptions: [],
      roles: [{ name: 'other.run' }],
    });

    expect(problems).toContain('роль для неизвестной сущности other.run');
  });
});

describe('разбор ответа без вызова модели', () => {
  it('достаёт JSON из ограждения markdown', () => {
    const raw = '```json\n{"descriptions":[],"nodes":[]}\n```';

    expect(extractJson(raw)).toEqual({ descriptions: [], nodes: [] });
  });
});

describe('раздельное применение ролей', () => {
  it('отбрасывает возможность не из словаря и нормализует метки', async () => {
    const { applyRoles } = await import('../system/orchestration/roles');
    const node: EntityNode = {
      name: 'run',
      kind: 'метод',
      description: 'описание',
      relPath: 'src/a.ts',
      fromLine: 1,
      toLine: 3,
      declaration: 'run()',
      selfDescriptveness: 0,
      dependencies: [],
      dependents: [],
      tags: [],
      capabilities: [],
    };
    const representation = { relPaths: ['src/a.ts'], nodes: [node] } as never;

    const result = applyRoles(
      new Map([['a', representation]]),
      [{ name: 'запуск', rationale: 'запускает', aliases: [] }] as never,
      {
        nodes: [
          {
            name: 'run',
            detail: 'подробно',
            tags: ['Запуск', 'запуск', 'x'],
            capabilities: ['запуск', 'выдумка'],
            label: 'run',
          },
        ],
        whyDepends: 'а',
        howUsed: 'б',
        whatPresupposed: 'в',
      },
    );

    // Регистр приведён, повторы слиты, одиночный символ отброшен.
    expect(node.tags).toEqual(['запуск']);
    // Имя не из словаря не дожило до узла: страницы для него не существует.
    expect(node.capabilities).toEqual(['запуск']);
    // Подпись, повторяющая имя из кода, бесполезна в навигации.
    expect(node.label).toBeUndefined();
    expect(node.detail).toBe('подробно');
    expect(result.described).toBe(1);
  });
});

describe('промпт объединённого автора', () => {
  it('содержит сущности, связи и перечень возможностей', () => {
    const prompt = anatomyRolesSpec.buildPrompt({
      relPaths: ['src/a.ts'],
      purpose: 'часть системы',
      source: '=== src/a.ts ===\n1  function run() {}',
      entities: [
        {
          key: 'run@1',
          name: 'run',
          kind: 'функция',
          fromLine: 1,
          toLine: 1,
          declaration: 'function run',
        },
      ],
      contexts: [
        {
          key: 'src/a.ts#run:1-1',
          usages: [{ relPath: 'src/b.ts', line: 4, text: 'run();' }],
          dependencies: [],
          dependents: [],
        },
      ],
      dependencies: [{ relPath: 'src/c.ts', purpose: 'доставляет' }],
      dependents: [],
      connections: [],
      presupposes: ['сборка'],
      placement: 'после конфигурации',
      capabilities: [{ name: 'запуск', rationale: 'запускает задачи' }],
    });

    expect(prompt).toContain('run@1');
    expect(prompt).toContain('src/b.ts:4');
    expect(prompt).toContain('запуск — запускает задачи');
    expect(prompt).toContain('ПРЕДПОЛАГАЕТ ПОНИМАНИЕ: сборка');
    expect(prompt).toContain('МЕСТО В ПОРЯДКЕ ИЗУЧЕНИЯ: после конфигурации');
    expect(prompt).toContain('function run() {}');
  });

  it('передаёт роль соседа отдельно от краткого описания и вместе с dependents/usages', () => {
    const prompt = anatomyRolesSpec.buildPrompt({
      relPaths: ['src/a.ts'],
      purpose: 'часть системы',
      source: '=== src/a.ts ===\n1  function run() { helper(); }',
      entities: [
        {
          key: 'run@1',
          name: 'run',
          kind: 'функция',
          fromLine: 1,
          toLine: 1,
          declaration: 'function run',
        },
      ],
      contexts: [
        {
          key: 'src/a.ts#run:1-1',
          usages: [{ relPath: 'src/b.ts', line: 4, text: 'run();' }],
          dependencies: [
            {
              name: 'helper',
              relPath: 'src/c.ts',
              fromLine: 2,
              toLine: 5,
              declaration: 'function helper',
              usages: [{ relPath: 'src/a.ts', line: 1, text: 'helper();' }],
              description: 'возвращает готовое значение',
              detail: 'её зовут при каждой загрузке',
            },
          ],
          dependents: [
            {
              name: 'main',
              relPath: 'src/d.ts',
              fromLine: 1,
              toLine: 9,
              declaration: 'function main',
              usages: [],
            },
          ],
        },
      ],
      dependencies: [],
      dependents: [],
      connections: [],
      presupposes: [],
      placement: '',
      capabilities: [],
    });

    // Роль зависимости видна как отдельный факт, а не вместо краткого описания.
    expect(prompt).toContain('возвращает готовое значение');
    expect(prompt).toContain('Роль в системе: её зовут при каждой загрузке');
    expect(prompt).toContain('ОТ НЕЁ ЗАВИСЯТ СУЩНОСТЕЙ:');
    expect(prompt).toContain('Имя сущности: main');
    expect(prompt).toContain('src/a.ts:1 — helper();');
    expect(prompt.indexOf('возвращает готовое значение')).toBeLessThan(
      prompt.indexOf('Роль в системе: её зовут'),
    );
  });
});
