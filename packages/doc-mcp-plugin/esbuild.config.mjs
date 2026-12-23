import { execSync } from 'child_process';
import { cpSync, mkdirSync } from 'node:fs';
import * as esbuild from 'esbuild';
import { cjsInterop } from '../../scripts/esbuild-cjs-interop.mjs';

execSync(
  'npx tsc -p tsconfig.build.json --emitDeclarationOnly && npx tsc-alias -p tsconfig.build.json',
  {
    stdio: 'inherit',
  },
);

await esbuild.build({
  entryPoints: ['src/index.ts', 'src/bin.ts'],
  // Загрузчик TypeScript-конфигов разрешает нативный esbuild из своего пакета.
  external: ['@cognidoc/config'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node12',
  outdir: 'dist',
  outExtension: { '.js': '.cjs' },
  tsconfig: 'tsconfig.json',
  ...cjsInterop,
});

/**
 * Индекс из `@cognidoc/rag` инлайнится в бандл, а миграции он ищет рядом с
 * `__dirname` — то есть в `dist`. Без копии первое же обращение к базе падало
 * бы с «ENOENT ... migrations».
 */
mkdirSync('dist/migrations', { recursive: true });
cpSync('../rag/src/index-store/migrations', 'dist/migrations', { recursive: true });
