// Обновление поставляемого prebuild вручную, не install/postinstall.
// Для 0.25.1 использованы Zig 0.13.0, node-addon-api 8.9.2 и кэш node-gyp
// для Node 18.20.8 x64 (include/node и x64/node.lib). Исходники из npm ci.
// node scripts/build-tree-sitter-win32.mjs <путь к zig.exe> <каталог заголовков Node>
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';

const [, , zigPath, nodeDir] = process.argv;
if (!zigPath || !nodeDir) throw Error('Expected zig.exe and node-gyp headers directory');
const zig = resolve(zigPath);
const headers = resolve(nodeDir);
const root = fileURLToPath(new URL('../', import.meta.url));
const requireCore = createRequire(join(root, 'packages/core/package.json'));
const source = dirname(requireCore.resolve('tree-sitter/package.json'));
const output = join(root, 'integrations/standalone/win32-x64');
const tmp = mkdtempSync(join(tmpdir(), 'cognidoc-tree-sitter-'));
const common = [
  '-target',
  'x86_64-windows-gnu',
  '-O2',
  '-g0',
  '-DNDEBUG',
  '-Ivendor/tree-sitter/lib/include',
];
const run = (args) =>
  execFileSync(zig, args, {
    cwd: source,
    stdio: 'inherit',
    env: { ...process.env, ZIG_LOCAL_CACHE_DIR: join(tmp, 'cache') },
  });
try {
  const obj = join(tmp, 'ts.o');
  const binary = join(tmp, 'tree-sitter.node');
  run([
    'cc',
    ...common,
    '-std=c11',
    '-D_POSIX_C_SOURCE=200112L',
    '-D_DEFAULT_SOURCE',
    '-Ivendor/tree-sitter/lib/src',
    '-c',
    'vendor/tree-sitter/lib/src/lib.c',
    '-o',
    obj,
  ]);
  run([
    'c++',
    ...common,
    '-s',
    '-DNAPI_VERSION=8',
    '-DNAPI_CPP_EXCEPTIONS',
    '-DNODE_GYP_MODULE_NAME=tree_sitter_runtime_binding',
    '-std=c++17',
    '-shared',
    '-o',
    binary,
    '-I' + join(headers, 'include/node'),
    '-I' + dirname(requireCore.resolve('node-addon-api/package.json')),
    ...readdirSync(join(source, 'src'))
      .filter((f) => f.endsWith('.cc'))
      .map((f) => join(source, 'src', f)),
    obj,
    join(headers, 'x64/node.lib'),
  ]);
  execFileSync(process.execPath, ['-e', 'require(process.argv[1])', binary], { stdio: 'inherit' });
  for (const lib of ['libcxx', 'libcxxabi', 'libunwind']) {
    copyFileSync(join(dirname(zig), 'lib', lib, 'LICENSE.TXT'), join(output, lib + '.LICENSE.txt'));
  }
  copyFileSync(join(dirname(zig), 'LICENSE'), join(output, 'zig.LICENSE.txt'));
  copyFileSync(binary, join(output, 'tree-sitter.node'));
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
