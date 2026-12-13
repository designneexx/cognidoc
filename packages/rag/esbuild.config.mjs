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
  entryPoints: ['src/index.ts', 'src/bin.ts', 'src/index-store/index.ts'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node12',
  outdir: 'dist',
  outExtension: { '.js': '.cjs' },
  tsconfig: 'tsconfig.json',
  external: ['esbuild', '@cognidoc/core'],
  ...cjsInterop,
});

/**
 * Миграции ищутся от `__dirname` бандла, а бандлов с индексом два:
 * `dist/index.cjs` и `dist/bin.cjs` инлайнят индекс целиком, а
 * `dist/index-store/index.cjs` — только его. Поэтому каталог кладётся рядом с
 * каждым: иначе первый же порт падал с «ENOENT ... dist/migrations».
 */
const MIGRATIONS = 'src/index-store/migrations';

for (const target of ['dist/migrations', 'dist/index-store/migrations']) {
  mkdirSync(target, { recursive: true });
  cpSync(MIGRATIONS, target, { recursive: true });
}
