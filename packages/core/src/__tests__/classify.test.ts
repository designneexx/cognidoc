import { describe, expect, it } from 'vitest';
import { buildCategories } from '../system/emit/categories';
import { classifyNode, signaturesOf, applyClassification } from '../system/emit/classify';
import type { Capability } from '../types';

/**
 * Классификация проверяется по четырём обещаниям, ради которых она заведена.
 *
 * Первое: один файл содержит сущности разных категорий — иначе возврат к
 * файловой навигации. Второе: служебный файл не попадает в продуктовую
 * категорию, каким бы ни было описание его ключей. Третье: сущность без
 * оснований не получает категорию вовсе. Четвёртое: отнесение всегда
 * объяснено — читатель видит, на чём оно держится.
 */

function capability(name: string, rationale = `признак «${name}»`): Capability {
  return {
    id: name.toLowerCase(),
    name,
    rationale,
    aliases: [],
    origin: 'final',
    confidence: 0.8,
  };
}

function node(partial: Partial<Parameters<typeof classifyNode>[0]['node']> & { name: string }) {
  return {
    kind: 'функция',
    description: `описание ${partial.name}`,
    relPath: 'src/a.ts',
    declaration: `function ${partial.name}()`,
    tags: [] as string[],
    ...partial,
  };
}

const VOCABULARY = [capability('Проверка доказательств'), capability('Кэширование ответов')];

describe('отнесение одной сущности', () => {
  it('относит по содержанию, когда слова возможности есть в описании', () => {
    const assignment = classifyNode({
      node: node({
        name: 'checkEvidence',
        description: 'проверка доказательств утверждения по строкам кода',
      }),
      proposed: ['Проверка доказательств'],
      signatures: signaturesOf(VOCABULARY),
    });

    expect(assignment.category).toBe('Проверка доказательств');
    expect(assignment.basis).toBe('content');
    expect(assignment.evidence.length).toBeGreaterThan(0);
  });

  it('принимает имя от модели, но помечает основание как слабое', () => {
    const assignment = classifyNode({
      node: node({ name: 'run', description: 'запускает проход по файлам проекта' }),
      proposed: ['Проверка доказательств'],
      signatures: signaturesOf(VOCABULARY),
    });

    expect(assignment.category).toBe('Проверка доказательств');
    expect(assignment.basis).toBe('model');
  });

  it('не ставит категорию, если модель ничего не назвала', () => {
    const assignment = classifyNode({
      node: node({ name: 'run', description: 'что-то делает' }),
      proposed: [],
      signatures: signaturesOf(VOCABULARY),
    });

    expect(assignment.category).toBeUndefined();
    expect(assignment.basis).toBe('insufficient');
  });

  it('относит тест в служебную группу, даже если модель назвала продукт', () => {
    const assignment = classifyNode({
      node: node({
        name: 'checkEvidence',
        relPath: 'src/__tests__/critic.test.ts',
        description: 'проверка доказательств утверждения',
      }),
      proposed: ['Проверка доказательств'],
      signatures: signaturesOf(VOCABULARY),
    });

    expect(assignment.category).toBe('Тесты');
    expect(assignment.basis).toBe('path');
  });

  it('относит конфигурацию в её группу, а не в продуктовую возможность', () => {
    const assignment = classifyNode({
      node: node({
        name: 'scripts',
        kind: 'конфигурация',
        relPath: 'package.json',
        description: 'сборка проверка документация тестирование',
      }),
      proposed: ['Проверка доказательств'],
      signatures: signaturesOf(VOCABULARY),
    });

    expect(assignment.category).toBe('Конфигурация и сборка');
    expect(assignment.basis).toBe('path');
  });

  it('не пропускает служебную группу как возможность модели', () => {
    const assignment = classifyNode({
      node: node({ name: 'run', description: 'что-то делает' }),
      proposed: ['Тесты'],
      signatures: signaturesOf(VOCABULARY),
    });

    expect(assignment.category).toBeUndefined();
  });
});

describe('смешанные файлы', () => {
  const mixed = [
    {
      key: 'src/a.ts#checkEvidence:1-3',
      name: 'checkEvidence',
      kind: 'функция',
      description: 'проверка доказательств утверждения',
      relPath: 'src/a.ts',
      fromLine: 1,
      toLine: 3,
      tags: [],
      capabilities: ['Проверка доказательств'],
    },
    {
      key: 'src/a.ts#cache:5-9',
      name: 'cache',
      kind: 'функция',
      description: 'кэширование ответов модели',
      relPath: 'src/a.ts',
      fromLine: 5,
      toLine: 9,
      tags: [],
      capabilities: ['Кэширование ответов'],
    },
  ];

  it('разносит сущности одного файла по разным категориям', () => {
    const categories = buildCategories({
      capabilities: VOCABULARY,
      nodes: mixed,
      synthesis: [],
      allParts: ['src/a.ts'],
    });

    const byName = new Map(categories.map((item) => [item.name, item.nodes.map((n) => n.name)]));

    expect(byName.get('Проверка доказательств')).toEqual(['checkEvidence']);
    expect(byName.get('Кэширование ответов')).toEqual(['cache']);
  });

  it('даёт файлу обе категории в навигации, а не одну', () => {
    const classified = applyClassification(mixed, VOCABULARY);
    const used = classified.map((item) => item.category);

    expect([...new Set(used)].sort()).toEqual(['Кэширование ответов', 'Проверка доказательств']);
  });
});

describe('соседние файлы разных типов', () => {
  it('не смешивает продуктовый код и конфигурацию в одну группу', () => {
    const categories = buildCategories({
      capabilities: VOCABULARY,
      nodes: [
        {
          key: 'src/a.ts#checkEvidence:1-3',
          name: 'checkEvidence',
          kind: 'функция',
          description: 'проверка доказательств утверждения',
          relPath: 'src/a.ts',
          fromLine: 1,
          toLine: 3,
          tags: [],
          capabilities: ['Проверка доказательств'],
        },
        {
          key: 'package.json#scripts:1-9',
          name: 'scripts',
          kind: 'конфигурация',
          description: 'сборка проверка тестирование документация',
          relPath: 'package.json',
          fromLine: 1,
          toLine: 9,
          tags: [],
          capabilities: ['Проверка доказательств'],
        },
      ],
      synthesis: [],
      allParts: ['src/a.ts', 'package.json'],
    });

    const product = categories.find((item) => item.name === 'Проверка доказательств');
    const config = categories.find((item) => item.name === 'Конфигурация и сборка');

    expect(product?.nodes.map((n) => n.name)).toEqual(['checkEvidence']);
    expect(config?.nodes.map((n) => n.name)).toEqual(['scripts']);
    expect(config?.rationale).toContain('сборку');
  });

  it('создаёт служебную категорию из узлов, даже если словаря она не касается', () => {
    const categories = buildCategories({
      capabilities: VOCABULARY,
      nodes: [
        {
          key: 'src/b.spec.ts#run:1-3',
          name: 'run',
          kind: 'функция',
          description: 'проверяет поведение',
          relPath: 'src/b.spec.ts',
          fromLine: 1,
          toLine: 3,
          tags: [],
          capabilities: ['Проверка доказательств'],
        },
      ],
      synthesis: [],
      allParts: ['src/b.spec.ts'],
    });

    const tests = categories.find((item) => item.name === 'Тесты');

    expect(tests?.nodes.map((n) => n.name)).toEqual(['run']);
    expect(categories.some((item) => item.name === 'Проверка доказательств')).toBe(false);
  });
});

describe('основания отнесения', () => {
  it('ставит в «Прочее» сущность без возможности и говорит об этом', () => {
    const categories = buildCategories({
      capabilities: VOCABULARY,
      nodes: [
        {
          key: 'src/a.ts#stray:1-3',
          name: 'stray',
          kind: 'функция',
          description: 'непонятно что',
          relPath: 'src/a.ts',
          fromLine: 1,
          toLine: 3,
          tags: [],
          capabilities: [],
        },
      ],
      synthesis: [],
      allParts: ['src/a.ts'],
    });

    const other = categories.find((item) => item.name === 'Прочее');

    expect(other?.nodes.map((n) => n.name)).toEqual(['stray']);
    expect(other?.rationale).toContain('не отнесено');
  });

  it('сохраняет адрес сущности: без строк отнесение не проверить', () => {
    const categories = buildCategories({
      capabilities: VOCABULARY,
      nodes: mixedNodes(),
      synthesis: [],
      allParts: ['src/a.ts'],
    });

    const first = categories.flatMap((item) => item.nodes)[0];

    expect(first?.relPath).toBe('src/a.ts');
    expect(first?.fromLine).toBeGreaterThan(0);
    expect(first?.key).toContain('src/a.ts#');
  });
});

function mixedNodes() {
  return [
    {
      key: 'src/a.ts#checkEvidence:1-3',
      name: 'checkEvidence',
      kind: 'функция',
      description: 'проверка доказательств утверждения',
      relPath: 'src/a.ts',
      fromLine: 1,
      toLine: 3,
      tags: [],
      capabilities: ['Проверка доказательств'],
    },
  ];
}
