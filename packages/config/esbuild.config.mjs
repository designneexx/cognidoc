import { execSync } from 'child_process';
import * as esbuild from 'esbuild';
import { cjsInterop } from '../../scripts/esbuild-cjs-interop.mjs';

execSync(
  'npx tsc -p tsconfig.build.json --emitDeclarationOnly && npx tsc-alias -p tsconfig.build.json',
  {
    stdio: 'inherit',
  },
);

await esbuild.build({
  entryPoints: ['src/index.ts'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node12',
  outdir: 'dist',
  outExtension: { '.js': '.cjs' },
  tsconfig: 'tsconfig.json',
  external: ['esbuild'],
  ...cjsInterop,
});
