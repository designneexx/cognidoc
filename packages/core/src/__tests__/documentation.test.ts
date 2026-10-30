import { describe, expect, it } from 'vitest';
import { computeClaimMetrics } from '../system/claims';
import { buildDocumentation, type DocumentationInput } from '../system/emit/documentation';
import type { Claim, ClaimStatus, Component, FileNode, FileRepresentation } from '../types';

/**
 * Опубликованная документация проверяется по двум свойствам, которые нельзя
 * оставить на усмотрение генерации: навигация идёт по смысловым категориям,
 * а в публикацию попадает только то, что прошло проверку.
 */

function file(id: string, relPath: string): FileNode {
  return {
    id,
    relPath,
    absPath: `/p/${relPath}`,
    name: relPath.split('/').pop() ?? relPath,
    ext: '.ts',
    sizeBytes: 10,
    isBinary: false,
  };
}

function claim(statement: string, status: ClaimStatus): Claim {
  return {
    statement,
    confidence: 0.9,
    evidence: [{ relPath: 'src/auth.ts', fromLine: 1, toLine: 3 }],
    verdict: { status, reason: 'причина', checkedBy: 'critic' },
  };
}

const CLAIMS = [
  claim('подтверждённое', 'supported'),
  claim('без свидетельств', 'insufficient_evidence'),
  claim('проверка сорвалась', 'unverified'),
  claim('отвергнутое критиком', 'refuted'),
];

function representation(componentId: string, claims: Claim[] = []): FileRepresentation {
  return {
    componentId,
    relPaths: [],
    title: 'Часть системы',
    purpose: 'назначение части',
    responsibilities: ['делает дело'],
    entities: [],
    claims,
    confidence: 0.9,
    openQuestions: [],
    resolved: [
      {
        question: 'как связано?',
        answer: 'через вызов',
        answered: true,
        scope: 'project',
        evidence: [],
      },
      {
        question: 'а это?',
        answer: 'из кода не выводится',
        answered: false,
        scope: 'outside',
        evidence: [],
      },
    ],
  };
}

function makeInput(): DocumentationInput {
  const auth = file('f1', 'src/auth.ts');
  const db = file('f2', 'src/db.ts');

  const components: Component[] = [
    { id: 'c1', fileIds: ['f1'], isCycle: false },
    { id: 'c2', fileIds: ['f2'], isCycle: false },
  ];

  return {
    documented: [auth, db],
    graph: {
      edges: [],
      dependencies: new Map([['f1', new Set(['f2'])]]),
      dependents: new Map([['f2', new Set(['f1'])]]),
      externals: new Map(),
    },
    classification: {
      groups: [{ name: 'Доступ', rationale: 'вход в систему', componentIds: ['c1'] }],
    },
    metrics: computeClaimMetrics(CLAIMS),
    representations: new Map([
      ['c1', representation('c1', CLAIMS)],
      ['c2', representation('c2')],
    ]),
    verdicts: new Map([
      [
        'c1',
        { componentId: 'c1', primacy: 0.5, kind: 'mechanism', reason: 'ядро', presupposes: [] },
      ],
    ]),
    componentByFile: new Map([
      ['f1', components[0]!],
      ['f2', components[1]!],
    ]),
    fileById: new Map([
      ['f1', auth],
      ['f2', db],
    ]),
    layerOfFile: new Map([
      ['f1', 1],
      ['f2', 0],
    ]),
    synthesis: [],
    layerCount: 2,
    overview: '# обзор',
    projectName: 'Проект',
    purpose: 'зачем он',
  };
}

describe('опубликованная документация', () => {
  it('группирует части по смыслу, а не по каталогам', () => {
    const groups = buildDocumentation(makeInput()).categories;

    expect(groups[0]?.name).toBe('Доступ');
    expect(groups[0]?.rationale).toBe('вход в систему');
    expect(groups[0]?.parts).toEqual(['src/auth.ts']);
  });

  it('не теряет часть, которой не досталось категории', () => {
    const other = buildDocumentation(makeInput()).categories.find(
      (group) => group.name === 'Прочее',
    );

    expect(other?.parts).toEqual(['src/db.ts']);
  });

  it('не двоит категорию, если Классификатор назвал её как служебную корзину', () => {
    const input = makeInput();
    input.classification = {
      groups: [{ name: 'Прочее', rationale: 'так решил классификатор', componentIds: ['c1'] }],
    };

    const names = buildDocumentation(input).categories.map((group) => group.name);

    expect(names).toEqual(['Прочее']);
  });

  it('связывает вложенные категории в обе стороны и считает охват с потомками', () => {
    const input = makeInput();
    input.classification = {
      groups: [
        { name: 'Платформа', rationale: 'всё про инфраструктуру', componentIds: [] },
        { name: 'Доступ', rationale: 'вход', parent: 'Платформа', componentIds: ['c1'] },
      ],
    };

    const doc = buildDocumentation(input);
    const platform = doc.categories.find((item) => item.name === 'Платформа');

    expect(platform?.children).toEqual(['Доступ']);
    expect(platform?.parts).toEqual([]);
    expect(platform?.coveredParts).toEqual(['src/auth.ts']);
    expect(doc.roots).toContain('Платформа');
    expect(doc.roots).not.toContain('Доступ');
  });

  it('допускает часть сразу в нескольких категориях', () => {
    const input = makeInput();
    input.classification = {
      groups: [
        { name: 'Доступ', rationale: 'вход', componentIds: ['c1'] },
        { name: 'Хранение', rationale: 'данные', componentIds: ['c1', 'c2'] },
      ],
    };

    const doc = buildDocumentation(input);

    expect(doc.pages['src/auth.ts']?.groups).toEqual(['Доступ', 'Хранение']);
    expect(doc.categories.find((item) => item.name === 'Хранение')?.parts).toEqual([
      'src/auth.ts',
      'src/db.ts',
    ]);
  });

  it('берёт описание категории у Синтетика, а не выдумывает заново', () => {
    const input = makeInput();
    input.synthesis = [
      {
        id: 'n1',
        groupName: 'Доступ',
        level: 0,
        title: 'Доступ',
        summary: 'Отвечает за то, кого пускают в систему.',
        keyPoints: ['проверяет учётные данные'],
        constraints: ['не хранит пароли'],
        coveredPaths: ['src/auth.ts'],
      },
    ];

    const access = buildDocumentation(input).categories.find((item) => item.name === 'Доступ');

    expect(access?.summary).toBe('Отвечает за то, кого пускают в систему.');
    expect(access?.keyPoints).toEqual(['проверяет учётные данные']);
  });

  it('публикует только проверенные утверждения', () => {
    const claims = buildDocumentation(makeInput()).pages['src/auth.ts']?.claims ?? [];

    expect(claims.map((item) => item.statement)).toEqual(['подтверждённое']);
  });

  it('не публикует нерешённые вопросы, оставляя только подтверждённые связи', () => {
    const page = buildDocumentation(makeInput()).pages['src/auth.ts'];

    expect(page?.connections.map((item) => item.question)).toEqual(['как связано']);
  });

  it('переносит связи графа в обе стороны вместе с назначением соседа', () => {
    const pages = buildDocumentation(makeInput()).pages;

    expect(pages['src/auth.ts']?.dependsOn).toEqual([
      { relPath: 'src/db.ts', purpose: 'назначение части' },
    ]);
    expect(pages['src/db.ts']?.usedBy[0]?.relPath).toBe('src/auth.ts');
  });

  it('считает в сводке только опубликованное', () => {
    expect(buildDocumentation(makeInput()).summary.verifiedClaims).toBe(1);
  });
});
