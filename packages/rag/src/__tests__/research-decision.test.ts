import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { createResearchControl } from '../chat/control';
import { loadRagConfig } from '../config';
import type { CompleteParams, Llm } from '../llm';
import type { ResearchFile } from '../research/cache';
import { decide } from '../research/decision';
import { renderResearchContext, renderSourceExcerpt } from '../research/excerpts';
import type { Exploration } from '../research/types';

function file(path: string, text: string): ResearchFile {
  return {
    path,
    text,
    fingerprint: `fingerprint-${path}`,
    level: 'source',
    reused: false,
    dependencies: {},
    page: { relPath: path, purpose: 'Прочитанный исходник', nodes: [] },
  };
}

function stateOf(files: ResearchFile[] = []): Exploration {
  return {
    files: new Map(files.map((item) => [item.path, item])),
    known: new Set(files.map((item) => item.path)),
    directories: new Map(),
    edges: [],
    errors: [],
    rounds: 2,
    calls: 0,
    chars: 0,
    analysisEvidence: new Map(),
    attempts: new Set(),
    queries: new Set(),
    findings: [],
    excerpts: new Map(),
    enough: false,
    discoveries: [],
    newFiles: files.length,
  };
}

describe('контекст следующего шага исследования', () => {
  it('сохраняет выбор каталога CLI после добавления двадцати файлов из журнала исследования', () => {
    const path = 'packages/cli/src/cli.ts';
    const cli = file(
      path,
      readFileSync(new URL('../../../cli/src/cli.ts', import.meta.url), 'utf8'),
    );
    cli.level = 'analysis';
    cli.page.purpose = 'Общие сведения о командах. '.repeat(200);
    cli.page.nodes = [
      ...Array.from({ length: 30 }, (_, index) => ({
        name: `helper${index}`,
        kind: 'function',
        description: 'Вспомогательная функция. '.repeat(50),
        relPath: path,
        fromLine: index + 1,
        toLine: index + 1,
      })),
      {
        name: 'generateArgs',
        kind: 'function',
        description: 'Выбирает каталог другого проекта: --dir, позиционный путь, projectDir, cwd.',
        relPath: path,
        fromLine: 91,
        toLine: 125,
      },
    ];
    const others = Array.from({ length: 20 }, (_, index) =>
      file(`context-${index}.ts`, '// дополнительный контекст\n'.repeat(150)),
    );
    const context = renderResearchContext(
      stateOf([cli, ...others]),
      [],
      [],
      'Как выбрать каталог другого проекта через --dir?',
      155_000,
    );
    expect(context).toContain('generateArgs');
    expect(context).toContain(
      'const resolvedDir = options.dir || targetDir || settings.projectDir',
    );
    expect(context).not.toContain('analyse помогает');
    expect(context.length).toBeLessThanOrEqual(155_000);
  });

  it('при тесном окне показывает подходящие строки из хвоста и честные пропуски', () => {
    const lines = Array.from({ length: 400 }, (_, index) => `// строка ${index + 1}`);
    lines[350] = 'const resolvedDir = options.dir || settings.projectDir;';
    const excerpt = renderSourceExcerpt(lines.join('\n'), 600, 'resolvedDir projectDir');
    expect(excerpt).toContain('351: const resolvedDir');
    expect(excerpt).toContain('недостающие строки запроси через inspect');
    expect(excerpt).toContain('…');
    expect(excerpt.length).toBeLessThanOrEqual(600);
  });

  it('приоритетно сохраняет inspect, findings и фактический контекст готового анализа', () => {
    const analysed = file('cli.ts', '// исходник\n'.repeat(1000));
    analysed.level = 'analysis';
    analysed.dependencies = { 'schema.ts': 'actual-hash-123456789' };
    const state = stateOf([
      analysed,
      ...Array.from({ length: 20 }, (_, index) => file(`${index}.ts`, '// контекст\n'.repeat(300))),
    ]);
    state.analysisEvidence.set('cli.ts', { 'load.ts': 'previous-hash-123456' });
    state.findings.push({ text: 'CLI поддерживает другой каталог.', sources: ['cli.ts'] });
    state.queries.add('каталог проекта');
    state.edges.push({ from: 'cli.ts', to: 'load.ts', reason: 'загрузка конфигурации' });
    state.excerpts.set('cli.ts:300:302', {
      path: 'cli.ts',
      fromLine: 300,
      toLine: 302,
      text: 'TAIL_EVIDENCE\nreturn targetDir;\n}',
    });
    const context = renderResearchContext(state, [], [], 'Как выбрать проект?', 12_000);
    expect(context).toContain('300: TAIL_EVIDENCE');
    expect(context).toContain('CLI поддерживает другой каталог.');
    expect(context).toContain('Контекст cli.ts: schema.ts#actual-hash-');
    expect(context).toContain('cli.ts уже учитывал load.ts#previous-has');
    expect(context).toContain('УЖЕ ВЫПОЛНЕННЫЕ ПОИСКИ');
    expect(context).toContain('cli.ts → load.ts: загрузка конфигурации');
    expect(context.length).toBeLessThanOrEqual(12_000);
  });

  it('сохраняет последний раскрытый каталог при большом дереве вместо обрезанного JSON', () => {
    const state = stateOf();
    state.directories.set(
      '.',
      Array.from({ length: 500 }, (_, index) => `old-${index}/`),
    );
    state.directories.set('packages/cli/src', ['packages/cli/src/cli.ts']);
    const context = renderResearchContext(state, [], [], 'CLI', 4_000);
    expect(context).toContain('Каталог packages/cli/src:');
    expect(context).toContain('packages/cli/src/cli.ts');
    expect(context).toContain('это не полный перечень');
  });

  it('передаёт модели новый контракт inspect и ограниченный контекст без повторного analyse', async () => {
    const complete = vi
      .fn<(params: CompleteParams) => Promise<string>>()
      .mockResolvedValue(JSON.stringify({ enough: true }));
    const llm: Llm = { complete, completeFull: vi.fn(), stream: vi.fn() };
    const state = stateOf([file('cli.ts', 'const value = 3;')]);
    await decide(
      state,
      [],
      {
        question: 'Проверь value',
        llm,
        config: loadRagConfig({ contextCharBudget: 8_000 }),
        control: createResearchControl(),
        emit: () => {},
      },
      [],
    );
    const messages = complete.mock.calls[0]![0].messages;
    expect(messages[0]?.content).toContain('до 200 строк');
    expect(messages[0]?.content).toContain('Один файл анализируй один раз');
    expect(messages[0]?.content).toContain('reanalyse');
    expect(
      messages.reduce((length, message) => length + message.content.length, 0),
    ).toBeLessThanOrEqual(8_000);
  });
});
