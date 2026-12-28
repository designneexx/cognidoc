import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDocIndex } from '@cognidoc/rag/index-store';
import { resolve } from 'pathe';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config';
import { createIndexProvider } from '../src/docs/index-provider';

// Проверяем настоящие загрузчики проекта и настроек RAG. Подменяем только соединение с БД.
vi.mock('@cognidoc/rag/index-store', async (original) => ({
  ...(await original<typeof import('@cognidoc/rag/index-store')>()),
  createDocIndex: vi.fn(() => ({ close: async () => {} })),
}));

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'cognidoc-mcp-index-'));
  vi.clearAllMocks();
  for (const name of [
    'COGNIDOC_PROJECT_DIR',
    'COGNIDOC_DATABASE_URL',
    'COGNIDOC_PROJECT_ID',
    'COGNIDOC_WORLD_GALAXY',
    'COGNIDOC_RAG_URL',
    'OPEN_AI_API_KEY',
    'OPENAI_API_KEY',
  ])
    vi.stubEnv(name, undefined);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

it('не переключает мировой проект на прямую работу с локальной БД без адреса RAG', () => {
  vi.stubEnv('COGNIDOC_WORLD_GALAXY', ' orders ');
  expect(loadConfig).toThrow('COGNIDOC_RAG_URL');
  vi.stubEnv('COGNIDOC_RAG_URL', 'http://127.0.0.1:4555');
  expect(loadConfig()).toMatchObject({ worldGalaxy: 'orders', ragUrl: 'http://127.0.0.1:4555' });
});

it('берёт корень запуска npm workspace, соблюдает явный выбор и игнорирует чужой INIT_CWD', () => {
  vi.stubEnv('npm_package_name', '@cognidoc/doc-mcp');
  vi.stubEnv('npm_lifecycle_event', 'serve');
  vi.stubEnv('INIT_CWD', root);
  expect(loadConfig().projectDir).toBe(resolve(root));
  vi.stubEnv('COGNIDOC_PROJECT_DIR', join(root, 'other'));
  expect(loadConfig().projectDir).toBe(resolve(root, 'other'));
  vi.stubEnv('COGNIDOC_PROJECT_DIR', undefined);
  vi.stubEnv('npm_package_name', 'other');
  expect(loadConfig().projectDir).toBe(resolve(process.cwd()));
});

it('ключ в .env не включает внешнюю модель, окружение сохраняет приоритет адреса базы', async () => {
  vi.stubEnv('COGNIDOC_DATABASE_URL', 'postgres://localhost/selected');
  await writeFile(
    join(root, '.env'),
    'COGNIDOC_DATABASE_URL=postgres://localhost/other\nOPEN_AI_API_KEY=fixture\n',
  );
  await createIndexProvider(root);
  expect(createDocIndex).toHaveBeenCalledWith(
    expect.objectContaining({
      databaseURL: 'postgres://localhost/selected',
      searchMode: 'lexical',
      embedding: { model: 'cognidoc-lexical-v1', dimensions: 0 },
    }),
  );
});

it('загружает .env.cognidoc поверх .env до фабрики .mts и допускает lexical без ключа', async () => {
  await writeFile(
    join(root, '.env'),
    'COGNIDOC_DATABASE_URL=postgres://localhost/other\nCOGNIDOC_PROJECT_ID=other\n',
  );
  await writeFile(
    join(root, '.env.cognidoc'),
    'COGNIDOC_DATABASE_URL=postgres://localhost/fixture\n',
  );
  await writeFile(
    join(root, 'cognidoc.config.mts'),
    `
    export default ({ projectDir }: { projectDir: string }) => ({
      rag: { database: {
        searchMode: process.env.COGNIDOC_DATABASE_URL ? 'lexical' : 'semantic',
        projectId: projectDir,
        topK: 19,
      } },
    });
  `,
  );
  await createIndexProvider(root);
  expect(createDocIndex).toHaveBeenCalledWith(
    expect.objectContaining({
      databaseURL: 'postgres://localhost/fixture',
      projectId: root,
      topK: 19,
      searchMode: 'lexical',
      embedding: { model: 'cognidoc-lexical-v1', dimensions: 0 },
    }),
  );
});

it('передаёт живой rag.embedding и адрес из конфига без ключа и .env', async () => {
  await writeFile(
    join(root, 'cognidoc.config.mjs'),
    `
    export default {
      rag: {
        database: { url: 'postgres://localhost/custom' },
        embedding: { model: 'custom', dimensions: 2, async embed() { return [[1, 0]]; } },
      },
    };
  `,
  );
  await createIndexProvider(root);
  const config = vi.mocked(createDocIndex).mock.calls[0]![0];
  expect(config.databaseURL).toBe('postgres://localhost/custom');
  expect(config.embedding.model).toBe('custom');
  expect(config.embedding.dimensions).toBe(2);
  await expect(config.embedding.provider?.embed(['test'])).resolves.toEqual([[1, 0]]);
});

it('отклоняет явный semantic без провайдера даже при наличии ключа окружения', async () => {
  vi.stubEnv('COGNIDOC_DATABASE_URL', 'postgres://localhost/test');
  vi.stubEnv('OPEN_AI_API_KEY', 'fixture');
  await writeFile(
    join(root, 'cognidoc.config.mjs'),
    "export default { rag: { database: { searchMode: 'semantic' } } }",
  );
  await expect(createIndexProvider(root)).rejects.toThrow('rag.embedding');
  expect(createDocIndex).not.toHaveBeenCalled();
});

it('не подменяет невалидный конфиг настройками окружения', async () => {
  await writeFile(
    join(root, 'cognidoc.config.mjs'),
    "export default { rag: { database: { searchMode: 'typo' } } }",
  );
  await expect(createIndexProvider(root)).rejects.toThrow('rag.database.searchMode');
  expect(createDocIndex).not.toHaveBeenCalled();
});
