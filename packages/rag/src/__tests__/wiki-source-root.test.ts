import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { workspaceRootId } from '@cognidoc/apply';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createResearchControl } from '../chat/control';
import type { RawDocumentation } from '../corpus/types';
import type { DocIndex, StoredDocumentation } from '../index-store';
import { createMemoryResearchStore } from '../index-store/research-store';
import type { Llm } from '../llm';
import type { ExploreOptions } from '../research/types';
import { createWiki } from '../wiki';

const mocks = vi.hoisted(() => ({
  config: vi.fn(),
  explorer: vi.fn(),
  explore: vi.fn(),
  plan: vi.fn(),
}));
vi.mock('@cognidoc/config', () => ({ loadProjectConfig: mocks.config }));
vi.mock('../research/explore', () => ({ createExplorer: mocks.explorer }));
vi.mock('../planner/plan', () => ({ buildPlan: mocks.plan }));
vi.mock('../chat/session', () => ({ runChat: vi.fn() }));
const roots: string[] = [];
beforeEach(() => {
  vi.clearAllMocks();
  mocks.explorer.mockReturnValue(mocks.explore);
  mocks.explore.mockResolvedValue({
    source: { pages: [], lines: () => [], slice: () => '' },
    paths: [],
    calls: 0,
    chars: 0,
    rounds: 0,
  });
  mocks.config.mockImplementation(async ({ start }) => ({
    settings: { core: { baseURL: start } },
  }));
});
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function root(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'wiki-roots-'));
  roots.push(dir);
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), content);
  }
  return dir;
}
function documentation(rootDir: string, generation = 'old'): StoredDocumentation {
  const doc: RawDocumentation = {
    rootDir,
    project: 'Old published project',
    pages: { 'src/index.ts': { relPath: 'src/index.ts', nodes: [] } },
  };
  return { generation, content: JSON.stringify(doc) };
}
async function fixture(dir: string, initial?: StoredDocumentation, explicit = false) {
  let stored = initial;
  const index = {
    config: { projectId: 'main' },
    documentation: vi.fn(async () => stored),
    generation: vi.fn(async () => stored?.generation),
    searcher: { search: vi.fn(), invalidate: vi.fn() },
  } as unknown as DocIndex;
  const llm = {
    complete: vi.fn(() => {
      throw new Error('Unexpected real model stage');
    }),
    completeFull: vi.fn(() => {
      throw new Error('Unexpected real model stage');
    }),
    stream: vi.fn(() => {
      throw new Error('Unexpected real model stage');
    }),
  } as unknown as Llm;
  const wiki = await createWiki(dir, {
    index,
    research: createMemoryResearchStore(),
    llm,
    ...(explicit ? { coreSettings: { baseURL: 'explicit-provider' } } : {}),
  });
  return {
    wiki,
    index,
    setStored: (next: StoredDocumentation) => {
      stored = next;
    },
  };
}
describe('Wiki source root continuity', () => {
  it('allows the documented source root but takes the provider from the selected config only', async () => {
    const foreign = await root({ 'package.json': '{}' });
    const own = await root({ 'src/index.ts': 'export const value = 1;' });
    const { wiki } = await fixture(foreign, documentation(own));
    expect(mocks.config).toHaveBeenCalledWith({ start: foreign });
    expect(mocks.explorer).toHaveBeenCalledWith(
      expect.objectContaining({
        rootDir: own,
        settings: { baseURL: foreign },
      }),
    );
    await wiki.plan('Explain this file');
    expect(mocks.plan).toHaveBeenCalledWith(expect.objectContaining({ projectDir: own }));
  });
  it('keeps the explicit root when the documented files are present there', async () => {
    const own = await root({ 'src/index.ts': 'export const current = true;' });
    const old = await root({ 'src/index.ts': 'export const current = false;' });
    await fixture(own, documentation(old));
    expect(mocks.config).toHaveBeenCalledWith({ start: own });
    expect(mocks.explorer).toHaveBeenCalledWith(expect.objectContaining({ rootDir: own }));
  });
  it('preserves explicit core settings when the root falls back to documentation', async () => {
    const foreign = await root({});
    const own = await root({ 'src/index.ts': 'export {};' });
    await fixture(foreign, documentation(own), true);
    expect(mocks.config).not.toHaveBeenCalled();
    expect(mocks.explorer).toHaveBeenCalledWith(
      expect.objectContaining({
        rootDir: own,
        settings: { baseURL: 'explicit-provider' },
      }),
    );
  });
  it('refreshes sources without switching providers on a new publication', async () => {
    const foreign = await root({});
    const first = await root({ 'src/index.ts': 'export const first = 1;' });
    const next = await root({ 'src/index.ts': 'export const next = 2;' });
    const { wiki, setStored } = await fixture(foreign, documentation(first));
    setStored(documentation(next, 'next'));
    await wiki.chat('Explain the file', vi.fn());
    expect(mocks.config).toHaveBeenCalledTimes(1);
    expect(mocks.config).toHaveBeenCalledWith({ start: foreign });
    expect(mocks.explorer).toHaveBeenLastCalledWith(
      expect.objectContaining({
        rootDir: next,
        settings: { baseURL: foreign },
      }),
    );
    await wiki.reload();
    expect(mocks.explorer).toHaveBeenCalledTimes(3);
    expect(mocks.config).toHaveBeenCalledTimes(1);
  });
  it('pins a world plan to the local root and sends other projects only to the planner', async () => {
    const own = await root({ 'src/index.ts': 'export const active = true;' });
    const foreign = await root({ 'src/index.ts': 'export const foreign = true;' });
    const { wiki } = await fixture(own, documentation(own));
    const target = {
      universe: 'demo',
      projectId: 'main',
      galaxyName: 'app',
      rootId: await workspaceRootId(own),
    };
    const worldContext = 'other:src/foreign.ts documentation';
    mocks.plan.mockResolvedValueOnce({ instructions: { version: 1 } });
    const result = await wiki.plan('Explain the file', undefined, { target, worldContext });
    expect(result.instructions.target).toEqual(target);
    expect(mocks.explore).toHaveBeenCalledWith(
      expect.objectContaining({
        question: expect.stringMatching(/галактики «app»[^]*Explain the file/),
      }),
    );
    expect(mocks.explore.mock.calls[0]?.[0].question).not.toContain('foreign.ts');
    expect(mocks.plan).toHaveBeenCalledWith(
      expect.objectContaining({ projectDir: own, context: worldContext }),
    );
    await expect(
      wiki.plan('Wrong project', undefined, { target: { ...target, projectId: 'other' } }),
    ).rejects.toThrow(/Индекс/);
    await expect(
      wiki.plan('Wrong folder', undefined, {
        target: { ...target, rootId: await workspaceRootId(foreign) },
      }),
    ).rejects.toThrow(/другой папки/);
    expect(mocks.plan).toHaveBeenCalledTimes(1);
  });
  it('stops waiting for an uncancellable index search immediately', async () => {
    const own = await root({});
    const { index } = await fixture(own);
    vi.mocked(index.searcher.search).mockReturnValue(new Promise(() => {}));
    const options = mocks.explorer.mock.calls[0]?.[0] as ExploreOptions;
    const control = createResearchControl();
    const search = options.search!('package', control.signal);
    control.stop();
    await expect(search).rejects.toMatchObject({ name: 'AbortError' });
  });
});
