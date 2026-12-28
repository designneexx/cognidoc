import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { inspectNodeGraphConfig } from '@cognidoc/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createResearchControl } from '../chat/control';
import type { ChatEvent } from '../chat/events';
import { loadRagConfig } from '../config';
import type { RawDocumentation } from '../corpus/types';
import { createMemoryResearchStore } from '../index-store/research-store';
import { createExplorer } from '../research/explore';

const roots: string[] = [];
const entry = 'ui/Results.tsx';
const panel = 'ui/VerificationPanel.tsx';
const utils = 'data/verify.ts';
const files: Record<string, string> = {
  [entry]: [
    "import theme from './theme';",
    "import { VerificationPanel } from './VerificationPanel';",
    "export { verify } from '../data/verify.js';",
    "const load = () => import('./drawer');",
    "import './.env';",
  ].join('\n'),
  [panel]: 'export const VerificationPanel = () => null;\r\n// details',
  [utils]: 'export const verify = () => true;',
  'ui/theme.ts': 'export default {};',
  'ui/drawer/index.ts': 'export const drawer = 1;',
  'ui/.env': 'not source',
  'other.ts': 'export const other = 0;',
  'service.py': 'def handle(): pass',
};
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const settings = { models: { fast: 'test' } };

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture(nodeGraph = false, unpublished = false) {
  const rootDir = await mkdtemp(join(tmpdir(), 'review-reader-'));
  roots.push(rootDir);
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(rootDir, path)), { recursive: true });
    await writeFile(join(rootDir, path), text);
  }
  const initial: RawDocumentation = {
    project: 'example',
    pages: Object.fromEntries(Object.keys(files).map((relPath) => [relPath, { relPath }])),
  };
  if (unpublished) delete initial.pages[panel];
  if (nodeGraph) {
    initial.generation = {
      ...inspectNodeGraphConfig(settings, 'fast'),
      mode: 'fast',
      nodeGraph: true,
      complete: true,
      dryRun: false,
      sourceFingerprint: 'all',
      fileFingerprints: Object.fromEntries(
        Object.entries(files).map(([path, text]) => [path, hash(text)]),
      ),
    };
    initial.nodeGraph = {
      version: 1,
      projectId: 'local',
      documentation: [],
      hypotheses: [],
      limitations: [],
      nodes: [entry, 'service.py', 'other.ts'].map((relPath, i) => ({
        relPath,
        projectId: i === 2 ? 'foreign' : 'local',
        name: 'fn',
        id: String(i),
        kind: 'function',
        fromLine: 1,
        toLine: 1,
        declaration: 'fn',
        hash: relPath,
        incomplete: false,
      })),
      explicit: ['1', '2'].map((from) => ({
        from,
        to: '0',
        kind: 'calls',
        status: 'resolved',
        reference: 'fn',
        line: 1,
      })),
    };
  }
  const store = createMemoryResearchStore();
  const events: ChatEvent[] = [];
  const control = createResearchControl();
  const complete = vi
    .fn()
    .mockResolvedValueOnce(JSON.stringify({ read: [entry], enough: false }))
    .mockResolvedValueOnce(JSON.stringify({ enough: true }));
  const snapshot = await createExplorer({ rootDir, store, settings, initial })({
    question: 'Как работает VerificationPanel?',
    config: loadRagConfig({ models: { router: 'test', answer: 'test', heavy: 'test' } }),
    control,
    emit: (event) => events.push(event),
    llm: { complete, completeFull: vi.fn(), stream: vi.fn() },
  });
  return { rootDir, snapshot, reader: snapshot.source.review!, complete, control, events, store };
}

describe('Адресное чтение после исследования', () => {
  it('находит свежую реализацию компонента по импорту, даже если в публикации её ещё нет', async () => {
    const { reader, snapshot, complete, events } = await fixture(false, true);
    expect(reader.candidates).not.toContain(panel);
    await reader.discover!();
    expect(reader.candidates[0]).toBe(panel);
    expect(snapshot.paths).toEqual([entry]);
    expect(events.filter((event) => event.type === 'reading')).toHaveLength(1);
    expect(await reader.read(panel)).toEqual(files[panel]!.split('\r\n'));
    expect(snapshot.sourceChecks).toContainEqual(
      expect.objectContaining({ path: panel, status: 'new' }),
    );
    expect(complete).toHaveBeenCalledTimes(2);
  });

  it('отбирает локальные импорты без чтения и передаёт ровно один новый снимок по запросу', async () => {
    const { reader, snapshot, complete, events, store } = await fixture();
    expect(reader.candidates[0]).toBe(panel);
    expect(reader.candidates).toEqual(expect.arrayContaining([utils, 'ui/drawer/index.ts']));
    expect(reader.candidates).not.toContain('ui/.env');
    expect(snapshot.paths).toEqual([entry]);
    expect(await store.getFile(panel)).toBeUndefined();
    reader.candidates.push('other.ts');
    for (const path of ['../private.ts', 'ui/.env', entry, 'other.ts'])
      expect(await reader.read(path)).toBeUndefined();
    const lines = files[panel]!.split('\r\n');
    const results = await Promise.all([reader.read(panel), reader.read(panel)]);
    expect(results).toEqual([lines, undefined]);
    expect(reader.candidates).not.toContain(panel);
    expect(snapshot.paths).toEqual([entry, panel]);
    expect(snapshot.source.lines(panel)).toEqual(lines);
    expect(snapshot.source.slice(panel, 2, 2)).toBe('// details');
    expect(snapshot.source.pages.map((page) => page.path)).toEqual(snapshot.paths);
    expect(events.filter((event) => event.type === 'reading').map((event) => event.path)).toEqual([
      entry,
      panel,
    ]);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'research',
        paths: [panel],
        fingerprints: { [panel]: hash(files[panel]!) },
      }),
    );
    expect(await snapshot.recheck!()).toBe(false);
    expect(complete).toHaveBeenCalledTimes(2);
  });

  it('сверяет новый путь после ответа и сохраняет общий предел при перезаписи', async () => {
    const { rootDir, snapshot, reader, complete } = await fixture();
    await reader.read(utils);
    const next = 'export const verify = () => false;';
    await writeFile(join(rootDir, utils), next);
    expect(await snapshot.recheck!()).toBe(true);
    expect(snapshot.sourceChecks).toContainEqual(
      expect.objectContaining({ path: utils, changedDuring: true }),
    );
    const refreshed = await snapshot.refresh!();
    expect(snapshot.source.lines(utils)).toEqual([files[utils]]);
    expect(refreshed.source.lines(utils)).toEqual([next]);
    expect(refreshed.paths).toContain(utils);
    const review = refreshed.source.review!;
    expect(review.candidates).not.toContain(utils);
    const reads = await Promise.all(review.candidates.map((path) => review.read(path)));
    expect(reads.filter(Boolean)).toHaveLength(2);
    expect(review.candidates).toEqual([]);
    expect(await refreshed.recheck!()).toBe(false);
    expect(complete).toHaveBeenCalledTimes(2);
  });

  it('при узловой публикации учитывает местного потребителя, не смешивая галактики', async () => {
    const { snapshot, reader } = await fixture(true);
    expect(reader.candidates).toContain('service.py');
    expect(reader.candidates).not.toContain('other.ts');
    expect(await reader.read('service.py')).toEqual([files['service.py']]);
    expect(snapshot.sourceChecks).toContainEqual(
      expect.objectContaining({ path: 'service.py', status: 'current' }),
    );
    expect(await snapshot.recheck!()).toBe(false);
  });

  it('не возвращает исчезнувший исходник и не повторяет неудачную попытку', async () => {
    const { rootDir, reader, snapshot, events } = await fixture();
    await rm(join(rootDir, panel));
    expect(await reader.read(panel)).toBeUndefined();
    expect(await reader.read(panel)).toBeUndefined();
    expect(snapshot.paths).toEqual([entry]);
    expect(
      events.filter((event) => event.type === 'stage' && event.note === 'Читаю ' + panel),
    ).toHaveLength(1);
    expect(await snapshot.recheck!()).toBe(false);
  });

  it('не начинает чтение при паузе и сохраняет отмену', async () => {
    const { control, reader, events } = await fixture();
    control.pause();
    const pending = reader.read(panel);
    await Promise.resolve();
    control.stop();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(events.filter((event) => event.type === 'reading')).toHaveLength(1);
  });
});
