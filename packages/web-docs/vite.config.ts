import react from '@vitejs/plugin-react';
import { dirname, resolve } from 'pathe';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const packageDir = dirname(fileURLToPath(import.meta.url));

/**
 * Корень монорепозитория: представление лежит рядом с packages, а не внутри
 * пакета, поэтому dev-серверу нужно явное разрешение читать выше своего корня.
 */
const repoRoot = resolve(packageDir, '../..');

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5001,
    host: '127.0.0.1', // Принудительно используем IPv4
    open: true,
    fs: { allow: [repoRoot] },
    // Прокси вместо CORS: для браузера фронт и сервис ответов — один origin.
    proxy: { '/api': { target: 'http://localhost:4455', changeOrigin: true } },
  },
});
