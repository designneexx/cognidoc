// Сборка из исходников без ссылок на workspace, локальные .env и служебные каталоги.
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  readFileSync,
  readdirSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  writeFileSync,
  rmSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import { build } from 'esbuild';
import { cjsInterop } from './esbuild-cjs-interop.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
process.chdir(root);
const temporary = mkdtempSync(join(tmpdir(), 'cognidoc-pack-'));
const output = resolve(process.argv[2] || 'dist/release');
const requireCore = createRequire(resolve('packages/core/package.json'));
const json = (path) => JSON.parse(readFileSync(path, 'utf8'));
const copy = (from, to) => cpSync(from, join(temporary, to), { recursive: true });
const write = (path, data) => writeFileSync(join(temporary, path), data);
const manifest = {
  name: 'cognidoc',
  version: json('package.json').version + '-local.10',
  description: 'Cognidoc. Генератор, Вики, Планировщик, MCP и интерфейс Мировой вселенной',
  engines: { node: '>=19.9.0' },
  private: true,
  bin: {
    'cognidoc-gen': 'bin/gen.cjs',
    'cognidoc-rag': 'bin/rag.cjs',
    'cognidoc-web': 'bin/web.cjs',
    'cognidoc-serve': 'bin/serve.cjs',
    'cognidoc-doc-mcp': 'bin/mcp.cjs',
  },
  main: 'bin/config.cjs',
  types: 'index.d.ts',
  exports: { '.': { types: './index.d.ts', import: './index.mjs', require: './bin/config.cjs' } },
};
const workspace = Object.fromEntries(
  ['contracts', 'apply', 'config', 'core', 'rag'].map((name) => [
    '@cognidoc/' + name,
    resolve('packages/' + name + '/src/index.ts'),
  ]),
);
workspace['@cognidoc/rag/index-store'] = resolve('packages/rag/src/index-store/index.ts');
workspace['@cognidoc/contracts/deep-node'] = resolve('packages/contracts/src/deep-node.ts');

async function assemble() {
  write('package.json', JSON.stringify(manifest, null, 2) + '\n');
  mkdirSync(join(temporary, 'bin'));
  const result = await build({
    entryPoints: {
      gen: 'packages/cli/src/index.ts',
      web: 'integrations/standalone/web.mjs',
      rag: 'integrations/standalone/rag.mjs',
      mcp: 'packages/doc-mcp-plugin/src/bin.ts',
      config: 'integrations/standalone/index.ts',
      serve: 'integrations/standalone/start.mjs',
    },
    platform: 'node',
    bundle: true,
    format: 'cjs',
    target: 'node18',
    minify: true,
    outdir: join(temporary, 'bin'),
    outExtension: { '.js': '.cjs' },
    metafile: true,
    ...cjsInterop,
    define: { ...cjsInterop.define, __COGNIDOC_STANDALONE__: 'true' },
    plugins: [
      {
        name: 'runtime',
        setup(config) {
          config.onResolve({ filter: /^@cognidoc\// }, ({ path }) => {
            if (!workspace[path]) throw Error('Unknown workspace import ' + path);
            return { path: workspace[path] };
          });
          config.onResolve({ filter: /^tree-sitter$/ }, () => ({
            path: './native/tree-sitter/index.js',
            external: true,
          }));
          config.onResolve({ filter: /^esbuild$/ }, () => ({
            path: './config-compiler.cjs',
            external: true,
          }));
        },
      },
    ],
  });
  const inputs = Object.keys(result.metafile.inputs);
  const forbidden = inputs.filter((path) =>
    /(^|\/)(openai|@llamaindex\/openai|\.env)(\/|$)/.test(path),
  );
  if (forbidden.length) throw Error('Unexpected provider ' + forbidden.join(', '));
  // Лицензии транзитивных зависимостей, действительно попавших в JS.
  const licenses = new Set();
  for (const path of inputs) {
    let folder = dirname(resolve(path));
    while (folder.includes('node_modules') && !existsSync(join(folder, 'package.json')))
      folder = dirname(folder);
    if (!folder.includes('node_modules') || licenses.has(folder)) continue;
    licenses.add(folder);
    for (const file of readdirSync(folder).filter((name) =>
      /^(license|notice|copying)(\..*)?$/i.test(name),
    )) {
      copy(join(folder, file), join('licenses', folder.split('node_modules').at(-1), file));
    }
  }
  copy('packages/web-docs/dist', 'dist');
  copy('packages/web-docs/bin/cognidoc-web.mjs', 'bin/cognidoc-web.mjs');
  copy('packages/web-docs/bin/web-server.mjs', 'bin/web-server.mjs');
  copy('packages/rag/src/index-store/migrations', 'bin/migrations');
  copy('integrations/standalone/index.d.ts', 'index.d.ts');
  write(
    'index.mjs',
    "import api from './bin/config.cjs';\nexport const { createLocalLlm, createLocalConfig, defineConfig } = api;\n",
  );
  for (const file of readdirSync('packages/contracts/src').filter((file) => file.endsWith('.ts'))) {
    const declaration = file.replace(/\.ts$/, '.d.ts');
    copy('packages/contracts/dist/' + declaration, 'types/' + declaration);
  }
  // На старых Node.js загрузка .mts через WASM может быть дольше самой генерации.
  // Штатный JS-адаптер esbuild остаётся отдельным модулем с локальным путём
  // к бинарнику той же версии. Не меняем окружение или зависимости проекта.
  const nativeCompiler = process.platform === 'win32' && process.arch === 'x64';
  if (nativeCompiler) {
    const dest = 'bin/native/esbuild';
    const platform = 'node_modules/@esbuild/win32-x64';
    if (
      json(platform + '/package.json').version !== json('node_modules/esbuild/package.json').version
    )
      throw Error('Несовпадение версий esbuild и @esbuild/win32-x64');
    copy(platform + '/esbuild.exe', dest + '/esbuild.exe');
    copy('node_modules/esbuild/LICENSE.md', dest + '/LICENSE.md');
    await build({
      entryPoints: ['node_modules/esbuild/lib/main.js'],
      platform: 'node',
      bundle: false,
      outfile: join(temporary, dest, 'lib/main.js'),
      define: { 'process.env.ESBUILD_BINARY_PATH': 'localCompiler' },
      banner: {
        js: "const localCompiler = require('node:path').join(__dirname, '..', 'esbuild.exe');",
      },
    });
  }
  write(
    'bin/config-compiler.cjs',
    nativeCompiler
      ? `module.exports = process.platform === 'win32' && process.arch === 'x64' &&
    require('node:fs').existsSync(require('node:path').join(__dirname, 'native/esbuild/esbuild.exe'))
    ? require('./native/esbuild/lib/main.js') : require('./esbuild/lib/main.js');\n`
      : "module.exports = require('./esbuild/lib/main.js');\n",
  );
  // Переносимая версия для остальных платформ.
  for (const file of [
    'lib/main.js',
    'bin/esbuild',
    'esbuild.wasm',
    'wasm_exec_node.js',
    'wasm_exec.js',
    'package.json',
    'LICENSE.md',
  ]) {
    copy('node_modules/esbuild-wasm/' + file, 'bin/esbuild/' + file);
  }
  // Поставляем готовые N-API модули без сборки на машине пользователя.
  // Смешивать разные peerDependencies грамматик в проекте пользователя не нужно.
  const deps = json('packages/core/package.json').dependencies;
  for (const name of Object.keys(deps).filter((name) => name.startsWith('tree-sitter'))) {
    const source = dirname(requireCore.resolve(name + '/package.json')),
      dest = 'bin/native/' + name;
    copy(join(source, 'prebuilds'), dest + '/prebuilds');
    const { version, license } = json(join(source, 'package.json'));
    write(dest + '/package.json', JSON.stringify({ name, version, license }));
    for (const file of readdirSync(source).filter((path) => /^license(\..*)?$/i.test(path)))
      copy(join(source, file), dest + '/' + file);
    if (name === 'tree-sitter') {
      // Оригинальный prebuild падает с 0xC0000005 уже при require на Node 20.10.0.
      // Обвязка и грамматики остаются штатными. См. scripts/build-tree-sitter-win32.mjs.
      if (version !== '0.25.1')
        throw Error('Rebuild the win32-x64 Tree-sitter binding for ' + version);
      copy('integrations/standalone/win32-x64', dest + '/prebuilds/win32-x64');
      copy('node_modules/node-addon-api/LICENSE.md', dest + '/node-addon-api.LICENSE.md');
      await build({
        entryPoints: [join(source, 'index.js')],
        platform: 'node',
        target: 'node18',
        banner: {
          js: `if (process.platform === 'win32' && Number(process.versions.node.split('.')[0]) < 19) {
  console.error('Cognidoc: для этой сборки на Windows требуется Node.js 19.9 или новее.');
  process.exit(1);
}`,
        },
        external: ['./prebuilds/*'],
        bundle: true,
        outfile: join(temporary, dest, 'index.js'),
      });
      copy(
        dirname(requireCore.resolve('node-gyp-build')) + '/LICENSE',
        dest + '/node-gyp-build.LICENSE',
      );
    }
  }
  copy('integrations/standalone/README.md', 'README.md');
  // Только исходники шлюза. Локальные настройки, журналы и ключи остаются на машине.
  for (const file of [
    '.env.example',
    'package.json',
    'README.md',
    'config.mjs',
    'gateway.mjs',
    'server.mjs',
    'sse.mjs',
    'upstream.mjs',
    'test/gateway.mjs',
  ])
    copy('integrations/chat-gateway/' + file, 'templates/gateway/' + file);
  for (const role of ['galaxy', 'world']) {
    for (const file of ['cognidoc.config.mts', '.env.example'])
      copy('integrations/standalone/' + role + '/' + file, 'templates/' + role + '/' + file);
  }
  for (const file of Object.values(manifest.bin)) {
    if (!readFileSync(join(temporary, file), 'utf8').startsWith('#!'))
      throw Error('Missing shebang in ' + file);
  }
  if (process.platform === 'win32' && process.arch === 'x64') {
    execFileSync(process.execPath, ['scripts/check-standalone.mjs', temporary], {
      stdio: 'inherit',
    });
    execFileSync(process.execPath, ['scripts/check-standalone-serve.mjs', temporary], {
      stdio: 'inherit',
    });
  }
  mkdirSync(output, { recursive: true });
  const npm = process.env.npm_execpath;
  if (!npm) throw Error('Use npm run pack:standalone');
  execFileSync(
    process.execPath,
    [npm, 'pack', '--ignore-scripts', '--pack-destination', output, '--loglevel', 'error'],
    { cwd: temporary, stdio: 'inherit' },
  );
}
try {
  await assemble();
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
