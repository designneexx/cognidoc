import * as esbuild from 'esbuild';

await esbuild.build({
  entryPoints: ['C:/Temp/esb-test/entry.js'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node12',
  outfile: 'C:/Temp/esb-test/out.cjs',
  define: { 'import.meta.url': 'importMetaUrl' },
  banner: { js: 'const importMetaUrl = require("url").pathToFileURL(__filename).href;' },
  logLevel: 'info',
});
