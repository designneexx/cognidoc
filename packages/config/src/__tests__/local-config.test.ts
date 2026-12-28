import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLocalConfig } from '../../../../integrations/standalone/index.ts';
import { projectSettingsSchema } from '../index';

const database = 'postgresql://localhost/fixture';
const galaxy = { galaxyName: 'tickets', url: 'http://127.0.0.1:5832' };
const universe = 'fronts';

beforeEach(() => {
  for (const key of Object.keys(process.env))
    if (/^(COGNIDOC_|RAG_)/i.test(key)) vi.stubEnv(key, undefined);
  vi.stubEnv('COGNIDOC_GATEWAY_URL', 'http://127.0.0.1:3031');
  vi.stubEnv('COGNIDOC_MODEL', 'internal');
  vi.stubEnv('COGNIDOC_DATABASE_URL', database);
});
afterEach(() => vi.unstubAllEnvs());

describe('createLocalConfig', () => {
  it('собирает автономную галактику с графом и лексическим поиском по умолчанию', () => {
    const settings = projectSettingsSchema.parse(
      createLocalConfig({ world: false, galaxyDir: '.' }),
    );
    const budget = { requestTokens: 64_000, maxOutputTokens: 16_000, adaptive: true };
    expect(settings).toMatchObject({
      world: false,
      projectDir: '.',
      core: {
        nodeGraph: { enabled: true },
        models: { fast: 'internal', heavy: 'internal' },
        concurrency: 2,
        contextTokens: 72_000,
        budget,
      },
      rag: {
        contextTokens: 72_000,
        models: { router: 'internal', answer: 'internal', heavy: 'internal' },
        budget,
      },
    });
    expect(settings.universe).toBeUndefined();
    expect(settings.rag?.embedding).toBeUndefined();
    expect(settings.rag?.database).toEqual({ url: database, searchMode: 'lexical' });
  });

  it('настраивает центр и участника с разными ролями и отдельным ключом индекса', () => {
    vi.stubEnv('COGNIDOC_UNIVERSE', universe);
    vi.stubEnv('COGNIDOC_GALAXY', galaxy.galaxyName);
    const member = projectSettingsSchema.parse(createLocalConfig());
    const center = projectSettingsSchema.parse(
      createLocalConfig({ world: true, galaxies: [galaxy] }),
    );
    expect(member).toMatchObject({
      world: false,
      galaxyName: galaxy.galaxyName,
      universe,
      rag: { database: { projectId: JSON.stringify([universe, galaxy.galaxyName]) } },
    });
    expect(center).toMatchObject({ world: true, universe, galaxies: [galaxy] });
    expect(center.galaxyName).toBeUndefined();
    expect(center.rag?.database?.projectId).toBeUndefined();
  });

  it('наследует бюджет для малого окна и сохраняет локальные настройки при уточнении параметров', () => {
    vi.stubEnv('COGNIDOC_CONTEXT_TOKENS', '32768');
    vi.stubEnv('COGNIDOC_CONCURRENCY', '3');
    const settings = createLocalConfig({
      core: { budget: { safetyMargin: 0.15 }, nodeGraph: { maxDepth: 2 } },
      rag: { database: { topK: 5 } },
    });
    expect(settings.core).toMatchObject({
      concurrency: 3,
      budget: { requestTokens: 32_768, maxOutputTokens: 8192, safetyMargin: 0.15 },
      nodeGraph: { enabled: true, maxDepth: 2 },
    });
    expect(settings.rag?.database).toMatchObject({ topK: 5, url: database });
    expect(settings.rag?.provider?.stream).toBeTypeOf('function');
    expect(settings.core?.llm?.complete).toBeTypeOf('function');
  });

  it('включает поиск по векторам только с явными параметрами модели', () => {
    vi.stubEnv('COGNIDOC_EMBEDDINGS', 'true');
    expect(() => createLocalConfig()).toThrow('COGNIDOC_EMBED_MODEL');
    vi.stubEnv('COGNIDOC_EMBED_MODEL', 'internal-vector');
    vi.stubEnv('COGNIDOC_EMBED_DIMENSIONS', '384');
    const settings = projectSettingsSchema.parse(createLocalConfig());
    expect(settings.rag).toMatchObject({
      database: { searchMode: 'semantic' },
      embedding: { model: 'internal-vector', dimensions: 384 },
    });
  });

  it.each([
    ['COGNIDOC_CONTEXT_TOKENS', 'NaN'],
    ['COGNIDOC_MAX_TOKENS', '73000'],
    ['COGNIDOC_MAX_OUTPUT_TOKENS', '64000'],
    ['COGNIDOC_EMBEDDINGS', 'treu'],
    ['COGNIDOC_CONCURRENCY', '0'],
    ['COGNIDOC_MODEL', ''],
    ['COGNIDOC_DATABASE_URL', ''],
  ])('диагностирует ошибку в %s до первого вызова модели', (key, value) => {
    vi.stubEnv(key, value);
    expect(() => createLocalConfig()).toThrow(key);
  });
});
