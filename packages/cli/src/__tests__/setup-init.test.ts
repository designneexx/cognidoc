import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { readProjectEnv } from '@cognidoc/config';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyFiles, mergeEnv, planFiles } from '../setup/files';
import { dockerAvailable, probeDatabase, probeGateway } from '../setup/infra';
import { databaseResources } from '../setup/infraDatabase';
import { runningGatewayPort } from '../setup/infraGateway';
import { log, secret } from '../setup/prompts';
import { discover, managerFor, repository } from '../setup/repositories';
import { addresses, selection } from '../setup/selection';
import { gatewayReport, services } from '../setup/services';
import { readWorkspace } from '../setup/workspace';

const answer = vi.hoisted(() => ({ choose: vi.fn(), live: false }));
vi.mock('../setup/prompts', () => ({
  choose: async (q: string, items: string[][], initial?: string) =>
    answer.choose(q) ?? initial ?? items[0]?.[0],
  many: async (_: string, options: { value: string }[]) => options.map((o) => o.value),
  number: async (_: string, n: number) => n,
  ask: async (q: string, v: string) =>
    q.startsWith('Полный адрес чата') ? 'https://provider.test/api/v1/' : v,
  secret: vi.fn(async () => 'test-only'),
  identifier: async (_: string, v: string) => v,
  yes: vi.fn(async (q: string, initial: boolean) =>
    q.includes('/complete') ? answer.live : initial,
  ),
  log: { step: vi.fn(), warn: vi.fn(), info: vi.fn(), message: vi.fn() },
}));
vi.mock('../setup/infra', () => ({
  dockerAvailable: vi.fn(async () => false),
  gatewayOrigin: (value: string) => new URL(value),
  isPortFree: async (p: number) => p !== 5832,
  probeDatabase: vi.fn(async () => ({ ok: true, reachable: true, message: 'ok' })),
  probeGateway: vi.fn(async () => ({ ok: true, reachable: true, message: 'ok', model: 'chat' })),
}));
vi.mock('../setup/infraDatabase', () => ({
  databaseResources: vi.fn(async (port: number) => ({
    container: port === 5850,
    volume: port === 5849,
  })),
}));
vi.mock('../setup/infraGateway', async (original) => ({
  ...(await original<typeof import('../setup/infraGateway')>()),
  runningGatewayPort: vi.fn(async () => undefined),
}));
const temp: string[] = [];
function dir() {
  const path = mkdtempSync(join(tmpdir(), 'cognidoc init-'));
  temp.push(path);
  return path;
}
function file(root: string, path: string, body = '') {
  const location = join(root, path);
  mkdirSync(join(location, '..'), { recursive: true });
  writeFileSync(location, body);
}
afterEach(() => {
  for (const p of temp.splice(0)) rmSync(p, { recursive: true, force: true });
  answer.choose.mockReset();
  answer.live = false;
  vi.clearAllMocks();
});
describe('Мастер Cognidoc', () => {
  it('находит разные языки, останавливается на границе монорепозитория, исключает служебные папки', () => {
    const base = dir();
    file(base, 'services/api/pom.xml');
    file(base, 'py/pyproject.toml');
    file(base, 'web/package.json', '{"name":"@app/front","workspaces":["packages/*"]}');
    file(base, 'web/packages/lib/package.json', '{}');
    file(base, 'node_modules/example/package.json', '{}');
    file(base, 'cognidoc-world/cognidoc.workspace.json', '{}');
    file(base, 'cognidoc-world/package.json', '{}');
    file(base, 'cognidoc-gateway/.cognidoc-gateway');
    file(base, 'cognidoc-gateway/package.json', '{}');
    file(base, 'web/pnpm-lock.yaml');
    expect(
      discover(base)
        .map((p) => p.name)
        .sort(),
    ).toEqual(['api', 'front', 'py']);
    expect(discover(join(base, 'web')).map((p) => p.name)).toEqual(['lib']);
    expect(managerFor(join(base, 'web/packages/lib'))).toBe('pnpm');
    expect(repository(join(base, 'web')).monorepo).toBe(true);
  });
  it('при повторе сохраняет настройки, комментарии, скрипты и видимость только итогового JSON в Git', () => {
    const root = dir();
    execFileSync('git', ['init', '-q'], { cwd: root });
    file(root, '.gitignore', 'philosophy-represenation/\r\n*.json\r\n');
    file(root, '.env', 'APP=private\nCOGNIDOC_MODEL=other');
    file(root, '.env.cognidoc', '# note\nCOGNIDOC_MODEL=chat # old\nOTHER=1\n');
    file(root, 'package.json', '{"name":"demo","scripts":{"dev":"vite"}}');
    const values = {
      COGNIDOC_MODEL: 'chat',
      COGNIDOC_DATABASE_URL: 'postgresql://alpha:p%23ss@localhost:5555/cognidoc',
    };
    const plan = planFiles(root, values);
    expect(existsSync(join(root, 'cognidoc.config.mts'))).toBe(false);
    applyFiles([plan]);
    expect(readProjectEnv(root, {})).toMatchObject({ ...values, OTHER: '1', APP: 'private' });
    expect(readFileSync(join(root, '.env'), 'utf8')).toBe('APP=private\nCOGNIDOC_MODEL=other');
    expect(readFileSync(join(root, '.env.cognidoc'), 'utf8')).toContain('# old');
    expect(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts).toMatchObject({
      dev: 'vite',
      'cognidoc:generate-jsdoc': 'cognidoc-gen generate --dir . --mode fast',
      'cognidoc:serve': 'cognidoc-serve',
    });
    expect(planFiles(root, values).changes).toEqual([]);
    const ignored = (path: string) =>
      spawnSync('git', ['check-ignore', '--no-index', path], { cwd: root }).status === 0;
    expect(ignored('.cognidoc/cache/data.bin')).toBe(true);
    expect(ignored('.env.cognidoc')).toBe(true);
    expect(ignored('philosophy-represenation/test.html')).toBe(true);
    expect(ignored('philosophy-represenation/documentation.json')).toBe(false);
  });
  it('не записывает секреты в индексируемый env', () => {
    const root = dir();
    execFileSync('git', ['init', '-q'], { cwd: root });
    file(root, '.env.cognidoc');
    execFileSync('git', ['add', '.env.cognidoc'], { cwd: root });
    expect(() => planFiles(root, {})).toThrow('Git уже отслеживает');
  });
  it('показывает конфликты и прекращает запись при изменении файла после предпросмотра', () => {
    const root = dir();
    file(root, 'cognidoc.config.ts', 'custom');
    file(root, 'package.json', '{"scripts":{"cognidoc:serve":"mine"}}');
    const plan = planFiles(root, {});
    expect(plan.changes.filter((c) => c.conflict).map((c) => basename(c.path))).toEqual([
      'package.json',
      'cognidoc.config.ts',
    ]);
    file(root, 'package.json', '{"version":"2.0.0"}');
    expect(() => applyFiles([plan])).toThrow('изменился');
    expect(existsSync(join(root, '.gitignore'))).toBe(false);
    expect(() => mergeEnv('COGNIDOC_A=1\nCOGNIDOC_A=2', { COGNIDOC_A: 'x' })).toThrow(
      'Повторяется',
    );
  });
  it('раздаёт отдельные порты центру и API участников, пропускает занятые и сохраняет старые при добавлении', async () => {
    const root = dir();
    file(root, 'b/pom.xml');
    file(root, 'c/pyproject.toml');
    const first = await selection(root);
    const targets = await addresses(first, [3031, 5849]);
    expect(targets.map((t) => [t.web, t.port])).toEqual([
      [5830, 5831],
      [undefined, 5833],
      [undefined, 5834],
    ]);
    const center = first.center!;
    applyFiles([
      planFiles(
        center,
        { COGNIDOC_WEB_PORT: '5830', COGNIDOC_RAG_PORT: '5831' },
        targets[0]!.workspace,
      ),
    ]);
    expect(readWorkspace(center)).toEqual(targets[0]!.workspace);
    file(root, 'a/package.json', '{}');
    const added = await addresses(await selection(center), [3031, 5849]);
    expect(added.find((t) => t.galaxyName === 'b')!.port).toBe(5833);
    expect(added.find((t) => t.galaxyName === 'a')!.port).toBe(5835);
  });
  it('не создаёт центр для одиночных сервисов, каждый получает свой веб-порт', async () => {
    const root = dir();
    file(root, 'a/pom.xml');
    file(root, 'b/pyproject.toml');
    answer.choose.mockImplementation((q: string) =>
      q.startsWith('Как объединить') ? 'single' : undefined,
    );
    const targets = await addresses(await selection(root), [3031, 5849]);
    expect(targets.map((t) => [t.web, t.port])).toEqual([
      [5830, 5831],
      [5833, 5834],
    ]);
    expect(targets[0]!.workspace).toBeUndefined();
  });
  it('при исправной инфраструктуре предлагает повторное использование, уважает отказ от платной проверки и бюджет 32K', async () => {
    const config = await services(
      { COGNIDOC_DATABASE_URL: 'postgresql://localhost/app', COGNIDOC_CONTEXT_TOKENS: '32768' },
      dir(),
      false,
    );
    expect(config.gatewayAction).toBe('use');
    expect(config.databaseAction).toBe('use');
    expect(config.values.COGNIDOC_MAX_TOKENS).toBe('32768');
    expect(config.values.COGNIDOC_MAX_OUTPUT_TOKENS).toBe('8192');
    expect(probeGateway).toHaveBeenCalledOnce();
    expect(probeGateway).toHaveBeenCalledWith(expect.anything(), false);
  });
  it('для чистой БД обходит сохранённый том и выключенный контейнер даже при свободных портах', async () => {
    vi.mocked(dockerAvailable).mockResolvedValueOnce(true);
    const plan = await services({}, dir(), false);
    expect(plan.databaseAction).toBe('create');
    expect(new URL(plan.database).port).toBe('5851');
    expect(databaseResources).toHaveBeenCalledWith(5849);
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining('cognidoc-postgres-5849-data'));
  });
  it('для восстановления тома предлагает прежний URL и не создаёт пароль', async () => {
    const previous = 'postgresql://postgres:saved@127.0.0.1:5849/cognidoc';
    vi.mocked(dockerAvailable).mockResolvedValueOnce(true);
    vi.mocked(probeDatabase).mockResolvedValueOnce({
      ok: false,
      reachable: false,
      message: 'offline',
    });
    answer.choose.mockImplementation((q: string) =>
      q.startsWith('Поднять PostgreSQL') ? 'restore' : undefined,
    );
    const plan = await services({ COGNIDOC_DATABASE_URL: previous }, dir(), false);
    expect(plan.databaseAction).toBe('restore');
    expect(plan.database).toBe(previous);
    expect(secret).not.toHaveBeenCalled();
  });
  it('предлагает полный путь Chat Completions и не пытается сохранить пустой ключ', async () => {
    const root = dir();
    file(root, '.cognidoc-gateway');
    file(root, '.env', 'GATEWAY_API_KEY=\nGATEWAY_UPSTREAM_URL=https://provider.test/api/v1/\n');
    answer.choose.mockImplementation((q: string) =>
      q.startsWith('Как подключить') ? 'create' : undefined,
    );
    const plan = await services(
      { COGNIDOC_DATABASE_URL: 'postgresql://localhost/app' },
      root,
      false,
    );
    expect(plan.gateway.upstream).toBe('https://provider.test/api/v1/chat/completions');
    expect(secret).toHaveBeenCalledOnce();
    expect(plan.gateway.key).toBe('test-only');
    expect(
      gatewayReport({ ok: false, reachable: true, complete: false, message: '/complete HTTP 404' }),
    ).toContain('/v1/chat/completions');
  });
  it('перед перенастройкой работающего шлюза просит остановить его из той же папки', async () => {
    const root = dir();
    file(root, '.cognidoc-gateway');
    file(root, '.env', 'GATEWAY_PORT=3032');
    vi.mocked(runningGatewayPort).mockResolvedValueOnce(3031).mockResolvedValueOnce(3031);
    answer.choose.mockImplementation((q: string) =>
      q.startsWith('Как подключить') ? 'create' : undefined,
    );
    await expect(services({}, root, false)).rejects.toThrow('После остановки');
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('npm run stop'));
    expect(secret).not.toHaveBeenCalled();
  });
});
