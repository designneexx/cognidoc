import { readFileSync } from 'node:fs';
import type { NodeGraph } from '@cognidoc/contracts';
import { describe, expect, it } from 'vitest';
import { FileStore } from '../system/being/fileStore';
import { scanBeing } from '../system/being/fsScanner';
import { buildDependencyGraph } from '../system/graph/importGraph';
import { moduleContext } from '../system/nodeGraph/moduleContext';
import { buildNodeStructure, createNodeSyntaxIndex } from '../system/nodeGraph/structure';
import type { ArchitectSketch } from '../types';
import { makeProject } from './fixture';

function inspect(files: Record<string, string>, sketch?: ArchitectSketch) {
  const project = makeProject(files);
  try {
    const being = scanBeing(project.rootDir, { hardFileCharLimit: 400_000 });
    const store = new FileStore(24_000, 12_000);
    const syntax = createNodeSyntaxIndex();
    const run = { being, store, syntax };
    const dependencies = buildDependencyGraph(being, store, syntax);
    const { nodes, explicit } = buildNodeStructure(run, dependencies, 'demo');
    const graph: NodeGraph = {
      version: 1,
      projectId: 'demo',
      nodes,
      explicit,
      hypotheses: [],
      documentation: [],
      limitations: [],
    };
    const lookup = moduleContext(run, graph, sketch);
    const find = (name: string, path?: string) => {
      const node = nodes.find((n) => n.name === name && (!path || n.relPath === path));
      if (!node) throw new Error('Не найден узел ' + name);
      return node;
    };
    return { lookup, find };
  } finally {
    project.cleanup();
  }
}

describe('узловой контекст модуля', () => {
  it('передаёт назначение модуля categories.ts без переноса чужого JSDoc на synthesisByName', () => {
    const { lookup, find } = inspect({
      'packages/core/package.json':
        '{"name":"@cognidoc/core","description":"Генератор документации"}',
      'packages/core/src/system/emit/categories.ts': readFileSync(
        new URL('../system/emit/categories.ts', import.meta.url),
        'utf8',
      ),
    });
    const context = lookup(find('synthesisByName'));
    expect(context.lines.join(' ')).toContain('Категории как единица документации');
    expect(context.lines.join(' ')).toContain('@cognidoc/core');
    expect(context.lines.join(' ')).not.toContain('Экспорт');
    expect(context.comment).toBeUndefined();
    expect(lookup(find('CategoryNode')).comment).toContain('Узел в составе категории');
    expect(lookup(find('buildCategories')).lines.join(' ')).toContain('Экспорт модуля');
  });

  it('отличает экспорт модуля от реэкспорта в точке входа и выбирает ближайший манифест', () => {
    const { lookup, find } = inspect({
      'package.json': '{"name":"root-only"}',
      'pkg/package.json': JSON.stringify({
        name: 'orders',
        description: 'Оформление заказов',
        exports: { '.': './src/index.ts' },
        scripts: { test: 'internal-task' },
      }),
      'pkg/src/index.ts': "export { place as order } from './service';",
      'app/cart.ts': "import { order as create } from 'orders';",
      'app/list.ts': "import { internal } from '../pkg/src/service';",
      'pkg/src/service.ts':
        '/** Передаёт заказ складу. */\nexport function place() {}\nexport function internal() {}',
    });
    const context = lookup(find('place'));
    expect(context.comment).toBe('Передаёт заказ складу.');
    const text = context.lines.join(' ');
    expect(text).toContain('orders — Оформление заказов');
    expect(text).toContain('Экспорт из точки входа');
    expect(text).toContain('index.ts:1 — order');
    expect(text).toContain('Импорт имени order как create в app/cart.ts');
    expect(text).toContain('Сам импорт не доказывает вызов');
    expect(text).not.toContain('app/list.ts');
    expect(text).not.toMatch(/internal-task|root-only/);
    expect(context.sources).toContain(find('cart.ts').id);
    expect(context.sources).not.toContain(find('list.ts').id);
    expect(context.sources).toContain(find('package.json', 'pkg/package.json').id);
    expect(context.sources).toContain(find('index.ts').id);
    expect(lookup(find('internal')).lines.join(' ')).not.toContain('точки входа');
  });

  it('не объявляет экспорт из types или перекрытого main точкой входа пакета', () => {
    const { lookup, find } = inspect({
      'package.json': JSON.stringify({
        name: 'shop',
        main: './old.ts',
        types: './types.ts',
        exports: './public.ts',
      }),
      'public.ts': 'export function create(){}',
      'old.ts': 'export function createOld(){}',
      'types.ts': 'export interface Input {}',
    });
    expect(lookup(find('create')).lines.join(' ')).toContain('точки входа');
    expect(lookup(find('createOld')).lines.join(' ')).not.toContain('точки входа');
    expect(lookup(find('Input')).lines.join(' ')).not.toContain('точки входа');
  });

  it('ограничивает реэкспорты, отбрасывает неразрешённые импорты и лишние ссылки', () => {
    const { lookup, find } = inspect({
      'package.json': JSON.stringify({ name: 'delivery', description: 'x'.repeat(3000) }),
      'service.ts': '/** ' + 'a'.repeat(500) + ' */\n\nexport function perform(){}',
      'consumer.ts': "import { perform } from './missing';",
      ...Object.fromEntries(
        Array.from({ length: 12 }, (_, i) => [
          'alias' + i + '.ts',
          "export { perform as act } from './service';",
        ]),
      ),
    });
    const { lines, sources } = lookup(find('perform'));
    const text = lines.join('\n');
    expect(lines.length).toBeLessThanOrEqual(6);
    expect(text.length).toBeLessThanOrEqual(1300);
    expect(text).not.toContain('consumer.ts');
    expect(sources).not.toContain(find('consumer.ts').id);
    for (let i = 0; i < 12; i++) {
      const file = find('alias' + i + '.ts');
      expect(sources.includes(file.id)).toBe(text.includes(file.relPath));
    }
  });

  it('отбирает только адресные предположения Архитектора и помечает их гипотезами', () => {
    const { lookup, find } = inspect(
      {
        'app/src/worker.ts': 'function poll(){}',
        'other/src/worker.ts': 'function unrelated(){}',
      },
      {
        projectName: 'demo',
        guess: 'Общая версия',
        unknowns: [],
        hypotheses: [{ statement: 'other/src/worker.ts запускает планировщик', confidence: 0.9 }],
        capabilityDraft: [
          { name: 'Приём сообщений', rationale: 'В app\\src\\worker.ts', confidence: 0.6 },
        ],
      },
    );
    const text = lookup(find('poll')).lines.join(' ');
    expect(text).toContain('Приём сообщений');
    expect(text).toContain('Гипотеза');
    expect(text).not.toMatch(/планировщик|Общая версия/);
    expect(lookup(find('unrelated')).lines.join(' ')).not.toContain('Приём сообщений');
  });

  it('адресует неоднозначный и отсутствующий импорт только узлу с соответствующей ссылкой', () => {
    const { lookup, find } = inspect({
      'util.ts': 'export function run() {}',
      'util.js': 'export function run() {}',
      'main.ts': [
        "import { run as invoke } from './util';",
        "import { load } from './missing';",
        'function go() { invoke(); }',
        'function shadow(invoke: () => void) { invoke(); }',
        'function read() { load(); }',
        'function noop() {}',
      ].join('\n'),
    });
    const go = lookup(find('go'));
    const text = go.lines.join(' ');
    expect(text).toContain('Цель импорта не подтверждена [ambiguous] invoke');
    expect(text).toContain('util.js');
    expect(text).toContain('util.ts');
    expect(text).not.toContain('missing');
    expect(go.sources).toContain(find('util.js').id);
    expect(go.sources).toContain(find('util.ts').id);
    expect(lookup(find('shadow')).lines.join(' ')).not.toContain('ambiguous');
    expect(lookup(find('noop')).lines.join(' ')).not.toContain('импорта');
    expect(lookup(find('read')).lines.join(' ')).toContain('[unresolved] load');
  });

  it('сохраняет Python docstring владельца и описание проекта без текста произвольных строк', () => {
    const { lookup, find } = inspect({
      'pyproject.toml':
        '[project]\nname = "payment"\ndescription = "Выплаты"\n[tool.test]\nname = "wrong"',
      'billing.py': [
        '"""Проведение операций."""',
        '@app.post("/pay")',
        'def pay():',
        '    """Создаёт поручение."""',
        '    return 10',
        'def other():',
        '    x = "Строка в теле"',
        '    return x',
      ].join('\n'),
    });
    const context = lookup(find('pay'));
    expect(context.comment).toBe('Создаёт поручение.');
    expect(context.lines.join(' ')).toContain('Проведение операций.');
    expect(context.lines.join(' ')).toContain('payment — Выплаты');
    expect(context.lines.join(' ')).not.toContain('wrong');
    expect(lookup(find('other')).comment).toBeUndefined();
  });

  it('различает пакеты по типу файла для Go и Rust в одном проекте', () => {
    const { lookup, find } = inspect({
      'go.mod': 'module inventory.dev/stock\n',
      'auth.go': 'package auth\nfunc Check() {}',
      'Cargo.toml':
        '[package]\nname = "inventory"\ndescription = "Запасы"\n[dependencies]\nname = "other"',
      'src/cache.rs': 'pub fn reserve() {}',
    });
    expect(lookup(find('Check')).lines.join(' ')).toContain('inventory.dev/stock');
    const rust = lookup(find('reserve')).lines.join(' ');
    expect(rust).toContain('inventory — Запасы');
    expect(rust).not.toMatch(/other|go\.mod/);
  });

  it('не заимствует комментарий из строки, тела другого объявления или одноимённого локального файла', () => {
    const { lookup, find } = inspect({
      'jobs.ts': [
        'const sample = "/** Чужой текст */"; // другой комментарий',
        'export function run() {}',
        '// Только',
        '// первый',
        'function one() {} function two() {}',
        '/** ' + 'x'.repeat(3000) + ' */',
        'function long() {}',
      ].join('\n'),
    });
    expect(lookup(find('run')).comment).toBeUndefined();
    expect(lookup(find('one')).comment).toBe('Только первый');
    expect(lookup(find('two')).comment).toBeUndefined();
    expect(lookup(find('long')).comment?.length).toBe(280);
    expect(lookup({ ...find('one'), external: true, projectId: 'api' })).toEqual({
      lines: [],
      sources: [],
    });
  });
});
