import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthorRole } from '../config';
import type { Provider } from '../llm/provider';
import { stubFromShape } from '../system/io/json';
import {
  configureProgress,
  endPhases,
  itemDone,
  phase,
  setUnits,
  withProgressScope,
} from '../system/io/logger';
import { analyseSelectedFiles } from '../system/orchestration/selected';
import { makeProject } from './fixture';

const output = vi.hoisted(() => ({ lines: [] as string[] }));
vi.mock('winston', async (importOriginal) => {
  const actual = await importOriginal<{ default: typeof import('winston') }>();
  return {
    default: {
      ...actual.default,
      createLogger: () => ({
        info: (message: string) => output.lines.push(message),
        warn: (message: string) => output.lines.push(message),
        debug: (message: string) => output.lines.push(message),
      }),
    },
  };
});
beforeEach(() => {
  output.lines.length = 0;
  configureProgress([]);
});
const cleanup: Array<() => void> = [];
afterEach(() => cleanup.splice(0).forEach((clean) => clean()));

describe('progress scopes', () => {
  it('omits an unknown overall percentage instead of producing NaN', async () => {
    await withProgressScope(async () => {
      itemDone('without a project run', 1);
      setUnits(2);
      itemDone('second item', 1);
    });
    expect(output.lines[0]).toContain('[1]');
    expect(output.lines.join('\n')).not.toMatch(/NaN|Infinity|% всего/);
  });

  it('preserves monotonic weighted full-run progress and resets a new run completely', () => {
    configureProgress([1, 3]);
    phase(0, 'first', 2);
    itemDone('a', 1);
    itemDone('b', 1);
    phase(1, 'second', 2);
    itemDone('c', 1);
    itemDone('d', 1);
    const percentages = output.lines.flatMap((line) => {
      const match = /(\d+)% всего/.exec(line);
      return match ? [Number(match[1])] : [];
    });
    expect(percentages).toEqual([0, 13, 25, 25, 63, 99]);
    output.lines.length = 0;
    configureProgress([1]);
    phase(0, 'new run', 2);
    itemDone('fresh', 1);
    expect(output.lines).toHaveLength(2);
    expect(output.lines[0]).toContain('0% всего');
    expect(output.lines[1]).toContain('[1/2 · 50% фаза · 50% всего]');
    endPhases();
  });

  it('isolates interleaved runs and restores the surrounding full-run counters', async () => {
    configureProgress([1]);
    phase(0, 'full', 3);
    itemDone('full first', 1);
    let resume!: () => void;
    const waiting = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const first = withProgressScope(async () => {
      phase(0, 'selected A', 2);
      itemDone('A first', 1);
      await waiting;
      itemDone('A second', 1);
    });
    await withProgressScope(async () => {
      phase(0, 'selected B', 3);
      itemDone('B first', 1);
      resume();
    });
    await first;
    itemDone('full second', 1);
    expect(output.lines.find((line) => line.includes('A first'))).toContain('[1/2 · 50% фаза]');
    expect(output.lines.find((line) => line.includes('B first'))).toContain('[1/3 · 33% фаза]');
    expect(output.lines.find((line) => line.includes('A second'))).toContain('[2/2 · 100% фаза]');
    expect(output.lines.find((line) => line.includes('full second'))).toContain(
      '[2/3 · 67% фаза · 67% всего]',
    );
  });

  it('starts each selected file and author phase with fresh counters after critic checks', async () => {
    const fixture = makeProject({
      'entry.ts': 'export const entry = 1;\nexport const other = 2;',
    });
    cleanup.push(fixture.cleanup);
    const provider: Provider = {
      async complete(request) {
        let value = stubFromShape(request.shape, request.role);
        if (request.role === AuthorRole.Engineer)
          value = {
            title: 'Entry',
            purpose: 'Exports values',
            responsibilities: [],
            entities: ['entry'],
            confidence: 1,
            openQuestions: [{ question: 'Who imports entry?', candidates: [] }],
            claims: [1, 2].map((line) => ({
              statement: `Exports value ${line}`,
              confidence: 1,
              evidence: [{ relPath: 'entry.ts', fromLine: line, toLine: line }],
            })),
          };
        if (request.role === AuthorRole.AnatomyRoles) value = {};
        return { text: JSON.stringify(value), model: 'test', finishReason: 'stop' };
      },
    };
    for (let run = 0; run < 2; run++) {
      output.lines.length = 0;
      await analyseSelectedFiles({ rootDir: fixture.rootDir, paths: ['entry.ts'], provider });
      const lines = output.lines.join('\n');
      expect(lines).not.toMatch(/NaN|Infinity|% всего/);
      const completed = output.lines.filter((line) => line.includes('✓'));
      // Engineer, resolver and anatomist each account for one file in their own phase.
      expect(completed.slice(0, 3).every((line) => line.includes('[1/1 · 100% фаза]'))).toBe(true);
      expect(completed[3]).toContain('[1/2 · 50% фаза]');
      expect(completed[4]).toContain('[2/2 · 100% фаза]');
    }
  });
});
