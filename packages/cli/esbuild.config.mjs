import * as esbuild from 'esbuild';

const options = {
  entryPoints: ['src/index.ts'],
  bundle: true,
  platform: 'node',
  outdir: 'dist',
  tsconfig: 'tsconfig.json',
  external: [
    'esbuild',
    '@cognidoc/core',
    '@cognidoc/cli',
    '@cognidoc/rag',
    '@cognidoc/config',
    '@cognidoc/contracts',
  ],
};

if (process.argv.includes('--watch')) {
  const context = await esbuild.context(options);
  await context.watch();
} else {
  await esbuild.build(options);
}
