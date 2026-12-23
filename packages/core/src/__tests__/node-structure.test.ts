import { describe, expect, it } from 'vitest';
import { FileStore } from '../system/being/fileStore';
import { scanBeing } from '../system/being/fsScanner';
import { buildDependencyGraph } from '../system/graph/importGraph';
import { buildNodeStructure, createNodeSyntaxIndex } from '../system/nodeGraph/structure';
import { makeProject } from './fixture';

function analyse(files: Record<string, string>, projectId = 'app') {
  const project = makeProject(files);
  try {
    const being = scanBeing(project.rootDir, { hardFileCharLimit: 400_000 });
    const store = new FileStore(24_000, 12_000);
    const syntax = createNodeSyntaxIndex();
    const { graph } = buildDependencyGraph(being, store, syntax);
    const result = buildNodeStructure({ being, store, syntax }, { graph }, projectId);
    expect(syntax.stats().parsed).toBe(being.files.length);
    function find(name: string, owner?: string) {
      const node = result.nodes.find((item) => item.name === name && item.owner === owner);
      if (!node) throw new Error('Нет узла ' + name);
      return node;
    }
    return { ...result, find };
  } finally {
    project.cleanup();
  }
}

describe('узловая структура', () => {
  it('считает собственные строки тела для графа без изменения адресов и исходников', () => {
    const content = [
      'function sourceCode(a, b) {',
      '  console.log(a, b);',
      '  otherFunc();',
      '  return childFunction(a, b);',
      '} /* 3 строки кода */',
      'function otherFunc() {',
      '  return 0;',
      '} /* 1 строка кода */',
      'function childFunction(a, b) {',
      '  otherFunc();',
      '  return deepFunc(a, b);',
      '} /* 2 строки кода */',
      'function deepFunc(a, b) {',
      "  console.log('Hello, world!');",
      '  return 1;',
      '} /* 2 строки кода */',
    ].join('\r\n');
    const { find, snippets } = analyse({ 'example.js': content });
    expect(find('sourceCode')).toMatchObject({ fromLine: 1, toLine: 5, codeLines: 3 });
    expect(find('otherFunc').codeLines).toBe(1);
    expect(find('childFunction').codeLines).toBe(2);
    expect(find('deepFunc').codeLines).toBe(2);
    expect(find('example.js').codeLines).toBe(8);
    expect(snippets.get(find('example.js').id)).toBe(content);
  });

  it('различает заголовок, пустое тело, многострочный комментарий и похожий текст в строке', () => {
    const { find } = analyse({
      'example.ts': [
        'export function work(',
        '  name: string, /* тип */',
        '): string {',
        '  // комментарий',
        '',
        '  console.log("🎨"); /* начало',
        '    середина',
        '    конец */ return name;',
        '}',
        'export const empty = () => { /* нет кода */ };',
        'export const arrow = (n: number) => n + 1;',
        'class Example { run() { return 42; } }',
        'function literal() {',
        '  return `данные',
        '  // часть строки',
        '  конец`;',
        '}',
      ].join('\n'),
      'example.py': '@decorator\ndef test():\n    """Documentation."""\n    # note\n    return 1',
    });
    expect(find('work').codeLines).toBe(2);
    expect(find('empty').codeLines).toBe(0);
    expect(find('arrow').codeLines).toBe(1);
    expect(find('run', 'Example').codeLines).toBe(1);
    expect(find('literal').codeLines).toBe(3);
    expect(find('test').codeLines).toBe(1);
  });

  it('различает владельцев, сохраняет адрес при переносе и отделяет содержимое от идентичности', () => {
    const source = 'class A { run(){return 0} }\nclass B { run(){return 2} }';
    const before = analyse({ 'lib.ts': source });
    const after = analyse({ 'lib.ts': '\n\n' + source.replace('return 0', 'return 1') });
    const foreign = analyse({ 'lib.ts': source }, 'service');
    expect(before.find('run', 'A').id).not.toEqual(before.find('run', 'B').id);
    expect(before.find('run', 'A').id).toEqual(after.find('run', 'A').id);
    expect(before.find('run', 'A').hash).not.toEqual(after.find('run', 'A').hash);
    expect(before.find('run', 'B').hash).toEqual(after.find('run', 'B').hash);
    expect(before.find('run', 'B').id).not.toEqual(foreign.find('run', 'B').id);
    expect(after.find('run', 'A').parentId).toEqual(after.find('A').id);
  });

  it('сохраняет привязку к экспортированному символу через пакет, реэкспорт и alias', () => {
    const { explicit, find } = analyse({
      'packages/api/package.json': '{"name":"@project/api","main":"src/index.ts"}',
      'packages/api/src/index.ts': "export { execute as launch } from './execute';",
      'packages/api/src/execute.ts': 'export function execute() { return 7; }',
      'packages/ui/start.ts': [
        "import { launch as start } from '@project/api';",
        'export const answer = start();',
        'const note = "start()"; // start()',
        'export function local(start: () => void) { start(); }',
        'const lazy = import("./feature");',
        'const computed = (name: string) => import(name);',
      ].join('\n'),
      'packages/ui/feature.ts': 'export const yes = true;',
    });
    expect(explicit).toContainEqual(
      expect.objectContaining({
        kind: 'imports',
        reference: '@project/api',
        status: 'resolved',
        to: find('index.ts').id,
      }),
    );
    expect(explicit).toContainEqual(
      expect.objectContaining({
        kind: 'exports',
        reference: 'launch',
        to: find('execute').id,
        status: 'resolved',
      }),
    );
    expect(explicit.filter((item) => item.kind === 'calls' && item.reference === 'start')).toEqual([
      expect.objectContaining({
        from: find('answer').id,
        to: find('execute').id,
        line: 2,
        status: 'resolved',
      }),
      expect.objectContaining({ from: find('local').id, line: 4, status: 'unresolved' }),
    ]);
    expect(explicit).toContainEqual(
      expect.objectContaining({
        form: 'dynamic',
        status: 'unresolved',
        candidates: [find('feature.ts').id],
      }),
    );
    expect(explicit.every((item) => !('confidence' in item))).toBe(true);
    const dynamic = explicit.find(
      (edge) => edge.from === find('computed').id && edge.form === 'dynamic',
    );
    expect(dynamic).toMatchObject({ reference: 'import(name)', status: 'unresolved' });
    expect(dynamic?.to).toBeUndefined();
    expect(dynamic?.candidates).toBeUndefined();
  });

  it('разрешает наследование, интерфейс, использование константы и отдельно стоящую регистрацию', () => {
    const { explicit, nodes, snippets, find } = analyse({
      'main.ts': [
        'interface Writer { ready: boolean }',
        'class Logger {}',
        'const LIMIT = 32;',
        'class App extends Logger implements Writer { ready = true; run(){return LIMIT;} }',
        "registry.register('main', App);",
      ].join('\n'),
    });
    expect(explicit).toContainEqual(
      expect.objectContaining({ from: find('App').id, kind: 'extends', to: find('Logger').id }),
    );
    expect(explicit).toContainEqual(
      expect.objectContaining({ from: find('App').id, kind: 'implements', to: find('Writer').id }),
    );
    expect(explicit).toContainEqual(
      expect.objectContaining({ from: find('run', 'App').id, kind: 'uses', to: find('LIMIT').id }),
    );
    const registration = nodes.find((node) => node.kind === 'фрагмент')!;
    expect(snippets.get(registration.id)).toBe("registry.register('main', App);");
    expect(explicit).toContainEqual(
      expect.objectContaining({ from: registration.id, kind: 'uses', to: find('App').id }),
    );
  });

  it('отделяет несколько целей от внешнего модуля и отсутствующего пути', () => {
    const { explicit } = analyse({
      'main.ts':
        "import { run } from './util';\nimport 'missing-package';\nimport './none';\nrun();",
      'util.ts': 'export function run() {}',
      'util.js': 'export function run() {}',
    });
    const ambiguous = explicit.find((item) => item.reference === './util')!;
    expect(ambiguous.status).toBe('ambiguous');
    expect(ambiguous.candidates).toHaveLength(2);
    expect(explicit).toContainEqual(
      expect.objectContaining({ reference: 'missing-package', status: 'external' }),
    );
    expect(explicit).toContainEqual(
      expect.objectContaining({ reference: './none', status: 'unresolved' }),
    );
    expect(explicit).toContainEqual(
      expect.objectContaining({ kind: 'calls', reference: 'run', status: 'unresolved' }),
    );
    expect(explicit.filter((edge) => edge.status !== 'resolved').every((edge) => !edge.to)).toBe(
      true,
    );
  });

  it('не назначает цель внешнему вызову, совпадению по имени файла или циклу реэкспортов', () => {
    const { explicit } = analyse({
      'start.ts': [
        "import { get } from 'third-party';",
        "import { send } from 'vendor';",
        "import { loop } from './cycle';",
        'get(); send(); loop();',
      ].join('\n'),
      'vendor.ts': 'export function send() {}',
      'cycle.ts': "export { loop } from './next';",
      'next.ts': "export { loop } from './cycle';",
    });
    const calls = explicit.filter((edge) => edge.kind === 'calls');
    expect(calls.map((edge) => edge.reference)).toEqual(['get', 'send', 'loop']);
    expect(calls.every((edge) => edge.status === 'unresolved' && !edge.to)).toBe(true);
    expect(explicit).toContainEqual(
      expect.objectContaining({ kind: 'imports', reference: 'vendor', status: 'unresolved' }),
    );
  });

  it('не берёт последний из двух одноимённых пакетов', () => {
    const { explicit } = analyse({
      'consumer.ts': "import { hi } from 'pkg'; hi();",
      'one/package.json': '{"name":"pkg","main":"api.ts"}',
      'one/api.ts': 'export function hi() {}',
      'two/package.json': '{"name":"pkg","main":"src/index.ts"}',
      'two/src/index.ts': 'export function hi() {}',
    });
    const edge = explicit.find((item) => item.reference === 'pkg')!;
    expect(edge.status).toBe('ambiguous');
    expect(edge.candidates).toHaveLength(2);
    expect(edge.to).toBeUndefined();
    expect(explicit).toContainEqual(
      expect.objectContaining({ kind: 'calls', reference: 'hi', status: 'unresolved' }),
    );
  });

  it('применяет правила Python к объявлениям, импорту и вызову внутри метода', () => {
    const { explicit, find, snippets } = analyse({
      'pkg/utils.py': 'def helper():\n    return 1\n',
      'pkg/api.py':
        '\nfrom .utils import helper as get\nLIMIT = 30\nclass Base:\n    pass\nclass Job(Base):\n    def run(self):\n        return get() + LIMIT\n',
    });
    const run = find('run', 'Job');
    expect(find('LIMIT').kind).toBe('константа');
    expect(snippets.get(find('LIMIT').id)).toBe('LIMIT = 30');
    expect(explicit).toContainEqual(
      expect.objectContaining({ from: run.id, kind: 'calls', to: find('helper').id, line: 8 }),
    );
    expect(explicit).toContainEqual(
      expect.objectContaining({ from: run.id, kind: 'uses', to: find('LIMIT').id }),
    );
    expect(explicit).toContainEqual(
      expect.objectContaining({ from: find('Job').id, kind: 'extends', to: find('Base').id }),
    );
  });

  it('использует разные грамматики и ограничивает текст без подходящего анализатора', () => {
    const { nodes, snippets, find } = analyse({
      'bench.go': 'package demo\ntype Task struct { ID int }\nfunc (t *Task) Start() {}\n',
      'lib.rs': 'pub const MAX: usize = 42;\n',
      'notes.md': '# One\nA\n# Two\n' + 'z'.repeat(9500),
    });
    expect(find('Start', 'Task')).toMatchObject({ kind: 'метод', language: 'go' });
    expect(find('MAX')).toMatchObject({ kind: 'константа', language: 'rust' });
    const parts = nodes.filter((node) => node.kind === 'фрагмент' && node.relPath === 'notes.md');
    expect(parts[0]!.fromLine).toBe(1);
    expect(parts[1]!.fromLine).toBe(3);
    expect(parts.every((node) => node.incomplete && snippets.get(node.id)!.length <= 4000)).toBe(
      true,
    );
    expect(parts.map((node) => snippets.get(node.id)).join('')).toEqual(
      snippets.get(find('notes.md').id),
    );
  });

  it('не теряет многострочные объявления настроек TypeScript и Python', () => {
    const { find, explicit, snippets } = analyse({
      'limits.ts': 'export const\n  LIMIT = 3,\n  DELAY = 50;',
      'options.py': 'TIMEOUT: int = 60\nRETRY = (\n   10\n)\n',
    });
    for (const name of ['LIMIT', 'DELAY', 'TIMEOUT', 'RETRY']) {
      expect(find(name).kind).toBe('константа');
      expect(snippets.get(find(name).id)).toContain(name);
    }
    expect(explicit.filter((edge) => edge.kind === 'exports').map((edge) => edge.to)).toEqual([
      find('LIMIT').id,
      find('DELAY').id,
    ]);
    expect(find('RETRY')).toMatchObject({ fromLine: 2, toLine: 4 });
  });

  it.each([
    [
      'app.json',
      '{\r\n  "service": {\r\n    "port": 3000, "tags": ["a", {"b": 1}]\r\n  }\r\n}',
      3,
      '"port": 3000',
    ],
    ['app.yaml', 'service:\n  port: 3000\n  host: local\nother: true', 2, 'port: 3000'],
    ['app.ini', '[service]\n; ignored\nport=3000\n[log]\nlevel=info', 3, 'port=3000'],
  ] as const)('выделяет настройки и координаты в %s', (path, text, line, snippet) => {
    const { find, nodes, snippets } = analyse({ [path]: text });
    const port = find('port', 'service');
    expect(port).toMatchObject({
      kind: 'настройка',
      parentId: find('service').id,
      declaration: 'service.port',
      fromLine: line,
      toLine: line,
    });
    expect(snippets.get(port.id)).toBe(snippet);
    const after = analyse({ [path]: '\n' + text.replace('3000', '4000') }).find('port', 'service');
    expect(after.id).toBe(port.id);
    expect(after.hash).not.toBe(port.hash);
    expect(nodes.some((item) => item.name === 'b')).toBe(false);
  });

  it('не выдаёт содержимое блока YAML, битый JSON и повторный ключ за параметры', () => {
    const { nodes } = analyse({
      'app.yaml': 'description: |\n  port: 1',
      'app.json': '{"a":1, "a":3}',
      'invalid.json': '{"port":42',
    });
    expect(nodes.some((item) => item.kind === 'настройка')).toBe(false);
    expect(nodes.filter((item) => item.kind === 'фрагмент')).toHaveLength(3);
  });
});
