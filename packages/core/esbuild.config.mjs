import { execSync } from 'child_process';
import * as esbuild from 'esbuild';
import { cjsInterop } from '../../scripts/esbuild-cjs-interop.mjs';

const options = {
  entryPoints: ['src/index.ts'],
  bundle: true,
  platform: 'node',
  outdir: 'dist',
  tsconfig: 'tsconfig.json',
  minify: true,
  /**
   * Грамматики Tree-sitter — нативные модули (`.node`) с прекомпилированными
   * сборками под платформу. В бандл их включать нельзя: двоичный файл не
   * собирается обратно, а путь к нему зависит от машины. Поэтому пакеты
   * остаются внешними и разрешаются из node_modules при запуске — ровно так,
   * как их и ставит npm.
   */
  external: ['tree-sitter', 'tree-sitter-*', 'web-tree-sitter'],
  ...cjsInterop,
  plugins: [
    {
      name: 'TypeScriptDeclarationsPlugin',
      setup(build) {
        console.log('Generating TypeScript declarations...');
        build.onEnd((result) => {
          if (result.errors.length > 0) return;
          execSync('tsc && tsc-alias');
          console.log('TypeScript declarations generated successfully.');
        });
      },
    },
  ],
};

if (process.argv.includes('--watch')) {
  const context = await esbuild.context(options);
  await context.watch();
} else {
  await esbuild.build(options);
}
