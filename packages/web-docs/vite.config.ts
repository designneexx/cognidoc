import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { dirname, resolve } from 'pathe';
import { defineConfig, loadEnv } from 'vite';
import { devPorts } from './dev/ports';
import { ragProxy } from './dev/ragProxy';

const packageDir = dirname(fileURLToPath(import.meta.url));

/**
 * Корень монорепозитория: представление лежит рядом с packages, а не внутри
 * пакета, поэтому dev-серверу нужно явное разрешение читать выше своего корня.
 */
const repoRoot = resolve(packageDir, '../..');

export default defineConfig(({ command, mode }) => {
  if (command !== 'serve') return { plugins: [react()] };
  const { web, target } = devPorts(
    repoRoot,
    loadEnv(mode, packageDir, 'VITE_RAG_URL').VITE_RAG_URL,
  );
  return {
    plugins: [react(), ragProxy(target)],
    server: {
      port: web,
      host: '127.0.0.1',
      open: true,
      fs: { allow: [repoRoot] },
    },
  };
});
