import { estimateCodeLines } from '@cognidoc/contracts';
import { describe, expect, it, vi } from 'vitest';
import type { ChatEvent } from '../chat/events';
import { readNamedSources, readNames, namedIn, nameOfCandidate } from '../chat/stages/read';
import { createState, materialPages, takePage } from '../chat/state';
import type { CorpusSource } from '../corpus/load';
import type { CorpusPage } from '../corpus/types';

/**
 * Добор исходника проверяется на файле с вызовом до объявления: именно там
 * видно, что участок начинается с тела `run`, а не с `this.run();`.
 */

function page(path: string): CorpusPage {
  return {
    path,
    title: path,
    summary: `назначение ${path}`,
    text: `описание ${path}`,
    brief: '',
    nodes: [],
    capabilities: [],
    kind: 'page',
  };
}

function corpus(files: Record<string, string>, pages: CorpusPage[]): CorpusSource {
  const lines = (path: string): string[] => (files[path] ?? '').split('\n');

  return {
    pages,
    lines,
    slice: (path, from, to) =>
      lines(path)
        .slice(from - 1, to)
        .join('\n'),
  };
}

const BENCH = [
  'export class Bench {',
  '  async start() {',
  '    this.run();',
  '  }',
  '  run() {',
  '    const task = new Task();',
  '    task.run();',
  '  }',
  '}',
].join('\n');

const TASK = ['export class Task {', '  run() {', '    this.fn();', '  }', '}'].join('\n');

const PRIVATE = [
  'export class Task {',
  '  async run() {',
  '    return this.#processRunResult();',
  '  }',
  '  #processRunResult() {',
  '    return 42;',
  '  }',
  '}',
].join('\n');

function state() {
  return createState({
    question: 'Восстанови цепочку вызовов Bench.run() и Task.run()',
    ask: 'Bench.run Task.run',
    normalised: false,
    maxSectionPages: 3,
  });
}

describe('чтение исходника по именам', () => {
  it('передаёт размер полного файла при чтении фрагмента и пропускает его без оригинала', () => {
    const events: ChatEvent[] = [];
    const full = 'const before = 1;\n' + BENCH + '\nconst after = 2;';
    const raw = vi.fn(() => full);
    readNamedSources({
      question: 'Bench.run() и Task.run()',
      source: corpus({ 'src/bench.ts': full, 'src/task.ts': TASK }, [
        {
          ...page('src/bench.ts'),
          get raw() {
            return raw();
          },
        },
        page('src/task.ts'),
      ]),
      state: state(),
      emit: (event) => events.push(event),
    });
    const readings = events.filter((event) => event.type === 'reading');
    expect(readings.map((e) => e.source.codeLines)).toEqual([
      estimateCodeLines(full, 'src/bench.ts'),
      undefined,
    ]);
    expect(raw).toHaveBeenCalledOnce();
  });

  it('читает тела Bench.run и Task.run из файлов', () => {
    const events: ChatEvent[] = [];
    const current = state();
    const added = readNamedSources({
      question: 'Восстанови цепочку вызовов Bench.run() и Task.run()',
      source: corpus({ 'src/bench.ts': BENCH, 'src/task.ts': TASK }, [
        page('src/bench.ts'),
        page('src/task.ts'),
      ]),
      state: current,
      emit: (event) => events.push(event),
    });

    const bench = materialPages(current).find((item) => item.path === 'src/bench.ts');
    const task = materialPages(current).find((item) => item.path === 'src/task.ts');

    expect(added).toEqual(['src/bench.ts', 'src/task.ts']);
    expect(bench?.raw).toContain('run() {');
    expect(bench?.raw).toContain('task.run()');
    expect(bench?.raw).not.toContain('export class Bench');
    expect(task?.raw).toContain('this.fn()');
    expect(events.some((event) => event.type === 'reading' && event.source.state === 'ok')).toBe(
      true,
    );
  });

  it('не трогает страницу, которая уже в материале', () => {
    const current = state();
    const existing = page('src/bench.ts');
    takePage(current, existing, 1);

    readNamedSources({
      question: 'что делает Bench.run',
      source: corpus({ 'src/bench.ts': BENCH }, [existing]),
      state: current,
      emit: () => undefined,
    });

    expect(current.candidates.get('src/bench.ts')?.page).toBe(existing);
  });

  it('без имён в вопросе ничего не добавляет', () => {
    const current = state();
    const added = readNamedSources({
      question: 'как устроен запуск задач',
      source: corpus({ 'src/bench.ts': BENCH }, [page('src/bench.ts')]),
      state: current,
      emit: () => undefined,
    });

    expect(added).toEqual([]);
    expect(materialPages(current)).toEqual([]);
  });

  it('читает по имени из проверки достаточности и помечает участок фрагментом', () => {
    const current = state();
    const added = readNames({
      names: [{ owner: 'Task', name: 'run' }],
      source: corpus({ 'src/task.ts': TASK }, [page('src/task.ts')]),
      state: current,
      emit: () => undefined,
      origin: 'по нехватке материала',
    });

    const task = materialPages(current).find((item) => item.path === 'src/task.ts');

    expect(added).toEqual(['src/task.ts']);
    expect(task?.rawMode).toBe('fragment');
    expect(current.pinned.has('src/task.ts')).toBe(true);
  });

  it('разбирает кандидата вида Класс.метод и отвергает одиночное имя', () => {
    expect(nameOfCandidate('Bench.run')).toEqual({ owner: 'Bench', name: 'run' });
    expect(nameOfCandidate('run')).toBeUndefined();
    expect(nameOfCandidate('src/bench.ts')).toBeUndefined();
  });

  it('разбирает приватный метод с решёткой в имени', () => {
    expect(namedIn('Восстанови `Task.#processRunResult()`')).toEqual([
      { owner: 'Task', name: '#processRunResult' },
    ]);
    expect(namedIn('где вызывается Task.#processRunResult(')).toEqual([
      { owner: 'Task', name: '#processRunResult' },
    ]);
  });

  it('читает тело приватного метода, названного в вопросе', () => {
    const current = state();

    readNamedSources({
      question: 'Восстанови `Task.#processRunResult()`',
      source: corpus({ 'src/task.ts': PRIVATE }, [page('src/task.ts')]),
      state: current,
      emit: () => undefined,
    });

    const task = materialPages(current).find((item) => item.path === 'src/task.ts');

    expect(task?.raw).toContain('#processRunResult() {');
    expect(task?.raw).toContain('return 42;');
  });
});
