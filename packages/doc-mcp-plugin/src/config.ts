import { resolve } from 'pathe';

/**
 * Корень и транспорт задаёт клиент MCP. Для прямого доступа к PostgreSQL
 * провайдер затем загружает .env и настройки индекса выбранного проекта.
 */
export type DocMcpConfig = {
  /** Корень разбираемого проекта: от него считаются относительные пути. */
  projectDir: string;
  /** Сколько миллисекунд доверять индексу, прежде чем сверить поколение в базе. */
  cacheTtlMs: number;
  /** Явное подключение к уже запущенной Вики этого проекта. */
  ragUrl?: string;
  /** Проект для планов при подключении к центральному серверу вселенной. */
  worldGalaxy?: string;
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
  // npm run serve --workspace меняет cwd на каталог пакета. У клиента,
  // запущенного из другого npm-скрипта, INIT_CWD может относиться к иному проекту.
  const workspace =
    env('npm_package_name') === '@cognidoc/doc-mcp' && env('npm_lifecycle_event') === 'serve';
  const projectDir = resolve(
    env('COGNIDOC_PROJECT_DIR') ?? (workspace ? env('INIT_CWD') : undefined) ?? process.cwd(),
  );

  const ragUrl = env('COGNIDOC_RAG_URL');
  const worldGalaxy = env('COGNIDOC_WORLD_GALAXY') ?? env('COGNIDOC_WORLD_PROJECT');
  if (worldGalaxy && !ragUrl)
    throw new Error('Для COGNIDOC_WORLD_GALAXY укажите COGNIDOC_RAG_URL центрального сервера.');
  return {
    projectDir,
    cacheTtlMs: intEnv('COGNIDOC_CACHE_TTL_MS', DEFAULT_TTL_MS),
    ...(ragUrl ? { ragUrl } : {}),
    ...(worldGalaxy ? { worldGalaxy } : {}),
  };
}
