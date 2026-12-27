import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { estimateContextMessagesTokens, type ChatRequest } from '@cognidoc/contracts';
import { expect, it, vi } from 'vitest';
import type { ChatEvent } from '../chat/events';
import { createAnswerTranscript } from '../chat/transcript';
import type { DocIndex } from '../index-store';
import { createMemoryResearchStore } from '../index-store/research-store';
import { createWiki } from '../wiki';

it.each(['updated', 'removed', 'unstable'])(
  'сверка локального ответа при изменении во время записи · %s',
  async (scenario) => {
    const root = await mkdtemp(join(tmpdir(), 'wiki-update-'));
    const path = join(root, 'package.json');
    const publish = (name: string) => writeFile(path, JSON.stringify({ name }));
    try {
      await publish('first_version');
      const index = {
        documentation: async () => undefined,
        generation: async () => undefined,
        searcher: { search: vi.fn(), invalidate: vi.fn() },
      } as unknown as DocIndex;
      let rounds = 0;
      let writes = 0;
      const wiki = await createWiki(root, {
        index,
        research: createMemoryResearchStore(),
        coreSettings: {},
        settings: {
          models: { answer: 'test' },
          contextTokens: 32768,
          provider: {
            async complete(params) {
              if (params.messages[0]?.content.includes('Ты исследуешь исходники'))
                return {
                  text: JSON.stringify(
                    ++rounds === 1 ? { read: ['package.json'] } : { enough: true },
                  ),
                };
              return {
                text: JSON.stringify({
                  queries: ['package.json'],
                  expects: 'fact',
                  expectsLong: false,
                }),
              };
            },
            async stream(params, emit) {
              const text = ++writes === 1 ? 'first_version' : 'updated_version';
              expect(params.messages.at(-1)?.content).toContain(text);
              if (writes === 1) {
                if (scenario === 'removed') await rm(path);
                else await publish('updated_version');
              } else if (scenario === 'unstable') await publish('last_version');
              emit(text);
              return { text, stop: 'stop' };
            },
          },
        },
      });
      const transcript = createAnswerTranscript();
      const events: ChatEvent[] = [];
      await wiki.chat(
        'Имя пакета?',
        (event) => {
          events.push(event);
          transcript.accept(event);
        },
        { mode: 'short' },
      );
      expect(events.filter((e) => e.type === 'error')).toEqual([]);
      expect(events.filter((e) => e.type === 'answer-done')).toHaveLength(1);
      expect(rounds).toBe(2);
      const done = events.find((e) => e.type === 'done');
      expect(done?.usage.sourceChecks?.[0]).toMatchObject({
        path: 'package.json',
        changedDuring: true,
      });
      expect(transcript.text()).not.toContain('first_version');
      if (scenario === 'updated') {
        expect(transcript.text()).toContain('updated_version');
        expect(done?.usage.sourceChecks?.[0]?.reread).toBe(true);
      } else {
        expect(done).toMatchObject({ partial: true, sources: [], usage: { unstable: true } });
        expect(transcript.text()).not.toContain('updated_version');
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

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
    const requests: ChatRequest[] = [];
    const provider = {
      async complete(params: ChatRequest) {
        requests.push(params);
        if (params.messages[0]?.content.includes('Ты исследуешь исходники')) {
          return {
            text: JSON.stringify(++planning === 1 ? { read: ['package.json'] } : { enough: true }),
          };
        }
        return {
          text: JSON.stringify({ queries: ['package.json'], expects: 'fact', expectsLong: false }),
        };
      },
      async stream(params: ChatRequest, emit: (text: string) => void) {
        requests.push(params);
        expect(params.messages.at(-1)?.content).toContain('Пакет проверки');
        emit('Пакет `fixture` — пакет проверки.');
        return { text: 'Пакет `fixture` — пакет проверки.', stop: 'stop' as const };
      },
    };
    const wiki = await createWiki(root, {
      index,
      research,
      coreSettings: {},
      settings: {
        provider,
        models: { answer: 'test' },
        contextTokens: 32_000,
        budget: { requestTokens: 32_000, maxOutputTokens: 8_000, safetyMargin: 0.1 },
      },
    });
    const events: ChatEvent[] = [];
    await wiki.chat('Как называется пакет?', (event) => events.push(event), { mode: 'short' });
    expect(events.filter((event) => event.type === 'error')).toEqual([]);
    const done = events.find((event) => event.type === 'done');
    expect(done?.sources).toEqual(['package.json']);
    expect(requests.length).toBeGreaterThan(1);
    const ceiling = requests.reduce(
      (sum, params) =>
        sum + estimateContextMessagesTokens(params.messages) + 3_200 + params.maxTokens!,
      0,
    );
    expect(done?.usage).toMatchObject({
      calls: requests.length,
      tokenCeiling: ceiling,
      elapsedMs: expect.any(Number),
    });
    expect(done?.usage.estimated).toBeFalsy();
    expect(await research.getFile('package.json')).toMatchObject({
      documentation: { level: 'source' },
    });
    expect(await research.listFiles()).toHaveLength(1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
