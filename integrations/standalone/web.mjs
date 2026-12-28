#!/usr/bin/env node
import console from 'node:console';
import process from 'node:process';
import { loadProjectEnv } from '@cognidoc/config';

// В автономном пакете те же порты, что у cognidoc-serve. Отдельная
// сборка @cognidoc/web-docs не зависит от загрузчика конфигурации.
async function main() {
  if (!process.argv.includes('--help')) loadProjectEnv(process.cwd());
  await import('../../packages/web-docs/bin/cognidoc-web.mjs');
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
