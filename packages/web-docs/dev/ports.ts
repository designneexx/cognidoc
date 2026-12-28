import { resolve } from 'node:path';
import { readProjectEnv } from '../../config/src/env';
import { findProjectRoot } from '../../rag/src/root';

function port(env: NodeJS.ProcessEnv, key: string, fallback: number) {
  const value = Number(env[key]?.trim() || fallback);
  if (!Number.isInteger(value) || value < 1 || value > 65535)
    throw new Error('Проверьте ' + key + '. Допустимы порты от 1 до 65535.');
  return value;
}

/** Запущенный через npm workspace RAG разрешает относительные пути из packages/rag.
 * Из окружения проекта берём только порты. Адрес стороннего прокси задаёт сам Vite. */
export function devPorts(repoRoot: string, viteRagUrl?: string, inherited = process.env) {
  const ragDir = resolve(repoRoot, 'packages/rag');
  const project = inherited.COGNIDOC_PROJECT_DIR?.trim();
  const env = readProjectEnv(
    project ? resolve(ragDir, project) : findProjectRoot(ragDir),
    inherited,
  );
  return {
    web: port(env, 'COGNIDOC_WEB_PORT', 5001),
    target: viteRagUrl?.trim() || 'http://127.0.0.1:' + port(env, 'COGNIDOC_RAG_PORT', 4455),
  };
}
