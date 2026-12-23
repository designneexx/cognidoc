import { execSync } from 'child_process';
import * as esbuild from 'esbuild';
import { cjsInterop } from '../../scripts/esbuild-cjs-interop.mjs';

execSync(
  'tsc -p tsconfig.build.json --emitDeclarationOnly && tsc-alias -p tsconfig.build.json',
  {
    stdio: 'inherit',
  },
);

await esbuild.build({
  entryPoints: ['src/index.ts', 'src/deep-node.ts'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node12',
  outdir: 'dist',
  tsconfig: 'tsconfig.json',
  ...cjsInterop,
});

// Браузеру для пересчёта оценки не нужны node:crypto и словари токенизатора.
await esbuild.build({
  entryPoints: ['src/deep-node.ts'],
  bundle: true,
  format: 'esm',
  target: 'es2022',
  outfile: 'dist/deep-node.mjs',
});
