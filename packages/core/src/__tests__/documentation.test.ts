import { describe, expect, it } from 'vitest';
import { computeClaimMetrics } from '../system/claims';
import { buildDocumentation, type DocumentationInput } from '../system/emit/documentation';
import type {
  Capability,
  Claim,
  ClaimStatus,
  Component,
  EntityNode,
  FileNode,
  FileRepresentation,
} from '../types';

/**
 * Опубликованная документация проверяется по двум свойствам, которые нельзя
 * оставить на усмотрение генерации: навигация идёт по смысловым категориям,
 * а в публикацию попадает только то, что прошло проверку.
 *
 * Главное здесь — категория собирается из сущностей, а не из файлов. Настоящий
 * проект это и показал: ярлык на файле означал, что все сущности файла получают
 * один и тот же ярлык, хотя назначения у них разные. Поэтому тест на то, что
 * сущности одной категории живут в разных файлах, а сущности одного файла —
 * в разных категориях, важнее всех остальных.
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

function node(name: string, relPath: string, capabilities: string[]): EntityNode {
  return {
    name,
    kind: 'функция',
    description: `что делает ${name}`,
    relPath,
    fromLine: 1,
    toLine: 3,
    declaration: `function ${name}()`,
    selfDescriptveness: 0.5,
    dependencies: [],
    dependents: [],
    tags: [],
    capabilities,
  };
}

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

const CLAIMS = [
  claim('подтверждённое', 'supported'),
  claim('без свидетельств', 'insufficient_evidence'),
  claim('проверка сорвалась', 'unverified'),
  claim('отвергнутое критиком', 'refuted'),
];

function representation(
  componentId: string,
  claims: Claim[] = [],
  nodes: EntityNode[] = [],
): FileRepresentation {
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
    nodes,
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

/** Два файла: в auth.ts — вход и аудит, в db.ts — хранение и тоже аудит. */
function makeInput(overrides: Partial<DocumentationInput> = {}): DocumentationInput {
  const auth = file('f1', 'src/auth.ts');
  const db = file('f2', 'src/db.ts');

  const components: Component[] = [
    { id: 'c1', fileIds: ['f1'], isCycle: false },
    { id: 'c2', fileIds: ['f2'], isCycle: false },
  ];

  return {
    documented: [auth, db],
    // Переходов в этом сценарии нет: проверяется сборка страниц без них.
    boundaries: [],
    graph: {
      edges: [],
      dependencies: new Map([['f1', new Set(['f2'])]]),
      dependents: new Map([['f2', new Set(['f1'])]]),
      externals: new Map(),
      quality: new Map([
        ['f1', { fidelity: 'high', extractedCount: 1 }],
        ['f2', { fidelity: 'high', extractedCount: 0 }],
      ]),
    },
    capabilities: [capability('Доступ'), capability('Хранение'), capability('Аудит')],
    metrics: computeClaimMetrics(CLAIMS),
    representations: new Map([
      [
        'c1',
        representation('c1', CLAIMS, [
          node('authenticate', 'src/auth.ts', ['Доступ']),
          node('writeAudit', 'src/auth.ts', ['Аудит']),
        ]),
      ],
      [
        'c2',
        representation(
          'c2',
          [],
          [node('load', 'src/db.ts', ['Хранение']), node('logChange', 'src/db.ts', ['Аудит'])],
        ),
      ],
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
    ...overrides,
  };
}

describe('опубликованная документация', () => {
  it('собирает категорию из сущностей разных файлов', () => {
    const audit = buildDocumentation(makeInput()).categories.find(
      (category) => category.name === 'Аудит',
    );

    expect(audit?.nodes.map((item) => item.name).sort()).toEqual(['logChange', 'writeAudit']);
    expect(audit?.parts).toEqual(['src/auth.ts', 'src/db.ts']);
  });

  it('даёт одному файлу столько категорий, сколько назначений у его сущностей', () => {
    const doc = buildDocumentation(makeInput());

    expect(doc.pages['src/auth.ts']?.groups).toEqual(['Доступ', 'Аудит']);
    expect([...(doc.pages['src/db.ts']?.groups ?? [])].sort()).toEqual(['Аудит', 'Хранение']);
  });

  it('не создаёт «Прочее», если каждая сущность нашла свою возможность', () => {
    const other = buildDocumentation(makeInput()).categories.find(
      (category) => category.name === 'Прочее',
    );

    expect(other).toBeUndefined();
  });

  it('не теряет сущность, которой не досталось возможности', () => {
    const input = makeInput();
    const representation = input.representations.get('c2')!;
    representation.nodes = [...(representation.nodes ?? []), node('stray', 'src/db.ts', [])];

    const other = buildDocumentation(input).categories.find((item) => item.name === 'Прочее');

    expect(other?.nodes.map((item) => item.name)).toEqual(['stray']);
    expect(other?.parts).toEqual(['src/db.ts']);
  });

  it('не публикует возможность, у которой нет ни сущностей, ни подкатегорий', () => {
    const input = makeInput({ capabilities: [capability('Доступ'), capability('Пустая')] });

    const names = buildDocumentation(input).categories.map((category) => category.name);

    expect(names).toContain('Доступ');
    expect(names).not.toContain('Пустая');
  });

  it('держит объединяющую возможность через подкатегории и считает охват с потомками', () => {
    const input = makeInput({
      capabilities: [capability('Платформа'), capability('Доступ', 'Платформа')],
    });

    const doc = buildDocumentation(input);
    const platform = doc.categories.find((item) => item.name === 'Платформа');

    expect(platform?.nodes).toEqual([]);
    expect(platform?.children).toEqual(['Доступ']);
    expect(platform?.coveredParts).toEqual(['src/auth.ts']);
    expect(doc.roots).toContain('Платформа');
    expect(doc.roots).not.toContain('Доступ');
  });

  it('оставляет без категории только тесты и конфиги, у которых нет сущностей', () => {
    const readme = file('f3', 'esbuild.config.mjs');
    const input = makeInput({
      documented: [...makeInput().documented, readme],
      componentByFile: new Map([
        ...makeInput().componentByFile,
        ['f3', { id: 'c3', fileIds: ['f3'], isCycle: false }],
      ]),
      fileById: new Map([...makeInput().fileById, ['f3', readme]]),
    });

    const config = buildDocumentation(input).categories.find(
      (category) => category.name === 'Конфигурация и сборка',
    );

    expect(config?.parts).toEqual(['esbuild.config.mjs']);
    expect(config?.nodes).toEqual([]);
  });

  it('берёт описание категории у Синтетика, а не выдумывает заново', () => {
    const input = makeInput({
      synthesis: [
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
      ],
    });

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
