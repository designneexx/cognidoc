import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { ChatEvent } from '../chat/events';
import { loadRagConfig } from '../config';
import type { DocIndex } from '../index-store';
import { createMemoryResearchStore } from '../index-store/research-store';
import type { CompleteParams, Llm } from '../llm';
import { createWiki } from '../wiki';

it('answers from a manifest through the real wiki, explorer, core identity and writer', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wiki-manifest-smoke-'));
  try {
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ name: 'fixture', description: 'Пакет проверки' }),
    );
    const research = createMemoryResearchStore();
    const index = {
      documentation: vi.fn(async () => undefined),
      generation: vi.fn(async () => undefined),
      searcher: { search: vi.fn(), invalidate: vi.fn() },
    } as unknown as DocIndex;
    let planning = 0;
    const llm: Llm = {
      complete: vi.fn(async (params: CompleteParams) => {
        if (params.messages[0]?.content.includes('Ты исследуешь исходники')) {
          return JSON.stringify(++planning === 1 ? { read: ['package.json'] } : { enough: true });
        }
        return JSON.stringify({ queries: ['package.json'], expects: 'fact', expectsLong: false });
      }),
      completeFull: vi.fn(),
      stream: vi.fn(async (params: CompleteParams, emit: (text: string) => void) => {
        expect(params.messages.at(-1)?.content).toContain('Пакет проверки');
        emit('Пакет `fixture` — пакет проверки.');
        return { text: 'Пакет `fixture` — пакет проверки.', stop: 'stop' as const };
      }),
    };
    const wiki = await createWiki(root, {
      index,
      research,
      coreSettings: {},
      llm,
      config: loadRagConfig({ models: { router: 'test', answer: 'test', heavy: 'test' } }),
    });
    const events: ChatEvent[] = [];
    await wiki.chat('Как называется пакет?', (event) => events.push(event), { mode: 'short' });
    expect(events.filter((event) => event.type === 'error')).toEqual([]);
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'done', sources: ['package.json'] }),
    );
    expect(await research.getFile('package.json')).toMatchObject({
      documentation: { level: 'source' },
    });
    expect(await research.listFiles()).toHaveLength(1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
