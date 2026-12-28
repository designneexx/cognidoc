import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { workspaceRootId } from '@cognidoc/apply';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readWorkspace, runLocal, runWorkspace, type Workspace } from '../setup/workspace';

const world: Workspace = {
  version: 1,
  universe: 'rail',
  galaxies: [
    { galaxyName: 'shop', dir: '../shop & tickets', port: 5801 },
    { galaxyName: 'cart', dir: '../cart', port: 5802 },
  ],
};

let root: string;
let center: string;
let manifest: string;
let log: string;

function repository(dir: string, port: number, name: string) {
  mkdirSync(dir);
  writeFileSync(join(dir, '.env'), 'COGNIDOC_RAG_PORT=9999\nCOGNIDOC_UNIVERSE=wrong\n');
  writeFileSync(
    join(dir, '.env.cognidoc'),
    `COGNIDOC_RAG_PORT=${port}\nCOGNIDOC_UNIVERSE=rail\nCOGNIDOC_GALAXY=${name}\n`,
  );
  writeFileSync(
    join(dir, 'cognidoc.config.mts'),
    'throw Error("Этот тест не должен выполнять конфиг в центре");',
  );
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ scripts: { 'cognidoc:serve': 'exit 1' } }),
  );
}

function actions() {
  return existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [];
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cognidoc-test-workspace-'));
  center = join(root, 'center');
  log = join(root, 'calls.log');
  manifest = join(center, 'cognidoc.workspace.json');
  repository(center, 5800, '');
  writeFileSync(manifest, JSON.stringify(world));
  for (const member of world.galaxies)
    repository(resolve(center, member.dir), member.port, member.galaxyName);

  // Реальные дочерние процессы. Контроль аргументов, рабочего каталога,
  // изоляции окружения и подтверждения от процесса, даже при exit code 0.
  const pkg = join(root, 'node_modules', 'cognidoc');
  const bin = join(pkg, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(pkg, 'package.json'), '{"name":"cognidoc","exports":"./bin/config.cjs"}');
  writeFileSync(join(bin, 'config.cjs'), '');
  const entry = `
    const fs = require('node:fs');
    const path = require('node:path');
    const args = process.argv.slice(2).join(' ');
    const name = path.basename(process.cwd());
    if (process.env.COGNIDOC_RAG_PORT || process.env.RAG_ANSWER_MODEL) process.exit(71);
    fs.appendFileSync('../calls.log', name + ' ' + path.basename(__filename) + (args && ' ' + args) + '\\n');
    if (args === 'generate --dir . --mode fast' && process.env.COGNIDOC_REQUIRE_PUBLICATION === '1' &&
        process.env.COGNIDOC_PUBLICATION_IPC === '1' &&
        !fs.existsSync('skip-sync')) process.send({type:'cognidoc:published'});
    if (fs.existsSync('failed')) process.exitCode = 1;
  `;
  writeFileSync(join(bin, 'gen.cjs'), entry);
  writeFileSync(join(bin, 'serve.cjs'), entry);

  vi.stubEnv('COGNIDOC_RAG_PORT', '9000');
  vi.stubEnv('RAG_ANSWER_MODEL', 'other');
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url === 'http://127.0.0.1:5800/api/world/overview')
        return Response.json({
          universe: world.universe,
          galaxies: world.galaxies.map(({ galaxyName }) => ({ galaxyName, generation: 'v1' })),
          partial: false,
        });
      const member = world.galaxies.find((m) => url === `http://127.0.0.1:${m.port}/api/health`);
      if (!member) throw new Error('Непредвиденный запрос');
      return Response.json({
        status: 'ok',
        rootId: await workspaceRootId(resolve(center, member.dir)),
        target: { universe: 'rail', galaxyName: member.galaxyName },
      });
    }),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(root, { recursive: true, force: true });
});

describe('Привязка галактик к папке центра', () => {
  it('читает относительные пути и отличает отсутствие файла от повреждённого JSON', () => {
    expect(readWorkspace(center)).toEqual(world);
    expect(readWorkspace(root)).toBeUndefined();
    writeFileSync(manifest, '{');
    expect(() => readWorkspace(center)).toThrow('формат JSON');
  });
  it.each([
    { galaxyName: 'SHOP' },
    { dir: '../shop & tickets/.' },
    { dir: '.' },
    { dir: 'C:\\other' },
    { dir: '/other' },
    { port: 5801 },
    { port: 65536 },
    { port: 0 },
  ])('отклоняет конфликт или неверное поле %j до запуска', async (changes) => {
    const value = structuredClone(world);
    Object.assign(value.galaxies[1]!, changes);
    writeFileSync(manifest, JSON.stringify(value));
    await expect(runWorkspace(center, 'generate')).rejects.toThrow('cognidoc.workspace.json');
    expect(actions()).toEqual([]);
  });
});

describe('Публикация и управление вселенной', () => {
  it('запускает fast только в галактиках и продолжает после отсутствия подтверждения', async () => {
    const first = resolve(center, world.galaxies[0]!.dir);
    writeFileSync(join(first, 'skip-sync'), '');
    await expect(runWorkspace(center, 'generate')).rejects.toThrow('Не завершено · shop');
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('не подтвердил публикацию'));
    expect(actions()).toEqual([
      'shop & tickets gen.cjs generate --dir . --mode fast',
      'cart gen.cjs generate --dir . --mode fast',
    ]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('отказывает при ненулевом коде после подтверждения от генератора', async () => {
    const dir = resolve(center, '../cart');
    writeFileSync(join(dir, 'failed'), '');
    await expect(runLocal(dir, 'generate')).rejects.toThrow('Код завершения');
  });

  it('не запускает команду в каталоге другой галактики', async () => {
    writeFileSync(
      join(root, 'cart', '.env.cognidoc'),
      'COGNIDOC_UNIVERSE=other\nCOGNIDOC_RAG_PORT=5802',
    );
    await expect(runWorkspace(center, 'generate')).rejects.toThrow('Не завершено · cart');
    expect(actions()).toEqual(['shop & tickets gen.cjs generate --dir . --mode fast']);
  });

  it('проверяет участников до центра, останавливает в обратном порядке ролей', async () => {
    await runWorkspace(center, 'serve');
    expect(fetch).toHaveBeenCalledTimes(3);
    await runWorkspace(center, 'stop');
    expect(actions()).toEqual([
      'shop & tickets serve.cjs',
      'cart serve.cjs',
      'center serve.cjs',
      'center serve.cjs --stop',
      'shop & tickets serve.cjs --stop',
      'cart serve.cjs --stop',
    ]);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('обнаруживает устаревший процесс и неполный обзор центра', async () => {
    vi.mocked(fetch).mockImplementation(async (url) => {
      if (String(url).endsWith('/api/health'))
        return Response.json({ status: 'ok', rootId: 'other' });
      return Response.json({
        universe: 'rail',
        galaxies: [
          { galaxyName: 'shop', generation: 'v1' },
          { galaxyName: 'cart', error: 'отключено' },
        ],
        partial: true,
      });
    });
    await expect(runWorkspace(center, 'serve')).rejects.toThrow('shop, cart, Центр rail');
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Проверьте галактики cart'));
  });
});
