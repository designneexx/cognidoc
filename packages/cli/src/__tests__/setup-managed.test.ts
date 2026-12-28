import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { startDatabase } from '../setup/infraDatabase';
import { startGateway } from '../setup/infraGateway';
import { isPortFree } from '../setup/infraNetwork';
import { rememberServices, resumeServices } from '../setup/managed';

const state = vi.hoisted(() => ({ home: '' }));
vi.mock('node:os', async (original) => ({
  ...(await original<typeof import('node:os')>()),
  homedir: () => state.home,
}));
vi.mock('../setup/infraDatabase', () => ({ startDatabase: vi.fn() }));
vi.mock('../setup/infraGateway', () => ({ startGateway: vi.fn() }));
vi.mock('../setup/infraNetwork', async (original) => ({
  ...(await original<typeof import('../setup/infraNetwork')>()),
  isPortFree: vi.fn(async () => true),
}));

afterEach(() => {
  if (state.home) rmSync(state.home, { recursive: true, force: true });
  state.home = '';
  vi.clearAllMocks();
});

it('восстанавливает инфраструктуру только для согласованных каталогов и не хранит пароли', async () => {
  const root = (state.home = mkdtempSync(join(tmpdir(), 'cognidoc-managed-')));
  const gw = join(root, 'cognidoc-gateway');
  const member = join(root, 'member');
  mkdirSync(gw);
  mkdirSync(member);
  writeFileSync(join(root, 'cognidoc.workspace.json'), '{}');
  for (const file of ['server.mjs', 'config.mjs', 'upstream.mjs', 'sse.mjs', 'gateway.mjs', '.env'])
    writeFileSync(join(gw, file), 'sample-key');
  const origin = 'http://127.0.0.1:3031';
  const db = 'postgresql://demo:sample-password@127.0.0.1:5849/demo';
  const env = { COGNIDOC_DATABASE_URL: db, COGNIDOC_GATEWAY_URL: origin };
  rememberServices([root], origin, db, gw, true);
  const folder = join(root, '.cognidoc/services');
  expect(readFileSync(join(folder, readdirSync(folder)[0]!), 'utf8')).not.toMatch(
    /sample-password|sample-key/,
  );
  await resumeServices(member, env);
  expect(startGateway).not.toHaveBeenCalled();
  expect(startDatabase).not.toHaveBeenCalled();
  rememberServices([root, member], origin, db);
  await resumeServices(member, env);
  expect(startGateway).toHaveBeenCalledWith(gw);
  expect(startDatabase).toHaveBeenCalledWith(db, false);
  vi.mocked(isPortFree).mockResolvedValue(false);
  await resumeServices(root, env);
  expect(startGateway).toHaveBeenCalledOnce();
  expect(startDatabase).toHaveBeenCalledOnce();
  vi.mocked(isPortFree).mockResolvedValue(true);
  writeFileSync(join(gw, 'upstream.mjs'), 'changed');
  await expect(resumeServices(root, env)).rejects.toThrow('настройки шлюза изменились');
  expect(startGateway).toHaveBeenCalledOnce();
});
