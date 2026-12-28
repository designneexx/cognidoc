import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { runningGatewayPort, setupGateway, startGateway } from '../setup/infraGateway';
import { isPortFree } from '../setup/infraNetwork';

const template = fileURLToPath(new URL('../../../../integrations/chat-gateway', import.meta.url));

async function freePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  await new Promise<void>((done) => server.close(() => done()));
  if (!address || typeof address === 'string') throw Error('Не получен порт шлюза');
  return address.port;
}

it('защищает .env работающего шлюза при выборе другого порта в той же папке', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cognidoc-gw-'));
  const dir = join(root, 'gateway');
  const env = join(dir, '.env');
  const stop = () =>
    execFileSync(process.execPath, ['server.mjs', '--stop'], {
      cwd: dir,
      windowsHide: true,
      timeout: 10_000,
    });
  try {
    expect(await runningGatewayPort(dir)).toBeUndefined();
    const first = await freePort();
    const config = {
      url: 'http://127.0.0.1:' + first,
      model: 'test-chat',
      upstream: 'http://127.0.0.1:1/v1/chat/completions',
    };
    await setupGateway(dir, template, config);
    expect(await runningGatewayPort(dir)).toBe(first);
    await startGateway(dir);
    const original = readFileSync(env, 'utf8');
    const second = await freePort();
    const changed = { ...config, url: 'http://127.0.0.1:' + second };
    await expect(setupGateway(dir, template, changed)).rejects.toThrow(
      new RegExp(first + '.*npm run stop'),
    );
    expect(readFileSync(env, 'utf8')).toBe(original);
    // Исходный сценарий обновления из старой версии: файл уже перезаписан.
    writeFileSync(env, original.replace('GATEWAY_PORT=' + first, 'GATEWAY_PORT=' + second));
    await expect(startGateway(dir)).rejects.toThrow(dir);
    expect(await runningGatewayPort(dir)).toBe(first);
    expect(await isPortFree(second)).toBe(true);
    stop();
    expect(await runningGatewayPort(dir)).toBeUndefined();
    expect(await isPortFree(first)).toBe(true);
    await setupGateway(dir, template, changed);
    expect(await runningGatewayPort(dir)).toBe(second);
  } finally {
    if (existsSync(join(dir, 'server.mjs'))) stop();
    rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  }
}, 30_000);
