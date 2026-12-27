import { resolve } from 'node:path';
import type { PublishedDocumentation } from '@cognidoc/contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createRagOutputSink, syncPreparedDocumentation } from '../core-ports/output';
import type { DocIndex } from '../index-store';

const write = vi.hoisted(() => vi.fn(async () => ({ location: 'artifact' })));
const reuse = vi.hoisted(() => vi.fn(async () => ({ location: 'artifact', updated: false })));
vi.mock('@cognidoc/core', () => ({
  createFsOutputSink: () => ({ writeDocumentation: write, reuseDocumentation: reuse }),
}));
beforeEach(() => {
  vi.clearAllMocks();
});
function document(
  complete: boolean,
  mode = 'full',
  sourceFingerprint = 'code',
): PublishedDocumentation {
  return {
    projectName: 'fixture',
    pages: 0,
    groups: 0,
    content: JSON.stringify({
      project: 'fixture',
      pages: {},
      generatedAt: '2026-01-01',
      generation: {
        mode,
        complete,
        dryRun: false,
        sourceFingerprint,
        configFingerprint: 'config',
        rulesVersion: 'v1',
      },
    }),
  };
}

function graph(
  mode: 'fast' | 'full',
  overrides: Record<string, unknown> = {},
  rootDir: string | null = resolve('.'),
) {
  const doc = JSON.parse(document(true, mode).content);
  if (rootDir) doc.rootDir = rootDir;
  doc.generation = {
    ...doc.generation,
    nodeGraph: true,
    customProvider: true,
    providerFingerprint: 'local-v1',
    ...overrides,
  };
  doc.nodeGraph = {
    version: 1,
    nodes: [],
    explicit: [],
    hypotheses: [],
    documentation: doc.generation.structuralOnly ? [] : [{ id: 'n1' }],
  };
  return JSON.stringify(doc);
}

describe('сверка уже записанного артефакта', () => {
  it('после сбоя повторяет публикацию тех же байтов без записи на диск', async () => {
    const content = graph('fast', { structuralOnly: true }) + '\n';
    const progress = vi.fn();
    const sync = vi.fn().mockRejectedValueOnce(new Error('временно недоступно'));
    const index = { prepare: vi.fn(), sync, documentation: vi.fn() } as unknown as DocIndex;
    const output = createRagOutputSink('.', index);
    await output.reuseDocumentation!(content, progress);
    expect(progress).toHaveBeenLastCalledWith(expect.objectContaining({ stage: 'failed' }));
    progress.mockClear();
    await expect(output.reuseDocumentation!(content, progress)).resolves.toEqual({
      location: 'artifact',
      updated: false,
    });
    expect(write).not.toHaveBeenCalled();
    expect(reuse).toHaveBeenCalledWith(content, progress);
    expect(sync).toHaveBeenCalledTimes(2);
    expect(sync).toHaveBeenLastCalledWith(
      expect.objectContaining({ documentation: content, generatedAt: '2026-01-01', progress }),
    );
    expect(progress).not.toHaveBeenCalledWith(expect.objectContaining({ stage: 'failed' }));
  });

  it('прерывает публикацию при ошибке подтверждения на диске', async () => {
    const index = { prepare: vi.fn(), sync: vi.fn() } as unknown as DocIndex;
    reuse.mockRejectedValueOnce(new Error('файл заменён'));
    await expect(
      createRagOutputSink('.', index).reuseDocumentation!(graph('full')),
    ).rejects.toThrow('файл заменён');
    expect(index.prepare).not.toHaveBeenCalled();
    expect(index.sync).not.toHaveBeenCalled();
  });

  it('сохраняет строгую проверку и пробрасывает сбой индекса при повторе', async () => {
    const sync = vi.fn().mockRejectedValue(new Error('сбой базы'));
    const index = { prepare: vi.fn(), sync } as unknown as DocIndex;
    const output = createRagOutputSink('.', index, { strict: true });
    for (const content of [
      graph('fast', { structuralOnly: true }),
      graph('full', { complete: false }),
      graph('full', { dryRun: true }),
    ]) {
      await expect(output.reuseDocumentation!(content)).rejects.toThrow('не полностью');
    }
    expect(sync).not.toHaveBeenCalled();
    await expect(output.reuseDocumentation!(graph('full'))).rejects.toThrow('сбой базы');
    expect(sync).toHaveBeenCalledOnce();
  });

  it.each(['full', 'fast'] as const)(
    'сохраняет подробный %s при повторе структурного fast',
    async (mode) => {
      const content = JSON.stringify({ ...JSON.parse(graph(mode)), generatedAt: '2025-12-31' });
      const sync = vi.fn();
      const index = { documentation: async () => ({ content }), sync } as unknown as DocIndex;
      const incoming = graph('fast', { structuralOnly: true });
      await syncPreparedDocumentation(index, incoming, '.');
      expect(sync).toHaveBeenCalledWith(
        expect.objectContaining({ documentation: content, generatedAt: '2025-12-31' }),
      );
      await syncPreparedDocumentation(index, incoming, '.', { force: true });
      expect(sync).toHaveBeenLastCalledWith(
        expect.objectContaining({ documentation: incoming, force: true }),
      );
    },
  );

  it('не подставляет неподтверждённый снимок, другой корень, входы или провайдера', async () => {
    const incoming = graph('fast', { structuralOnly: true });
    for (const content of [
      graph('full', { providerFingerprint: 'local-v2' }),
      graph('full', { providerFingerprint: undefined }),
      graph('full', { configFingerprint: 'new' }),
      graph('full', { sourceFingerprint: 'other' }),
      graph('full', { rulesVersion: 'v2' }),
      graph('full', { complete: false }),
      graph('full', { dryRun: true }),
      graph('full', {}, null),
      graph('fast', {}, resolve('other')),
    ]) {
      const sync = vi.fn();
      const index = { documentation: async () => ({ content }), sync } as unknown as DocIndex;
      await syncPreparedDocumentation(index, incoming, '.');
      expect(sync).toHaveBeenCalledWith(expect.objectContaining({ documentation: incoming }));
    }
  });
});

describe('strict on-demand publication', () => {
  it('оставляет файл при ошибке CLI и передаёт незавершённую публикацию в журнал', async () => {
    const progress = vi.fn();
    const sync = vi.fn().mockRejectedValue(new Error('проект занят'));
    const index = { prepare: vi.fn(), sync } as unknown as DocIndex;
    const doc = document(true);
    await expect(
      createRagOutputSink('.', index).writeDocumentation(doc, progress),
    ).resolves.toEqual({ location: 'artifact' });
    expect(write).toHaveBeenCalledWith(doc, progress);
    expect(sync).toHaveBeenCalledWith(expect.objectContaining({ progress }));
    expect(progress).toHaveBeenLastCalledWith(expect.objectContaining({ stage: 'failed' }));
  });

  it('keeps partial results on disk without replacing the active generation', async () => {
    const sync = vi.fn();
    const index = { prepare: vi.fn(), sync } as unknown as DocIndex;
    await expect(
      createRagOutputSink('.', index, { strict: true }).writeDocumentation(document(false)),
    ).rejects.toThrow('не полностью');
    expect(write).toHaveBeenCalledOnce();
    expect(sync).not.toHaveBeenCalled();
  });
  it('propagates a publication failure so the question can retry the artifact', async () => {
    const index = {
      prepare: vi.fn(),
      sync: vi.fn().mockRejectedValue(new Error('database down')),
    } as unknown as DocIndex;
    await expect(
      createRagOutputSink('.', index, { strict: true }).writeDocumentation(document(true)),
    ).rejects.toThrow('database down');
    expect(write).toHaveBeenCalledOnce();
  });

  it('does not replace ready full data with a fast run of the same sources', async () => {
    const full = document(true).content;
    const sync = vi.fn();
    const index = {
      documentation: vi.fn().mockResolvedValue({ content: full }),
      sync,
    } as unknown as DocIndex;
    const fast = document(true, 'fast').content;
    await syncPreparedDocumentation(index, fast, '.');
    expect(sync).toHaveBeenCalledWith(expect.objectContaining({ documentation: full }));

    const changed = document(true, 'fast', 'changed').content;
    await syncPreparedDocumentation(index, changed, '.');
    expect(sync).toHaveBeenLastCalledWith(expect.objectContaining({ documentation: changed }));
  });

  it('не заменяет активную документацию пробным графом даже при принудительной индексации', async () => {
    const doc = JSON.parse(document(true).content);
    Object.assign(doc.generation, { nodeGraph: true, dryRun: true });
    const sync = vi.fn();
    const index = { sync } as unknown as DocIndex;
    await expect(
      syncPreparedDocumentation(index, JSON.stringify(doc), '.', { force: true }),
    ).resolves.toBeNull();
    expect(sync).not.toHaveBeenCalled();
  });

  it('не сообщает об актуальности базы, если пробный граф не публиковался', async () => {
    const input = document(true);
    const doc = JSON.parse(input.content);
    Object.assign(doc.generation, { nodeGraph: true, dryRun: true });
    const index = { prepare: vi.fn(), sync: vi.fn() } as unknown as DocIndex;
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      await createRagOutputSink('.', index).writeDocumentation({
        ...input,
        content: JSON.stringify(doc),
      });
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining('индексация пропущена'));
      expect(stderr).not.toHaveBeenCalledWith(expect.stringContaining('база уже актуальна'));
    } finally {
      stderr.mockRestore();
    }
  });

  it('не подменяет поколение другого режима даже при совпадении всех остальных метаданных', async () => {
    const mark = (content: string) => {
      const doc = JSON.parse(content);
      doc.generation.nodeGraph = true;
      return JSON.stringify(doc);
    };
    const full = document(true).content;
    const fast = document(true, 'fast').content;
    const sync = vi.fn();
    const documentation = vi
      .fn()
      .mockResolvedValueOnce({ content: full })
      .mockResolvedValueOnce({ content: mark(full) });
    const index = { documentation, sync } as unknown as DocIndex;
    await syncPreparedDocumentation(index, mark(fast), '.');
    expect(sync).toHaveBeenLastCalledWith(
      expect.objectContaining({ documentation: mark(fast), nodeGraph: true }),
    );
    await syncPreparedDocumentation(index, fast, '.');
    expect(sync).toHaveBeenLastCalledWith(expect.objectContaining({ documentation: fast }));
  });
});
