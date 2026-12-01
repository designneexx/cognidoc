import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config';
import { conduct } from '../system/orchestration/conductor';

const mocks = vi.hoisted(() => ({
  scanBeing: vi.fn(),
  buildDependencyGraph: vi.fn(),
  computeTopology: vi.fn(),
  indexComponentsByFile: vi.fn(),
  consult: vi.fn(),
  consultOrFallback: vi.fn(),
  consultProse: vi.fn(),
  checkEvidence: vi.fn(),
  verifyOneClaim: vi.fn(),
  emitRepresentation: vi.fn(),
  writeArtifact: vi.fn(),
}));

vi.mock('../authors/architect', () => ({
  architectSketchSpec: 'sketch',
  architectFinalSpec: 'final',
}));
vi.mock('../authors/vocabulary', () => ({ vocabularySpec: 'vocabulary' }));
vi.mock('../authors/curriculum', () => ({ curriculumSpec: 'curriculum' }));
vi.mock('../authors/engineer', () => ({ engineerSpec: 'engineer', engineerMergeSpec: 'merge' }));
vi.mock('../authors/epistemologist', () => ({ epistemologistSpec: 'epistemologist' }));
vi.mock('../authors/methodologist', () => ({ methodologistSpec: 'methodologist' }));
vi.mock('../authors/resolver', () => ({ resolverSpec: 'resolver' }));
vi.mock('../authors/writer', () => ({ mainDocumentSpec: 'writer' }));
vi.mock('../authors/types', () => ({
  consult: mocks.consult,
  consultOrFallback: mocks.consultOrFallback,
  consultProse: mocks.consultProse,
}));
vi.mock('../authors/synthesist', () => ({
  synthesizeGroup: vi.fn(async () => ({ title: 'Группа' })),
}));
vi.mock('../authors/critic', () => ({
  checkEvidence: mocks.checkEvidence,
  verifyOneClaim: mocks.verifyOneClaim,
  notVerified: (claim: unknown, reason: string, checkedBy = 'machine') => ({
    claim,
    verdict: { status: 'not_verified', reason, checkedBy },
  }),
  describeOutcomes: (outcomes: unknown) => outcomes,
}));
vi.mock('../llm/provider', () => ({
  createDryProvider: vi.fn(() => ({})),
  createProvider: vi.fn(() => ({})),
}));
vi.mock('../system/being/fsScanner', () => ({ scanBeing: mocks.scanBeing }));
// Снимки — в память: иначе каждый прогон теста писал бы ./project/.cognidoc в корень репозитория.
vi.mock('../system/io/fsStorage', async () => {
  const actual =
    await vi.importActual<typeof import('../system/io/fsStorage')>('../system/io/fsStorage');
  return { ...actual, createFsStorage: () => actual.createInMemoryStorage() };
});
vi.mock('../system/being/fileStore', () => ({
  FileStore: class {
    load(node: { relPath: string }) {
      return { content: `source of ${node.relPath}`, lineCount: 1 };
    }
    chunk(loaded: { content: string }) {
      return [{ text: loaded.content, index: 0, total: 1, fromLine: 1, toLine: 1 }];
    }
    static withLineNumbers(text: string) {
      return text;
    }
  },
}));
vi.mock('../system/being/symbolIndex', () => ({
  buildSymbolIndex: vi.fn(() => ({ declarations: new Map() })),
}));
vi.mock('../system/graph/importGraph', () => ({
  buildDependencyGraph: mocks.buildDependencyGraph,
}));
vi.mock('../system/graph/topology', () => ({
  computeTopology: mocks.computeTopology,
  indexComponentsByFile: mocks.indexComponentsByFile,
}));
vi.mock('../system/graph/technical', () => ({
  splitTechnical: (items: unknown[]) => ({ functional: items, groups: [] }),
}));
vi.mock('../system/claims', () => ({
  computeClaimMetrics: () => ({ asEstablishedFact: 1 }),
  describeMetrics: () => [],
  isEstablished: (claim: { verdict?: { status: string } }) => claim.verdict?.status === 'confirmed',
}));
vi.mock('../system/emit/documentation', () => ({
  DOCUMENTATION_FILE: 'documentation.json',
  pageRoute: (path: string) => `/page/${path}`,
}));
vi.mock('../system/emit/representation', () => ({ emitRepresentation: mocks.emitRepresentation }));
vi.mock('../system/io/cache', () => ({
  Cache: class {},
  RunArtifacts: class {
    path = 'artifacts';
    write = mocks.writeArtifact;
  },
}));
vi.mock('../system/io/logger', () => ({
  configureProgress: vi.fn(),
  endPhases: vi.fn(),
  info: vi.fn(),
  itemDone: vi.fn(),
  itemFailed: vi.fn(),
  itemStarted: vi.fn(),
  phase: vi.fn(),
  setUnits: vi.fn(),
  step: vi.fn(),
  warn: vi.fn(),
}));
vi.mock('../system/orchestration/anatomy', () => ({
  runAnatomist: vi.fn(async () => ({
    accepted: 0,
    rejected: 0,
    roles: new Map(),
    described: 0,
  })),
  // Объединённая фаза 8 спрашивает материал у шага «что в файле есть»;
  // без него оркестрация не дойдёт до вызова авторов.
  discover: vi.fn((representations: Map<string, unknown>) =>
    [...representations.values()].map((representation) => ({ representation, entities: [], what: '' })),
  ),
  contextsOf: vi.fn(() => new Map()),
}));
vi.mock('../system/orchestration/roles', () => ({
  runRoleAnalyst: vi.fn(async () => ({ described: 0, tagged: 0 })),
}));
vi.mock('../system/orchestration/inquiry', () => ({ gatherMaterials: vi.fn(() => ({})) }));

const config = {
  dryRun: true,
  tokenBudget: 0,
  hardFileCharLimit: 400_000,
  maxFileChars: 24_000,
  chunkChars: 12_000,
  useCache: false,
  concurrency: 2,
  methodologistThreshold: 0,
  inquiryUsageLimit: 10,
  inquiryExcerptLines: 10,
  resolveQuestionLimit: 1,
  synthesisCharBudget: 10_000,
  synthesisTolerance: 0.1,
  verifyClaimLimit: 1,
  maxClaimsPerComponent: 1,
} as unknown as Config;

function representation(purpose: string, claims: unknown[] = [], openQuestions: string[] = []) {
  return {
    title: purpose,
    purpose,
    confidence: 0.9,
    responsibilities: [],
    claims,
    // Вопросы теперь приходят с кандидатами; фикстура передаёт их без адреса.
    openQuestions: openQuestions.map((question) => ({ question, candidates: [] })),
  };
}

describe('conduct', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.emitRepresentation.mockReturnValue({
      pages: 2,
      groups: 1,
      updated: false,
      documentPath: 'documentation.json',
      rootDir: 'representation',
    });
  });

  it('останавливается на пустом проекте, записав сведения о сканировании', async () => {
    mocks.scanBeing.mockReturnValue({ rootDir: 'project', files: [], skipped: [], tree: '' });

    await expect(conduct('project', config)).rejects.toThrow('не найдено ни одного файла');
    expect(mocks.writeArtifact).toHaveBeenCalledWith('00-being', {
      rootDir: 'project',
      files: [],
      skipped: [],
      categoryStats: {},
    });
    expect(mocks.consult).not.toHaveBeenCalled();
    expect(mocks.emitRepresentation).not.toHaveBeenCalled();
  });

  it('берёт файлы из внедрённого источника, а не с диска', async () => {
    const scan = vi.fn(async () => ({ rootDir: 'virtual', files: [], skipped: [], tree: '' }));
    const files = { scan, load: vi.fn(), chunk: vi.fn() };

    await expect(conduct('virtual', config, { files })).rejects.toThrow(
      'не найдено ни одного файла',
    );
    expect(scan).toHaveBeenCalledWith('virtual', { hardFileCharLimit: 400_000 });
    expect(mocks.scanBeing).not.toHaveBeenCalled();
  });

  it('не продолжает прогон, если инженер не разобрал ни одной компоненты', async () => {
    const file = { id: 'a', relPath: 'a.ts', ext: '.ts', isBinary: false };
    const component = { id: 'a', fileIds: ['a'], isCycle: false };
    const graph = {
      edges: [],
      dependencies: new Map(),
      dependents: new Map(),
      externals: new Map(),
      quality: new Map(),
    };
    mocks.scanBeing.mockReturnValue({ rootDir: 'project', files: [file], skipped: [], tree: '' });
    mocks.buildDependencyGraph.mockReturnValue({
      graph,
      stats: { edges: 0, filesParsed: 1, unresolvedRelative: 0 },
    });
    mocks.computeTopology.mockReturnValue({ components: [component], layers: [[component]] });
    mocks.indexComponentsByFile.mockReturnValue(new Map([['a', component]]));
    mocks.consult.mockImplementation(async (_ctx, spec) => {
      if (spec === 'sketch') return { projectName: 'Проект', hypotheses: [], unknowns: [] };
      if (spec === 'engineer') throw new Error('ошибка инженера');
      throw new Error(`Неожиданный автор: ${spec}`);
    });

    await expect(conduct('project', config)).rejects.toThrow('Ни одна компонента не разобрана');
    expect(mocks.writeArtifact).toHaveBeenCalledWith('03-representations', []);
    expect(mocks.emitRepresentation).not.toHaveBeenCalled();
  });

  it('передаёт зависимости снизу вверх и не выдаёт непроверенное за факт', async () => {
    const files = ['lib', 'main', 'broken'].map((id) => ({
      id,
      relPath: `${id}.ts`,
      ext: '.ts',
      isBinary: false,
    }));
    const components = files.map((file) => ({ id: file.id, fileIds: [file.id], isCycle: false }));
    const [lib, main, broken] = components;
    const graph = {
      edges: [{ from: 'main', to: 'lib', specifier: './lib', status: 'resolved' as const }],
      dependencies: new Map([['main', new Set(['lib'])]]),
      dependents: new Map([['lib', new Set(['main'])]]),
      externals: new Map(),
      quality: new Map([
        ['lib', { fidelity: 'high' as const, extractedCount: 0 }],
        ['main', { fidelity: 'high' as const, extractedCount: 1 }],
        ['broken', { fidelity: 'high' as const, extractedCount: 0 }],
      ]),
    };
    mocks.scanBeing.mockReturnValue({ rootDir: 'project', files, skipped: [], tree: '' });
    mocks.buildDependencyGraph.mockReturnValue({
      graph,
      stats: { edges: 1, filesParsed: 3, unresolvedRelative: 0 },
    });
    mocks.computeTopology.mockReturnValue({ components, layers: [[lib], [main, broken]] });
    mocks.indexComponentsByFile.mockReturnValue(new Map(components.map((item) => [item.id, item])));

    const good = { statement: 'good', confidence: 0.9, evidence: [] };
    const bad = { statement: 'bad', confidence: 0.8, evidence: [] };
    const skipped = { statement: 'skipped', confidence: 0.5, evidence: [] };
    mocks.consult.mockImplementation(async (_ctx, spec, input) => {
      if (spec === 'sketch') return { projectName: 'Проект', hypotheses: [], unknowns: [] };
      if (spec === 'engineer') {
        if (input.relPaths[0] === 'broken.ts') throw new Error('ошибка инженера');
        if (input.relPaths[0] === 'lib.ts') return representation('Библиотека');
        return representation('Вход', [good, bad, skipped], ['Первый вопрос', 'Второй вопрос']);
      }
      if (spec === 'classifier')
        return { groups: [{ name: 'Код', componentIds: ['lib', 'main'] }] };
      if (spec === 'final') {
        return {
          projectName: 'Проект',
          purpose: 'Назначение',
          confirmed: [],
          refuted: [],
          unknowns: [],
          claims: [],
        };
      }
      if (spec === 'curriculum') return { sections: [], entryPoint: 'main.ts' };
      throw new Error(`Неожиданный автор: ${spec}`);
    });
    mocks.consultOrFallback.mockImplementation(async (_ctx, spec) => {
      if (spec === 'resolver') {
        return {
          answers: [
            {
              question: 'Первый вопрос',
              answered: true,
              answer: 'Ответ',
              scope: 'project',
              evidence: [],
            },
          ],
        };
      }
      if (spec === 'epistemologist') return { verdicts: [] };
      if (spec === 'vocabulary')
        return {
          confirmed: [],
          capabilities: [{ name: 'Код', rationale: 'общая работа', aliases: [] }],
          dropped: [],
        };
      throw new Error(`Неожиданный автор: ${spec}`);
    });
    mocks.checkEvidence.mockImplementation((claim) =>
      claim.statement === 'bad' || claim.statement === 'Ответ'
        ? { ok: false, status: 'invalid', reason: 'нет ссылки на код' }
        : { ok: true },
    );
    mocks.verifyOneClaim.mockImplementation(async (_ctx, claim) => ({
      claim,
      verdict: { status: 'confirmed', reason: 'подтверждено', checkedBy: 'critic' },
    }));
    mocks.consultProse.mockResolvedValue('Главный документ');

    const result = await conduct('project', config);

    const engineerCalls = mocks.consult.mock.calls.filter((call) => call[1] === 'engineer');
    const mainInput = engineerCalls.find((call) => call[2].relPaths[0] === 'main.ts')?.[2];
    expect(mainInput.dependencies).toEqual([{ relPath: 'lib.ts', purpose: 'Библиотека' }]);
    expect(mocks.verifyOneClaim).toHaveBeenCalledTimes(1);
    expect(mocks.verifyOneClaim.mock.calls[0]?.[1]).toBe(good);
    expect(result.view.claims).toEqual([good]);
    expect(result.documentPath).toBe('documentation.json');
    expect(result.representationDir).toBe('representation');
    expect(result.artifactsPath).toBe('artifacts');
    expect(result.usage.totalTokens).toBe(0);

    const emitted = mocks.emitRepresentation.mock.calls[0]?.[1];
    const mainRepresentation = emitted.representations.get('main');
    expect(emitted.representations.has('broken')).toBe(false);
    expect(mainRepresentation.openQuestions).toEqual([]);
    expect(mainRepresentation.resolved).toHaveLength(2);
    expect(mainRepresentation.resolved[0]).toMatchObject({ answered: false, evidence: [] });
    expect(mainRepresentation.resolved[1]).toMatchObject({
      question: 'Второй вопрос',
      answered: false,
    });
    expect(mainRepresentation.claims[1].verdict).toMatchObject({ status: 'invalid' });
    expect(mainRepresentation.claims[2].verdict).toMatchObject({ status: 'not_verified' });
    expect(mocks.consultProse.mock.calls[0]?.[2].verifiedClaims).toEqual([good]);
  });
});
