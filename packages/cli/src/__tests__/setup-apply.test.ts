import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { applySetup } from '../setup/init';
import { yes } from '../setup/prompts';
import { provision, type Services } from '../setup/services';

const state = vi.hoisted(() => ({ home: '' }));
vi.mock('node:os', async (original) => ({
  ...(await original<typeof import('node:os')>()),
  homedir: () => state.home,
}));
vi.mock('../setup/services', () => ({ provision: vi.fn() }));
vi.mock('../setup/prompts', () => ({ log: { warn: vi.fn(), info: vi.fn() }, yes: vi.fn() }));

afterEach(() => {
  if (state.home) rmSync(state.home, { recursive: true, force: true });
  state.home = '';
  vi.resetAllMocks();
});

function prepare() {
  const dir = (state.home = mkdtempSync(join(tmpdir(), 'cognidoc-setup-')));
  const path = join(dir, '.env.cognidoc');
  const before = 'COGNIDOC_DATABASE_URL=previous\n';
  const database = 'postgresql://postgres:test-only@127.0.0.1:5850/cognidoc';
  const after = 'COGNIDOC_DATABASE_URL=' + database + '\n';
  writeFileSync(path, before);
  const services: Services = {
    gateway: { url: 'http://127.0.0.1:3032', model: 'test' },
    gatewayDir: dir,
    database,
    databaseAction: 'create',
    gatewayAction: 'create',
    verified: true,
    live: false,
    values: {},
  };
  const plans = [
    {
      dir,
      changes: [{ path, before, after }],
      manager: 'npm' as const,
      install: false,
      values: {},
    },
  ];
  const pending = () => readdirSync(join(dir, '.cognidoc')).filter((f) => f.endsWith('.env'));
  return { path, plans, services, pending, before, after };
}

it('сохраняет активный URL при сбое и оставляет реквизиты новой БД для восстановления', async () => {
  const { plans, services, path, pending, before } = prepare();
  vi.mocked(provision).mockResolvedValue(false);
  vi.mocked(yes).mockResolvedValue(false);
  expect(await applySetup(plans, services)).toBeUndefined();
  expect(yes).toHaveBeenCalledWith(expect.stringContaining('непроверенные'), false);
  expect(readFileSync(path, 'utf8')).toBe(before);
  expect(pending()).toHaveLength(1);
  expect(readFileSync(join(state.home, '.cognidoc', pending()[0]!), 'utf8')).toContain(
    services.database,
  );
});
it('меняет URL только после успешной проверки и удаляет временную копию', async () => {
  const { plans, services, path, pending, before, after } = prepare();
  vi.mocked(provision).mockImplementation(async () => {
    expect(readFileSync(path, 'utf8')).toBe(before);
    expect(pending()).toHaveLength(1);
    return true;
  });
  expect(await applySetup(plans, services)).toBe(true);
  expect(readFileSync(path, 'utf8')).toBe(after);
  expect(pending()).toHaveLength(0);
});
