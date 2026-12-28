import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type RequestListener, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  dockerAvailable,
  isPortFree,
  probeDatabase,
  probeGateway,
  setupDatabase,
  setupGateway,
  startDatabase,
  startGateway,
} from '../setup/infra';
import { databaseResources, restoreDatabase } from '../setup/infraDatabase';
import * as network from '../setup/infraNetwork';

const template = fileURLToPath(new URL('../../../../integrations/chat-gateway', import.meta.url));
const servers: Server[] = [];

async function listen(handler?: RequestListener) {
  const server = createServer(handler);
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Нет порта');
  if (!handler) await new Promise<void>((ready) => server.close(() => ready()));
  return address.port;
}

afterEach(() => {
  for (const server of servers.splice(0)) {
    if (server.listening) server.close();
    server.closeAllConnections();
  }
  vi.unstubAllEnvs();
});

describe('Шлюз init и doctor', () => {
  it('поднимает автономную копию, проверяет протокол и не подхватывает ключи из окружения приложения', async () => {
    const calls: string[] = [];
    const port = await listen(async (req, res) => {
      const body = [];
      for await (const chunk of req) body.push(chunk);
      const request = JSON.parse(Buffer.concat(body).toString('utf8'));
      calls.push(req.url + ' ' + req.headers.authorization);
      if (req.url === '/vectors')
        return res.end(
          JSON.stringify({
            model: request.model,
            data: [{ index: 0, embedding: [0.1, 0.2] }],
          }),
        );
      if (request.max_tokens !== 4 || request.messages[0].content !== 'Reply OK') {
        res.writeHead(400);
        return res.end();
      }
      res.write('data: {"choices":[{"delta":');
      res.end('{"content":"Да"}}]}\r\n\r\ndata: [DONE]\n\n');
    });
    const upstream = 'http://127.0.0.1:' + port;
    const gatewayPort = await listen();
    expect(await isPortFree(port)).toBe(false);
    expect(await isPortFree(gatewayPort)).toBe(true);
    const options = {
      url: 'http://localhost:' + gatewayPort,
      model: 'test-chat',
      upstream: upstream + '/model',
      key: 'secret',
      maxOutputTokens: 4,
      embeddingUrl: upstream + '/vectors',
      embedding: { model: 'test-embed', dimensions: 2 },
    };
    const dir = mkdtempSync(join(tmpdir(), 'cognidoc-test-gateway-'));
    const stop = () =>
      execFileSync(process.execPath, ['server.mjs', '--stop'], {
        cwd: dir,
        windowsHide: true,
        timeout: 10000,
      });
    vi.stubEnv('GATEWAY_API_KEY', 'other');
    vi.stubEnv('GATEWAY_MODEL', 'other');
    try {
      await setupGateway(dir, template, options);
      await startGateway(dir);
      const health = await probeGateway(options, false);
      expect(health).toMatchObject({
        ok: true,
        model: 'test-chat',
        embeddingsConfigured: true,
        embeddingModel: 'test-embed',
        dimensions: 2,
        maxOutputTokens: 4,
      });
      expect(JSON.stringify(health)).not.toContain('secret');
      expect(calls).toEqual([]);
      expect(await probeGateway(options, true)).toMatchObject({
        ok: true,
        complete: true,
        stream: true,
        embedding: true,
      });
      expect(calls).toEqual([
        '/model Bearer secret',
        '/model Bearer secret',
        '/vectors Bearer secret',
      ]);
      stop();
      expect(await isPortFree(gatewayPort)).toBe(true);
      appendFileSync(join(dir, 'upstream.mjs'), '\n// custom\n');
      appendFileSync(join(dir, '.env'), '\n# custom\n');
      await setupGateway(dir, template, { ...options, key: undefined });
      expect(readFileSync(join(dir, 'upstream.mjs'), 'utf8')).toContain('// custom');
      const env = readFileSync(join(dir, '.env'), 'utf8');
      expect(env).toContain('# custom');
      expect(env).toContain('GATEWAY_API_KEY=secret');
      expect(readFileSync(join(dir, '.gitignore'), 'utf8')).toContain('/.env');
      expect(readFileSync(join(dir, 'gateway.log'), 'utf8')).not.toContain('secret');
      await expect(
        setupGateway(dir, template, {
          ...options,
          key: undefined,
          upstream: upstream + '/different',
        }),
      ).rejects.toThrow('ключ');
      expect(readFileSync(join(dir, '.env'), 'utf8')).toBe(env);
    } finally {
      try {
        stop();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }, 30_000);

  it.runIf(spawnSync('git', ['--version'], { windowsHide: true }).status === 0)(
    'не записывает ключ в уже отслеживаемое окружение',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'cognidoc-test-gateway-'));
      try {
        const env = Object.fromEntries(
          Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)),
        );
        const git = (...args: string[]) =>
          execFileSync('git', args, { cwd: dir, windowsHide: true, env, stdio: 'ignore' });
        git('init', '--quiet');
        appendFileSync(join(dir, '.env'), 'ORIGINAL=1\n');
        git('add', '--force', '--', '.env');
        await expect(
          setupGateway(dir, template, {
            url: 'http://127.0.0.1:' + (await listen()),
            model: 'test',
            key: 'private',
          }),
        ).rejects.toThrow('Git');
        expect(readFileSync(join(dir, '.env'), 'utf8')).toEqual('ORIGINAL=1\n');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it('оставляет шаблон и подсказку для ручного подключения', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cognidoc-test-gateway-'));
    try {
      await expect(
        setupGateway(dir, template, { url: 'http://127.0.0.1:' + (await listen()), model: 'q' }),
      ).rejects.toThrow('GATEWAY_UPSTREAM_URL');
      expect(readFileSync(join(dir, '.env'), 'utf8')).toContain('GATEWAY_MODEL=q');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('выявляет обрыв SSE и неверную размерность у совместимого сервера без /health', async () => {
    const port = await listen((req, res) => {
      if (req.url === '/health') return res.writeHead(404).end();
      if (req.url === '/stream')
        return res.end('data: {"choices":[{"delta":{"content":"OK"}}]}\n\n');
      if (req.url === '/v1/embeddings')
        return res.end('{"model":"e","data":[{"index":0,"embedding":[1]}]}');
      res.end('{"choices":[{"message":{"content":"ok"}}]}');
    });
    const status = await probeGateway(
      { url: 'http://localhost:' + port, model: 'x', embedding: { model: 'e', dimensions: 2 } },
      true,
    );
    expect(status).toMatchObject({
      ok: false,
      reachable: true,
      complete: true,
      stream: false,
      embedding: false,
    });
  });

  it('не следует редиректам и не выводит тело ошибки модели', async () => {
    const target = vi.fn();
    const second = await listen((_, res) => {
      target();
      res.end();
    });
    const port = await listen((req, res) => {
      if (req.url === '/complete') return res.writeHead(401).end('private');
      res.writeHead(307, { Location: 'http://127.0.0.1:' + second }).end();
    });
    const status = await probeGateway({ url: 'http://127.0.0.1:' + port, model: 'test' }, true);
    expect(status).toMatchObject({ ok: false, reachable: true, complete: false, stream: false });
    expect(status.message).toContain('401');
    expect(status.message).not.toContain('private');
    expect(target).not.toHaveBeenCalled();
  });
  it('не обращается к произвольному удалённому API из конфигурации', async () => {
    expect(await probeGateway({ url: 'https://example.test', model: 'test' }, true)).toMatchObject({
      ok: false,
      reachable: false,
    });
  });
});

describe('PostgreSQL init и doctor', () => {
  it.each([0, -1, 1.5, 65536])('отвергает недопустимый порт %s до запуска Docker', async (port) => {
    await expect(databaseResources(port)).rejects.toThrow('Порт PostgreSQL');
  });
  it('без подключения выдаёт безопасную подсказку', async () => {
    const url = 'postgresql://test:test-password@127.0.0.1:' + (await listen()) + '/test';
    const result = await probeDatabase(url, false);
    expect(result).toMatchObject({ ok: false, reachable: false });
    expect(result.message).not.toContain('test-password');
  });
  it.each([
    'postgresql://test:secret@remote.test/db',
    'postgresql://test:secret@127.0.0.1/db?host=remote.test',
  ])('запрещает удалённый адрес для Docker', async (url) => {
    await expect(setupDatabase(url)).rejects.toThrow('локальный URL');
    await expect(startDatabase(url)).rejects.toThrow('локальный URL');
  });
  it.runIf(process.env.COGNIDOC_TEST_INIT_DOCKER === '1')(
    'отличает новую БД от остановленного контейнера и сохранённого тома в Docker',
    async () => {
      expect(await dockerAvailable()).toBe(true);
      const port = await listen();
      const name = 'cognidoc-postgres-' + port;
      const docker = (...args: string[]) =>
        execFileSync('docker', args, { windowsHide: true, encoding: 'utf8' }).trim();
      const password = encodeURIComponent(randomBytes(15).toString('hex') + '@:!?');
      const url = 'postgresql://test:' + password + '@127.0.0.1:' + port + '/test';
      expect(docker('ps', '-a', '--filter', 'name=^/' + name + '$', '-q')).toBe('');
      expect(docker('volume', 'ls', '--filter', 'name=^' + name + '-data$', '-q')).toBe('');
      expect(await databaseResources(port)).toEqual({ container: false, volume: false });
      await expect(startDatabase(url)).rejects.toThrow('отсутствует');
      try {
        // К моменту выбора порта том отсутствовал, но другая установка
        // успела занять его между проверкой и docker create.
        const raceId = randomBytes(12).toString('hex');
        const race = vi.spyOn(network, 'isPortFree').mockImplementationOnce(async () => {
          docker(
            'volume',
            'create',
            '--label',
            'org.cognidoc.postgres-port=' + port,
            '--label',
            'race=' + raceId,
            name + '-data',
          );
          return true;
        });
        try {
          await expect(setupDatabase(url, true, true)).rejects.toThrow('изменился');
          expect(await databaseResources(port)).toEqual({ container: false, volume: true });
        } finally {
          race.mockRestore();
        }
        expect(docker('volume', 'inspect', '--format', '{{.Labels.race}}', name + '-data')).toBe(
          raceId,
        );
        docker('volume', 'rm', name + '-data');
        await setupDatabase(url, true, true);
        expect(await databaseResources(port)).toEqual({ container: true, volume: true });
        expect((await probeDatabase(url, true)).ok).toBe(true);
        const incorrect = url.replace(password, 'wrong');
        const wrong = await probeDatabase(incorrect, false);
        expect(wrong).toMatchObject({ ok: false, reachable: true, authFailed: true });
        expect(wrong.message).not.toContain('wrong');
        const first = docker('ps', '-a', '--filter', 'name=^/' + name + '$', '-q');
        await setupDatabase(url);
        docker('stop', name);
        expect(await databaseResources(port)).toEqual({ container: true, volume: true });
        await expect(setupDatabase(url, true, true)).rejects.toThrow('контейнер ' + name);
        expect(docker('ps', '--filter', 'name=^/' + name + '$', '-q')).toBe('');
        await startDatabase(url, false);
        expect((await probeDatabase(url, false)).ok).toBe(true);
        expect(docker('ps', '--filter', 'name=^/' + name + '$', '-q')).toBe(first);
        const query = (sql: string) =>
          docker('exec', name, 'psql', '-U', 'test', '-d', 'test', '-Atc', sql);
        query('CREATE TABLE persisted AS SELECT 42 AS value');
        docker('stop', name);
        docker('rm', name);
        expect(await databaseResources(port)).toEqual({ container: false, volume: true });
        await expect(setupDatabase(incorrect, false, true)).rejects.toThrow(
          'том ' + name + '-data',
        );
        expect(await databaseResources(port)).toEqual({ container: false, volume: true });
        await expect(restoreDatabase(incorrect, false)).rejects.toThrow('Том ' + name + '-data');
        await setupDatabase(url, false);
        expect(query('SELECT value FROM persisted')).toBe('42');
        await expect(startDatabase(url + '_missing', false)).rejects.toThrow(/не существует\.$/);
      } finally {
        if (
          docker(
            'ps',
            '-a',
            '--filter',
            'name=^/' + name + '$',
            '--filter',
            'label=org.cognidoc.postgres-port=' + port,
            '-q',
          )
        )
          docker('rm', '--force', name);
        if (
          docker(
            'volume',
            'ls',
            '--filter',
            'name=^' + name + '-data$',
            '--filter',
            'label=org.cognidoc.postgres-port=' + port,
            '-q',
          )
        )
          docker('volume', 'rm', name + '-data');
      }
    },
    120_000,
  );
});
