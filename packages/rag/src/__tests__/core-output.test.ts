import type { PublishedDocumentation } from '@cognidoc/contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createRagOutputSink, syncPreparedDocumentation } from '../core-ports/output';
import type { DocIndex } from '../index-store';

const write = vi.hoisted(() => vi.fn(async () => ({ location: 'artifact' })));
vi.mock('@cognidoc/core', () => ({ createFsOutputSink: () => ({ writeDocumentation: write }) }));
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
describe('strict on-demand publication', () => {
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
});
