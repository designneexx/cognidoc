import { resolve } from 'pathe';

/**
 * Настройки сервера читаются из окружения, а не из файла в пакете.
 *
 * Плагин ставится один раз и работает в разных репозиториях: путь к корню
 * проекта не может быть зашит, иначе копия сервера понадобится на каждый
 * проект. Документация берётся из PostgreSQL — адрес базы и проект задаются
 * переменными `COGNIDOC_DATABASE_URL` и `COGNIDOC_PROJECT_ID`.
 */
export type DocMcpConfig = {
  /** Корень разбираемого проекта: от него считаются относительные пути. */
  projectDir: string;
  /** Сколько миллисекунд доверять индексу, прежде чем сверить поколение в базе. */
  cacheTtlMs: number;
};

const DEFAULT_TTL_MS = 30_000;

function env(name: string): string | undefined {
  const value = process.env[name];

  return value && value.trim() ? value.trim() : undefined;
}

function intEnv(name: string, fallback: number): number {
  const parsed = Number.parseInt(env(name) ?? '', 10);

  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

export function loadConfig(): DocMcpConfig {
  const projectDir = resolve(env('COGNIDOC_PROJECT_DIR') ?? process.cwd());

  return { projectDir, cacheTtlMs: intEnv('COGNIDOC_CACHE_TTL_MS', DEFAULT_TTL_MS) };
}
