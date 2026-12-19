import { describe, expect, it } from 'vitest';
import { FileStore } from '../system/being/fileStore';
import { scanBeing } from '../system/being/fsScanner';
import { buildDependencyGraph } from '../system/graph/importGraph';
import { buildNodeStructure, createNodeSyntaxIndex } from '../system/nodeGraph/structure';
import { makeProject } from './fixture';

function graphOf(files: Record<string, string>) {
  const { rootDir, cleanup } = makeProject(files);
  try {
    const being = scanBeing(rootDir, { hardFileCharLimit: 400_000 });
    const store = new FileStore(24_000, 12_000);
    const syntax = createNodeSyntaxIndex();
    const dependencies = buildDependencyGraph(being, store, syntax);
    const graph = buildNodeStructure({ being, store, syntax }, dependencies, 'demo');
    const id = (name: string) => graph.nodes.find((node) => node.name === name)!.id;
    return { ...graph, id };
  } finally {
    cleanup();
  }
}

describe('привязки модулей в узловом графе', () => {
  it('отличает чистые связи от объявлений, инициализации и смешанных фрагментов', () => {
    const { moduleSyntax, snippets, explicit, nodes } = graphOf({
      'imports.ts': "// Подключение\nimport './setup';\nimport type { A } from './a';\n",
      'barrel.ts': "export { start } from './init';\nexport * from './api';",
      'init.ts': 'export function start() {}\nexport { start as run };\nexport default start();',
      'mixed.js': "import './setup';\nregister();",
      'facade.py': 'from lib import helper as run\n',
      'usage.py': 'from lib import helper\nhelper()\n',
    });
    expect([...moduleSyntax].map((id) => snippets.get(id))).toEqual(
      expect.arrayContaining([
        expect.stringContaining("import './setup'"),
        expect.stringContaining("export * from './api'"),
        'export { start as run };',
        expect.stringContaining('from lib import helper as run'),
      ]),
    );
    expect(moduleSyntax.size).toBe(4);
    for (const id of moduleSyntax) {
      expect(nodes.some((node) => node.id === id)).toBe(true);
      expect(explicit.some((edge) => edge.kind === 'contains' && edge.to === id)).toBe(true);
    }
    expect(explicit.filter((edge) => edge.kind === 'calls').map((edge) => edge.reference)).toEqual(
      expect.arrayContaining(['start', 'register', 'helper']),
    );
  });

  it('публикует привязку к объявлению через пакет, export *, локальный re-export и alias', () => {
    const { explicit, id } = graphOf({
      'lib/package.json': '{"name":"@demo/api","main":"index.ts"}',
      'lib/index.ts': "export * from './service';",
      'lib/service.ts': "import { go as submit } from './worker';\nexport { submit as run };",
      'lib/worker.ts': 'export function go() { return 3; }',
      'app/main.ts': "import { run as perform, absent } from '@demo/api';\nperform();",
    });
    expect(explicit).toContainEqual(
      expect.objectContaining({
        kind: 'imports',
        form: 'static',
        reference: '@demo/api',
        from: id('main.ts'),
        to: id('index.ts'),
        bindings: [
          { imported: 'run', local: 'perform', status: 'resolved', to: id('go') },
          { imported: 'absent', local: 'absent', status: 'unresolved' },
        ],
      }),
    );
    expect(explicit).toContainEqual(
      expect.objectContaining({
        kind: 'exports',
        reference: 'run',
        local: 'submit',
        from: id('service.ts'),
        to: id('go'),
      }),
    );
    expect(explicit).toContainEqual(
      expect.objectContaining({
        kind: 'exports',
        reference: '*',
        specifier: './service',
        from: id('index.ts'),
        to: id('service.ts'),
      }),
    );
    expect(explicit).toContainEqual(
      expect.objectContaining({
        kind: 'calls',
        reference: 'perform',
        to: id('go'),
      }),
    );
  });

  it('разрешает реэкспорт из .js до единственного исходника TS и не подменяет им обычный JS', () => {
    const { explicit, id } = graphOf({
      'packages/types/package.json': '{"name":"@demo/types","exports":"./src/index.ts"}',
      'packages/types/src/index.ts': "export type { Payload } from './payload.js';",
      'packages/types/src/payload.ts': 'export interface Payload { id: string }',
      'packages/types/src/plain.js': "import { Payload } from './payload.js';",
      'app.ts': "import type { Payload } from '@demo/types';\nfunction send(x:Payload) {}",
    });
    expect(explicit).toContainEqual(
      expect.objectContaining({
        kind: 'imports',
        form: 'reexport',
        reference: './payload.js',
        to: id('payload.ts'),
      }),
    );
    expect(explicit).toContainEqual(
      expect.objectContaining({
        kind: 'uses',
        reference: 'Payload',
        from: id('send'),
        to: id('Payload'),
      }),
    );
    expect(explicit).toContainEqual(
      expect.objectContaining({
        kind: 'imports',
        from: id('plain.js'),
        reference: './payload.js',
        status: 'unresolved',
      }),
    );
    const mixed = graphOf({
      'lib.ts': 'export function call() {}',
      'lib.js': 'export function call() {}',
      'index.ts': "import {call} from './lib.js'; call();",
    });
    expect(mixed.explicit.find((e) => e.kind === 'imports')?.status).toEqual('ambiguous');
    expect(mixed.explicit.find((e) => e.kind === 'calls')?.to).toBeUndefined();
  });

  it('различает импорт пространства имён, default и затенённый аргумент', () => {
    const { explicit, id } = graphOf({
      'api.ts': 'export function send() {}\nexport default send;',
      'main.ts': [
        "import run, * as api from './api';",
        'export function start(){ api.send(); run(); }',
        'export function local(api:any) { api.send(); }',
      ].join('\n'),
    });
    expect(explicit.find((e) => e.kind === 'imports')!.bindings).toEqual([
      { imported: 'default', local: 'run', status: 'resolved', to: id('send') },
      { imported: '*', local: 'api', status: 'resolved', to: id('api.ts') },
    ]);
    expect(explicit.filter((e) => e.kind === 'calls')).toMatchObject([
      { from: id('start'), reference: 'api.send', to: id('send') },
      { from: id('start'), reference: 'run', to: id('send') },
      { from: id('local'), reference: 'api.send', status: 'unresolved' },
    ]);
  });

  it('не выбирает наугад одну из звёздочек и не переэкспортирует через них default', () => {
    const { explicit } = graphOf({
      'left.ts': 'export function send() {} export default send;',
      'right.ts': 'export function send() {}',
      'index.ts': "export * from './left'; export * from './right';",
      'main.ts': "import run, {send} from './index'; run(); send();",
    });
    const entry = explicit.find((e) => e.kind === 'imports' && e.reference === './index')!;
    expect(entry).toMatchObject({
      status: 'resolved',
      bindings: [
        { imported: 'default', local: 'run', status: 'unresolved' },
        { imported: 'send', local: 'send', status: 'ambiguous' },
      ],
    });
    expect(explicit.filter((e) => e.kind === 'calls')).toMatchObject([
      { reference: 'run', status: 'unresolved' },
      { reference: 'send', status: 'ambiguous' },
    ]);
    expect(entry.bindings?.every((name) => !name.to)).toBe(true);
  });

  it('не доказывает разрешение через недоступный re-export при наличии другого кандидата', () => {
    const { explicit } = graphOf({
      'api.ts': 'export function send() {}',
      'index.ts': "export * from './api'; export * from './missing';",
      'main.ts': "import {send} from './index'; send();",
    });
    expect(explicit.find((e) => e.kind === 'calls')).toMatchObject({ status: 'unresolved' });
    expect(explicit.find((e) => e.kind === 'calls')!.to).toBeUndefined();
  });

  it('хранит type-only как факт о типе и не выводит из него вызов в runtime', () => {
    const { explicit, id } = graphOf({
      'lib.ts': 'export class Data {}',
      'barrel.ts': "export type { Data as Result } from './lib';",
      'consumer.ts': [
        "import { Result } from './barrel';",
        "import type { Data as Input } from './lib';",
        'function f(x: Input): Result { new Input(); return new Result(); }',
      ].join('\n'),
    });
    expect(explicit).toContainEqual(
      expect.objectContaining({
        kind: 'exports',
        reference: 'Result',
        typeOnly: true,
        local: 'Data',
        to: id('Data'),
      }),
    );
    expect(explicit).toContainEqual(
      expect.objectContaining({
        kind: 'imports',
        line: 2,
        bindings: [
          { imported: 'Data', local: 'Input', typeOnly: true, to: id('Data'), status: 'resolved' },
        ],
      }),
    );
    expect(explicit.filter((e) => e.kind === 'uses')).toMatchObject([
      { reference: 'Input', to: id('Data') },
      { reference: 'Result', to: id('Data') },
    ]);
    expect(explicit.filter((e) => e.kind === 'calls')).toMatchObject([
      { reference: 'Input', status: 'unresolved' },
      { reference: 'Result', status: 'unresolved' },
    ]);
  });

  it('сохраняет имена CommonJS без ложного разрешения и не исключает вызов инициализации', () => {
    const { explicit, id, moduleSyntax } = graphOf({
      'worker.js': 'exports.save = () => 1;',
      'main.js': [
        "const worker = require('./worker');",
        "const { save: persist } = require('./worker');",
        "const answer = require('./worker').save();",
      ].join('\n'),
    });
    expect(moduleSyntax.has(id('worker'))).toBe(true);
    expect(moduleSyntax.has(id('{ save: persist }'))).toBe(true);
    expect(moduleSyntax.has(id('answer'))).toBe(false);
    const imports = explicit.filter((e) => e.kind === 'imports');
    expect(imports.every((e) => e.form === 'require' && e.status === 'unresolved' && !e.to)).toBe(
      true,
    );
    expect(imports.map((e) => e.bindings)).toEqual([
      [{ imported: '*', local: 'worker', status: 'unresolved' }],
      [{ imported: 'save', local: 'persist', status: 'unresolved' }],
      undefined,
    ]);
  });

  it('соотносит вызовы Python с конкретным модулем и именованной привязкой', () => {
    const { explicit, id } = graphOf({
      'lib.py': 'def emit():\n    return 3\n',
      'runner.py':
        'import lib as api\nfrom lib import emit as send\ndef run():\n    return api.emit() + send()\n',
    });
    expect(explicit.filter((e) => e.kind === 'imports').map((e) => e.bindings)).toEqual([
      [{ imported: '*', local: 'api', status: 'resolved', to: id('lib.py') }],
      [{ imported: 'emit', local: 'send', status: 'resolved', to: id('emit') }],
    ]);
    expect(explicit.filter((e) => e.kind === 'calls')).toMatchObject([
      { reference: 'api.emit', to: id('emit') },
      { reference: 'send', to: id('emit') },
    ]);
  });
});
