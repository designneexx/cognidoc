import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import {
  createMemoryResearchStore,
  createResearchStore,
  type ResearchRun,
  type FileResearchEntry,
} from '../index-store/research-store';

const run = (state: ResearchRun['state'] = 'completed'): ResearchRun => ({
  id: 'run',
  token: 'secret',
  question: 'How?',
  state,
  answer: 'Sources',
  trace: [{ type: 'research', paths: ['src/a.ts'], fingerprints: { 'src/a.ts': 'hash' } }],
  createdAt: '2026-01-01',
  updatedAt: '2026-01-01',
});

describe('сохранённые исследования', () => {
  it('хранит документы файлов независимо от отменённых запусков', async () => {
    const store = createMemoryResearchStore();
    const entry: FileResearchEntry = {
      key: {
        path: 'src/a.ts',
        fileFingerprint: 'file',
        configFingerprint: 'config',
        contextFingerprint: 'context',
      },
      documentation: { page: { relPath: 'src/a.ts' } },
      dependencies: { 'src/b.ts': 'dep' },
      rulesVersion: 'v1',
    };
    await store.putFile(entry);
    await store.saveRun(run('cancelled'));
    expect(await store.getFile('src/a.ts')).toEqual(entry);
    expect(await store.findApproved('How?')).toEqual([]);
  });

  it('принимает оценку только завершённого ответа с верным токеном и не теряет её при позднем save', async () => {
    const store = createMemoryResearchStore();
    await store.saveRun(run('running'));
    expect(await store.rateRun('run', 'secret', 'good')).toBe(false);
    await store.saveRun(run());
    expect(await store.rateRun('run', 'wrong', 'good')).toBe(false);
    expect(await store.rateRun('run', 'secret', 'good')).toBe(true);
    await store.saveRun(run());
    expect(await store.findApproved('How?')).toEqual([{ ...run(), rating: 'good' }]);
    expect(await store.rateRun('run', 'secret', 'bad')).toBe(true);
    expect(await store.findApproved('How?')).toEqual([]);
  });

  it('SQL изолирует данные по проекту и оценивает только завершённые запуски', async () => {
    const query = vi.fn(async () => ({ rows: [], rowCount: 1 }));
    const store = createResearchStore({ query } as unknown as pg.Pool, 'project');
    await store.rateRun('run', 'secret', 'good');
    expect(query).toHaveBeenCalledWith(expect.stringContaining("state = 'completed'"), [
      'project',
      'run',
      'secret',
      'good',
    ]);
    await store.getFile('src/a.ts');
    expect(query).toHaveBeenLastCalledWith(expect.stringContaining('project_id = $1'), [
      'project',
      'src/a.ts',
    ]);
  });
});
