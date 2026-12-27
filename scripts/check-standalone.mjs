// Выполняется в отдельном процессе: ошибку загрузки .node нельзя поймать в JS.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import console from 'node:console';
import { readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import process from 'node:process';

const bin = resolve(process.argv[2] || 'node_modules/cognidoc', 'bin');
const require = createRequire(join(bin, 'gen.cjs'));
const compiler = require('./config-compiler.cjs');
const compiled = await compiler.build({
  stdin: { contents: 'export const id: number = 123;', loader: 'ts' },
  write: false,
});
assert.ok(compiled.outputFiles[0].text.includes('id = 123'));
compiler.stop();
for (const name of ['gen', 'rag']) {
  const help = execFileSync(process.execPath, [join(bin, name + '.cjs'), '--help'], {
    encoding: 'utf8',
    timeout: 20000,
    windowsHide: true,
  });
  assert.ok(help.includes('cognidoc-' + name), 'Нет справки ' + name);
}

const Parser = require('./native/tree-sitter');
const examples = [
  ['typescript', 'const имя: string = "Привет 🏫";', 'typescript'],
  ['typescript', 'const app = <App />;', 'tsx'],
  ['javascript', 'let text = "Привет";'],
  ['python', 'def f():\n  return 1\n'],
  ['go', 'package main\nfunc f() {}\n'],
  ['java', 'class Example {}'],
  ['c-sharp', 'class Example {}'],
  ['cpp', 'int main() {return 0;}'],
  ['php', '<?php echo 1;', 'php'],
  ['ruby', 'def f\n  1\nend'],
  ['rust', 'fn main() {}'],
];
for (const [name, source, field] of examples) {
  const dir = join(
    bin,
    'native',
    'tree-sitter-' + name,
    'prebuilds',
    process.platform + '-' + process.arch,
  );
  const binding = require(
    join(
      dir,
      readdirSync(dir).find((file) => file.endsWith('.node')),
    ),
  );
  const parser = new Parser();
  parser.setLanguage(field ? binding[field] : binding);
  const root = parser.parse(source).rootNode;
  assert.equal(root.hasError, false, field || name);
  assert.equal(root.endIndex, source.length, field || name);
  assert.equal(root.text, source, field || name);
}
console.log(
  'Node.js',
  process.version,
  process.platform,
  process.arch,
  'CLI + RAG OK, Tree-sitter:',
  examples.length,
);
