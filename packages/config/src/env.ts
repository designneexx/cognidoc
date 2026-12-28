import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse } from 'dotenv';

function entries(dir: string, file: string) {
  try {
    return parse(readFileSync(resolve(dir, file)));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
}

/** Изолированный снимок для мастера и диагностики. Не исполняет конфиг,
 * не меняет process.env и не ищет файлы окружения в соседних каталогах. */
export function readProjectEnv(
  dir: string,
  inherited: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return { ...entries(dir, '.env'), ...entries(dir, '.env.cognidoc'), ...inherited };
}

/** Только для точки входа, обслуживающей один корень за время жизни процесса. */
export function loadProjectEnv(dir: string): void {
  for (const [key, value] of Object.entries(readProjectEnv(dir, {}))) {
    if (process.env[key] === undefined && value !== undefined) process.env[key] = value;
  }
}
