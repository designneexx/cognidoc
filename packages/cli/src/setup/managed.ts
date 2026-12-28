import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { startDatabase } from './infraDatabase';
import { startGateway } from './infraGateway';
import { gatewayOrigin, isPortFree } from './infraNetwork';

// Решение о запуске хранится вне репозитория. Скопированная конфигурация
// с чужой машины не даёт согласия на выполнение кода шлюза.
type Allowed = { gateway?: { dir: string; origin: string; digest: string }; postgres?: string };
function location(root: string) {
  const id = createHash('sha256').update(realpathSync(root)).digest('hex');
  return join(homedir(), '.cognidoc', 'services', id + '.json');
}
function settings(file: string): Allowed {
  if (!existsSync(file)) return {};
  return JSON.parse(readFileSync(file, 'utf8'));
}
function signature(dir: string) {
  const hash = createHash('sha256');
  for (const file of [
    'server.mjs',
    'config.mjs',
    'gateway.mjs',
    'upstream.mjs',
    'sse.mjs',
    '.env',
  ]) {
    hash.update(file).update(readFileSync(join(dir, file)));
  }
  return hash.digest('hex');
}
function databaseHost(input: string | undefined) {
  if (!input) return;
  const url = new URL(input);
  if (['localhost', '127.0.0.1'].includes(url.hostname)) return url.port || '5432';
}
export function rememberServices(
  roots: string[],
  origin: string,
  database: string,
  gatewayDir?: string,
  postgres = false,
): void {
  const gateway = gatewayDir
    ? { dir: realpathSync(gatewayDir), origin, digest: signature(gatewayDir) }
    : undefined;
  const center =
    roots.length && existsSync(join(roots[0]!, 'cognidoc.workspace.json'))
      ? settings(location(roots[0]!))
      : undefined;
  for (const root of roots) {
    const file = location(root);
    const old = center ?? settings(file);
    const next: Allowed = {
      gateway: gateway ?? (old.gateway?.origin === origin ? old.gateway : undefined),
      postgres:
        postgres || old.postgres === databaseHost(database) ? databaseHost(database) : undefined,
    };
    if (!next.gateway && !next.postgres && !existsSync(file)) continue;
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify(next), { mode: 0o600 });
  }
}

/** Поднимаем только ранее одобренные, остановленные сервисы. Не ставим
 * пакеты и не создаём контейнеры, не отправляем запросы к модели. */
export async function resumeServices(root: string, env: NodeJS.ProcessEnv): Promise<void> {
  const { gateway, postgres } = settings(location(root));
  const url = env.COGNIDOC_DATABASE_URL;
  if (postgres && url && databaseHost(url) === postgres && (await isPortFree(Number(postgres)))) {
    console.log('Запускаю настроенный контейнер PostgreSQL · ' + postgres);
    await startDatabase(url, /^(1|true)$/i.test(env.COGNIDOC_EMBEDDINGS ?? ''));
  }
  if (
    gateway &&
    gateway.origin === env.COGNIDOC_GATEWAY_URL &&
    (await isPortFree(Number(gatewayOrigin(gateway.origin).port || 80)))
  ) {
    if (!existsSync(gateway.dir) || signature(gateway.dir) !== gateway.digest)
      throw Error(
        'Папка или настройки шлюза изменились. Проверьте ' +
          gateway.dir +
          ' и запустите npm run serve либо повторите init.',
      );
    console.log('Запускаю настроенный шлюз · ' + gateway.origin);
    await startGateway(gateway.dir);
  }
}
