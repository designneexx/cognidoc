import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveConfig } from 'vite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { devPorts } from '../../dev/ports';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cognidoc-vite-'));
  mkdirSync(join(root, 'packages/rag'), { recursive: true });
  writeFileSync(join(root, 'package-lock.json'), '{}');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it('читает порты из корня RAG с приоритетом процесса над .env.cognidoc и .env', () => {
  expect(devPorts(root, undefined, {})).toEqual({ web: 5001, target: 'http://127.0.0.1:4455' });
  writeFileSync(join(root, '.env'), 'COGNIDOC_WEB_PORT=5010\nCOGNIDOC_RAG_PORT=4460');
  writeFileSync(join(root, '.env.cognidoc'), 'COGNIDOC_RAG_PORT=5831');
  expect(devPorts(root, undefined, {})).toEqual({ web: 5010, target: 'http://127.0.0.1:5831' });
  expect(
    devPorts(root, undefined, { COGNIDOC_WEB_PORT: '5830', COGNIDOC_RAG_PORT: '5832' }),
  ).toEqual({ web: 5830, target: 'http://127.0.0.1:5832' });
  expect(devPorts(root, ' http://localhost:6000 ', {})).toEqual({
    web: 5010,
    target: 'http://localhost:6000',
  });
});

it('разрешает относительный COGNIDOC_PROJECT_DIR так же, как RAG, без подмешивания настроек соседей', () => {
  writeFileSync(join(root, '.env.cognidoc'), 'COGNIDOC_WEB_PORT=6101');
  mkdirSync(join(root, 'app'));
  writeFileSync(
    join(root, 'app', '.env'),
    'COGNIDOC_RAG_PORT=6102\nVITE_RAG_URL=https://example.invalid',
  );
  expect(devPorts(root, undefined, { COGNIDOC_PROJECT_DIR: '../../app' })).toEqual({
    web: 5001,
    target: 'http://127.0.0.1:6102',
  });
});

it('передаёт порты выбранного проекта в Vite, /api и /build, сохраняя явные переопределения', async () => {
  const configFile = fileURLToPath(new URL('../../vite.config.ts', import.meta.url));
  vi.stubEnv('COGNIDOC_PROJECT_DIR', root);
  vi.stubEnv('COGNIDOC_RAG_PORT', undefined);
  vi.stubEnv('COGNIDOC_WEB_PORT', undefined);
  vi.stubEnv('VITE_RAG_URL', '');
  writeFileSync(
    join(root, '.env.cognidoc'),
    'COGNIDOC_WEB_PORT=5830\nCOGNIDOC_RAG_PORT=5831\nVITE_PRIVATE_MARKER=private',
  );
  const vite = {
    configFile,
    logLevel: 'silent' as const,
    root: fileURLToPath(new URL('../../', import.meta.url)),
  };
  const config = await resolveConfig(vite, 'serve');
  expect(config.server.port).toBe(5830);
  for (const route of ['/api', '/build'])
    expect(config.server.proxy?.[route]).toMatchObject({ target: 'http://127.0.0.1:5831' });
  expect(config.env.VITE_PRIVATE_MARKER).toBeUndefined();
  vi.stubEnv('VITE_RAG_URL', 'http://localhost:6201');
  const override = await resolveConfig({ ...vite, server: { port: 6200 } }, 'serve');
  expect(override.server.port).toBe(6200);
  expect(override.server.proxy?.['/api']).toMatchObject({ target: 'http://localhost:6201' });
}, 20_000);

it.each(['COGNIDOC_RAG_PORT', 'COGNIDOC_WEB_PORT'])('сообщает об ошибке в %s', (key) => {
  for (const value of ['0', '65536', 'port', '1.5'])
    expect(() => devPorts(root, undefined, { [key]: value })).toThrow(key);
});
