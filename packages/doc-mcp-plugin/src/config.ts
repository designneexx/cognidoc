import { resolve } from 'pathe';

/**
 * Настройки сервера читаются из окружения, а не из файла в пакете.
 *
 * Плагин ставится один раз и работает в разных репозиториях: путь к корню
 * проекта и к документации не могут быть зашиты, иначе копия сервера
 * понадобится на каждый проект.
 */
export type DocMcpConfig = {
  /** Корень разбираемого проекта: от него считаются относительные пути. */
  projectDir: string;
  /** Путь к `documentation.json`. */
  docPath: string;
  /** Сколько миллисекунд доверять индексу, прежде чем проверить файл. */
  cacheTtlMs: number;
};

const DEFAULT_DOC = 'philosophy-represenation/documentation.json';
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
  const docPath = resolve(projectDir, env('COGNIDOC_DOC_PATH') ?? DEFAULT_DOC);

  return { projectDir, docPath, cacheTtlMs: intEnv('COGNIDOC_CACHE_TTL_MS', DEFAULT_TTL_MS) };
}
