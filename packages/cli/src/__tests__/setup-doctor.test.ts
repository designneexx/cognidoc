import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { workspaceRootId } from '@cognidoc/apply';
import { inspectGeneration } from '@cognidoc/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { doctor } from '../setup/doctor';
import { applyFiles, planFiles } from '../setup/files';
import type { Workspace } from '../setup/workspace';

const db = vi.hoisted(() => ({
  queries: [] as string[],
  documents: new Map<string, object>(),
  emptySchema: false,
}));
vi.mock('pg', () => ({
  default: {
    Client: class {
      connected = false;
      async connect() {
        this.connected = true;
      }
      async end() {
        this.connected = false;
      }
      async query(sql: string, args: string[] = []) {
        if (!this.connected) throw Error('Запрос до подключения к БД.');
        db.queries.push(sql);
        if (db.emptySchema && sql.includes('active_generation'))
          throw Object.assign(Error('missing relation'), { code: '42P01' });
        const row = args.length ? db.documents.get(args[0]) : { writable: true, access: true };
        return { rows: row ? [row] : [] };
      }
    },
  },
}));

const world: Workspace = {
  version: 1,
  universe: 'rail',
  galaxies: [
    { galaxyName: 'ticket', dir: '../ticket', port: 5832 },
    { galaxyName: 'booking', dir: '../booking', port: 5833 },
  ],
};
const env = {
  COGNIDOC_GATEWAY_URL: 'http://127.0.0.1:3031',
  COGNIDOC_MODEL: 'test',
  COGNIDOC_EMBEDDINGS: 'false',
  COGNIDOC_DATABASE_URL: 'postgresql://test:unknown-password@127.0.0.1:5849/test',
  COGNIDOC_UNIVERSE: world.universe,
};
let root: string;
let center: string;
let logs: string[];
let requests: string[];
let differentGalaxy: boolean;
let misrouted: boolean;
const web = 'http://127.0.0.1:5830';
const file = 'philosophy-represenation';

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'cognidoc-test-doctor-'));
  center = join(root, 'cognidoc-world');
  logs = [];
  requests = [];
  differentGalaxy = false;
  misrouted = false;
  db.queries.length = 0;
  db.emptySchema = false;
  db.documents.clear();
  vi.spyOn(console, 'log').mockImplementation((value) => {
    logs.push(value);
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      requests.push((init?.method ?? 'GET') + ' ' + url);
      if (url.endsWith('/health') && !url.endsWith('/api/health'))
        return Response.json({ ok: true, model: 'test' });
      if (url.endsWith('/complete'))
        return Response.json({ choices: [{ message: { content: 'ok' } }] });
      if (url.endsWith('/stream'))
        return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n');
      if (url === web + '/') return new Response('<div id="root"></div>');
      const port = Number(new URL(url).port);
      if (port === 5830 && misrouted)
        return Response.json({ status: 'ok', world: true, universe: 'other' });
      if (port === 5830 || port === 5831)
        return Response.json({
          status: 'ok',
          world: true,
          universe: world.universe,
          galaxies: world.galaxies,
        });
      const member = world.galaxies.find((g) => g.port === port)!;
      const rootId = await workspaceRootId(resolve(center, member.dir));
      const { galaxyName } = member;
      return Response.json({
        status: 'ok',
        rootId,
        target: {
          universe: world.universe,
          galaxyName: differentGalaxy ? 'other' : galaxyName,
          rootId,
          projectId: JSON.stringify([world.universe, galaxyName]),
        },
      });
    }),
  );
  const pkg = join(root, 'node_modules', 'cognidoc');
  mkdirSync(join(pkg, 'bin'), { recursive: true });
  writeFileSync(
    join(pkg, 'package.json'),
    JSON.stringify({
      name: 'cognidoc',
      main: 'bin/config.cjs',
      bin: { 'cognidoc-serve': 'bin/serve.cjs' },
    }),
  );
  writeFileSync(join(pkg, 'bin', 'config.cjs'), 'throw Error("Этот файл не должен запускаться.")');
  writeFileSync(join(pkg, 'index.mjs'), 'export function createLocalConfig() {}');
  mkdirSync(center);
  applyFiles([
    planFiles(center, { ...env, COGNIDOC_RAG_PORT: '5831', COGNIDOC_WEB_PORT: '5830' }, world),
  ]);
  for (const g of world.galaxies) {
    const dir = resolve(center, g.dir);
    mkdirSync(join(dir, file), { recursive: true });
    applyFiles([
      planFiles(dir, { ...env, COGNIDOC_GALAXY: g.galaxyName, COGNIDOC_RAG_PORT: String(g.port) }),
    ]);
    writeFileSync(join(dir, 'index.ts'), 'export const example=1;');
    const identity = await inspectGeneration(dir, { nodeGraph: { enabled: true } });
    const generatedAt = new Date();
    writeFileSync(
      join(dir, file, 'documentation.json'),
      JSON.stringify({ generatedAt, rootDir: dir, generation: { ...identity, complete: true } }),
    );
    db.documents.set(JSON.stringify([world.universe, g.galaxyName]), {
      active_generation: 'gen1',
      root: dir,
      artifact_generated_at: generatedAt,
      embed_model: 'cognidoc-lexical-v1',
      dimensions: 0,
      fingerprint: identity.sourceFingerprint,
    });
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  rmSync(root, { recursive: true, force: true });
});

describe('cognidoc-gen doctor', () => {
  it('отличает пустую схему новой базы от ошибки прав', async () => {
    db.emptySchema = true;
    expect(await doctor(root, false)).toBe(false);
    expect(logs.join('\n')).toContain('нет таблиц публикации Cognidoc');
    expect(logs.join('\n')).not.toContain('Проверьте права');
  });
  it('проверяет все корни, документ и активную публикацию без записи и запросов к модели', async () => {
    const original = readFileSync(join(center, '.env.cognidoc'), 'utf8');
    expect(await doctor(root, false), logs.join('\n')).toBe(true);
    expect(logs.join('\n')).not.toContain('unknown-password');
    expect(db.queries.every((q) => q.trim().startsWith('SELECT'))).toBe(true);
    expect(db.queries.filter((q) => q.includes('active_generation'))).toHaveLength(2);
    expect(requests.some((r) => r.startsWith('POST'))).toBe(false);
    expect(requests.filter((r) => r.includes('3031'))).toHaveLength(1);
    expect(readFileSync(join(center, '.env.cognidoc'), 'utf8')).toBe(original);
  });
  it('при live делает ровно одну пару запросов к общей модели для всех галактик', async () => {
    expect(await doctor(center, true), logs.join('\n')).toBe(true);
    expect(requests.filter((r) => r.startsWith('POST'))).toEqual([
      'POST ' + env.COGNIDOC_GATEWAY_URL + '/complete',
      'POST ' + env.COGNIDOC_GATEWAY_URL + '/stream',
    ]);
  });
  it('различает смену источника, отсутствие публикации, чужой RAG и неверный прокси', async () => {
    db.documents.clear();
    writeFileSync(join(root, 'ticket', 'index.ts'), 'export const example=2;');
    differentGalaxy = true;
    misrouted = true;
    expect(await doctor(root, false)).toBe(false);
    const report = logs.join('\n');
    expect(report).toContain('Изменились исходники');
    expect(report).toContain('Нет совпадающей публикации');
    expect(report).toContain('✗ RAG');
    expect(report).toContain('✗ Веб-интерфейс');
  });
  it('не выполняет произвольный конфиг и не обращается к его адресам', async () => {
    const dir = join(root, 'ticket');
    writeFileSync(
      join(dir, 'cognidoc.config.mts'),
      "import fs from 'node:fs'; fs.writeFileSync(new URL('./modified',import.meta.url), 'ran'); export default {};",
    );
    expect(await doctor(dir, true)).toBe(false);
    expect(logs.join('\n')).toContain('Код конфига не выполнялся');
    expect(existsSync(join(dir, 'modified'))).toBe(false);
    expect(requests).toEqual([]);
    expect(db.queries).toEqual([]);
  });
});
