import type { NodeGraph } from '@cognidoc/contracts';
import { describe, expect, it } from 'vitest';
import { FileStore } from '../system/being/fileStore';
import { scanBeing } from '../system/being/fsScanner';
import { buildDependencyGraph } from '../system/graph/importGraph';
import { indexGraph } from '../system/nodeGraph/context';
import { buildNodeStructure, createNodeSyntaxIndex } from '../system/nodeGraph/structure';
import { buildTestCorpus } from '../system/nodeGraph/testCorpus';
import { makeProject } from './fixture';

function inspect(files: Record<string, string>) {
  const project = makeProject(files);
  try {
    const being = scanBeing(project.rootDir, { hardFileCharLimit: 400_000 });
    const store = new FileStore(24_000, 12_000);
    const syntax = createNodeSyntaxIndex();
    const run = { being, store, syntax };
    const dependencies = buildDependencyGraph(being, store, syntax);
    const { nodes, explicit, snippets } = buildNodeStructure(run, dependencies, 'sample');
    const graph: NodeGraph = {
      version: 1,
      projectId: 'sample',
      nodes,
      explicit,
      hypotheses: [],
      documentation: [],
      limitations: [],
    };
    const ctx = indexGraph(graph, snippets);
    const corpus = buildTestCorpus(run, graph, ctx);
    const id = (name: string) => {
      const node = nodes.find((n) => n.name === name);
      if (!node) throw new Error('Не найден ' + name);
      return node.id;
    };
    for (const [productionId, links] of corpus.links) {
      expect(corpus.testIds.has(productionId)).toBe(false);
      for (const l of links) {
        const n = ctx.byId.get(l.testId)!;
        expect(n.relPath).toBe(l.relPath);
        expect(n.fromLine).toBeLessThanOrEqual(l.fromLine);
        expect(n.toLine).toBeGreaterThanOrEqual(l.toLine);
      }
    }
    return { corpus, id, links: (name: string) => corpus.links.get(id(name)) ?? [] };
  } finally {
    project.cleanup();
  }
}

describe('тестовые сценарии структурного графа', () => {
  it('учитывает импорт рабочим кодом даже при совпадении пути с тестовым каталогом', () => {
    const { corpus, id } = inspect({
      'app.ts':
        "import { grade } from './tests/grading';\nexport function result(){return grade(1);}",
      'tests/grading.ts': 'export function grade(n:number){ return n * 10; }',
    });
    expect(corpus.testIds.has(id('grade'))).toBe(false);
  });
  it('понимает импорты пространства имён и отмечает пропускаемый сценарий', () => {
    const { links, corpus } = inspect({
      'api.ts': 'export function ship(){ return 1; }',
      'safety.ts': [
        "import * as checks from 'vitest';",
        "import * as api from './api';",
        "checks.it.skip('sends once', () => checks.expect(api.ship()).toBe(1));",
      ].join('\n'),
    });
    expect(corpus.cases).toBe(1);
    expect(links('ship')).toMatchObject([{ title: 'it.skip — sends once', method: 'AST calls' }]);
  });

  it('отделяет тестовый модуль в Rust и сохраняет соседнюю рабочую функцию', () => {
    const { corpus, links, id } = inspect({
      'lib.rs': [
        'pub fn price() -> i32 { 17 }',
        '#[cfg(test)]',
        'mod tests {',
        '  use super::*;',
        '  #[test]',
        '  fn checking(){',
        '    assert_eq!(price(), 17);',
        '  }',
        '}',
      ].join('\n'),
    });
    expect(corpus.suites).toBe(1);
    expect(corpus.testIds.has(id('tests'))).toBe(true);
    expect(corpus.testIds.has(id('price'))).toBe(false);
    expect(links('price')).toMatchObject([
      { title: 'tests / checking', reliability: 'weak', testId: id('checking') },
    ]);
  });

  it('не путает библиотечную функцию test и обработчик тестового фреймворка', () => {
    const { corpus } = inspect({
      'utils.ts': 'export function test(tag:string, callback: () => void){callback()}',
      'activity.ts': "import {test} from './utils';\ntest('flags', () => verify());",
    });
    expect(corpus.testFiles.size).toBe(0);
    expect(corpus.cases).toBe(0);
  });

  it('различает вызов и упоминание псевдонима в заголовке на одной строке', () => {
    const { links } = inspect({
      'library.ts': 'export function place() { return 1; }',
      'worker.spec.ts':
        "import {place as save} from './library';\nit('writes',()=>expect(save()).toBe(1)); it('save unavailable',()=>expect(false).toBe(false));",
    });
    expect(links('place')).toMatchObject([
      { title: 'writes', reliability: 'strong' },
      { title: 'save unavailable', reliability: 'weak', method: 'import + имя сценария' },
    ]);
    expect(links('place')[0].text).not.toContain('unavailable');
    expect(links('place')[1].text).not.toContain('expect(save()');
  });

  it('связывает параметризованный тест с декларацией через реэкспорт и не считает затенение вызовом', () => {
    const { links, corpus } = inspect({
      'library.ts': 'export function place(n:number) { return n; }',
      'api.ts': "export {place as publish} from './library';",
      'worker.spec.ts': [
        "import {publish as send} from './api';",
        "it.each([1, 2])('writes %d', (value)=>expect(send(value)).toBe(value));",
        "it('stub',()=>{ const send = vi.fn(); send(3); expect(send).toHaveBeenCalled(); });",
      ].join('\n'),
    });
    expect(corpus.cases).toBe(2);
    expect(links('place')).toMatchObject([
      { title: 'writes %d', method: 'AST calls', reliability: 'strong' },
    ]);
  });

  it('отбирает многозначные связи через псевдонимы и отделяет действия соседних тестов', () => {
    const { corpus, links } = inspect({
      'library.ts':
        'export function price() { return 42; }\nexport function order(n: number) { return n; }',
      'checks.ts': [
        "import { it as check, describe, beforeEach, vi } from 'vitest';",
        "import { price as cost, order } from './library';",
        "describe('shop', () => {",
        '  beforeEach(() => resetDB());',
        "  check('buys', () => {",
        '    const spy = vi.fn();',
        '    const value = order(cost());',
        '    expect(value).toEqual(42);',
        '  });',
        "  check('refunds', () => expect(order(-1)).toEqual(-1));",
        '});',
      ].join('\n'),
    });
    expect(corpus.testFiles).toEqual(new Set(['checks.ts']));
    expect(corpus).toMatchObject({ suites: 1, cases: 2 });
    expect(links('order')).toHaveLength(2);
    expect(links('price')).toMatchObject([
      { title: 'shop / buys', fromLine: 5, toLine: 9, method: 'AST calls', reliability: 'strong' },
    ]);
    const text = links('price')[0].text;
    expect(text).toContain('beforeEach');
    expect(text).toContain('vi.fn');
    expect(text).toContain('order(cost())');
    expect(text).toContain('toEqual(42)');
    expect(text).not.toContain('refunds');
  });

  it('сохраняет границы больших сценариев даже при разделении на фрагменты', () => {
    const cases = Array.from(
      { length: 140 },
      (_, i) => "  it('case " + i + "', () => expect(fast(" + i + ')).toBe(' + i + '));',
    );
    const { corpus, links } = inspect({
      'library.ts':
        'export function fast(n: number){return n}\nexport function final(){return 900}',
      'library.spec.ts': [
        "import {fast,final} from './library';",
        "describe('batch',()=>{",
        ...cases,
        "  it('end',()=>{",
        '    const result=final();',
        '    // unrelated ' + 'y'.repeat(30000),
        '    expect(result).toBe(900);',
        '  });',
        '});',
      ].join('\n'),
    });
    expect(corpus.cases).toBe(141);
    expect(links('fast')).toHaveLength(140);
    expect(links('final')).toHaveLength(1);
    const link = links('final')[0];
    expect(link.text.length).toBeLessThanOrEqual(460);
    expect(link.text).toContain('result=final()');
    expect(link.text).toContain('expect(result).toBe(900)');
    expect(link.text).not.toMatch(/unrelated|fast/);
  });

  it('считает совпадение имени лишь предположением, не выбирает одного из тёзок', () => {
    const { links } = inspect({
      'billing.ts': 'export function reserve(){}\nexport function dispatch(){}',
      'cache.ts': 'export function dispatch(){}',
      'tests/worker.js': "it('reserve dispatch',()=>{ expect(1).toBe(1); });",
    });
    const found = links('reserve');
    expect(found).toMatchObject([{ reliability: 'weak', method: 'совпадение имени' }]);
    expect(found[0].confidence).toBeLessThanOrEqual(0.25);
    expect(links('dispatch')).toEqual([]);
  });

  it('учитывает подмену импортированного модуля, не приравнивает мок к прямой проверке', () => {
    const { links } = inspect({
      'storage.ts': 'export function save(){}',
      'worker.test.ts': [
        "import { save } from './storage';",
        "vi.mock('./storage', () => ({save: vi.fn()}));",
        "it('runs', () => { save(); expect(save).toHaveBeenCalled(); });",
      ].join('\n'),
    });
    expect(links('save')).toMatchObject([
      { reliability: 'weak', method: expect.stringContaining('mock') },
    ]);
    expect(links('save')[0].text).toContain("vi.mock('./storage'");
  });

  it('понимает методы Python unittest и отделяет код из примеров и комментариев', () => {
    const { corpus, links } = inspect({
      'library.py': 'def price():\n    return 17',
      'test_service.py': [
        'from library import price as cost',
        'class TestBilling:',
        '    def setUp(self):',
        '        self.store = Mock()',
        '    def test_charge(self):',
        '        result = cost()',
        '        assert result == 17',
      ].join('\n'),
      'example.ts':
        "// test('example', () => expect(1))\nexport const example=\"it('title', () => expect(1));\";",
    });
    expect(corpus.testFiles).toEqual(new Set(['test_service.py']));
    expect(links('price')).toMatchObject([
      { title: 'TestBilling / test_charge', reliability: 'strong' },
    ]);
    expect(links('price')[0].text).toContain('assert result == 17');
    expect(links('price')[0].text).toContain('Mock()');
  });

  it('оставляет производственные функции в смешанном Rust-модуле, а текстовое совпадение помечает слабым', () => {
    const { corpus, links, id } = inspect({
      'lib.rs': [
        'pub fn price() -> i32 { 17 }',
        '#[test]',
        'fn checks_price(){',
        '    assert_eq!(price(), 17);',
        '}',
      ].join('\n'),
    });
    expect(corpus.testFiles.size).toBe(0);
    expect(corpus.testIds.has(id('price'))).toBe(false);
    expect(corpus.testIds.has(id('checks_price'))).toBe(true);
    expect(links('price')).toMatchObject([{ title: 'checks_price', reliability: 'weak' }]);
  });

  it('сохраняет ограниченный контекст без грамматики и не связывает неразрешённый импорт по имени', () => {
    const { links } = inspect({
      'api.ts': 'export function deliver(){}',
      'tests/example.widget':
        "scenario 'sends' {\n  assert deliver()\n}\nscenario 'other' {\n  assert true\n}",
      'tests/missing.ts':
        "import {deliver} from './missing';\nit('deliver',()=>{expect(deliver()).toBe(2)});",
    });
    expect(links('deliver')).toMatchObject([{ title: 'sends', reliability: 'weak' }]);
    expect(links('deliver')[0].text).not.toContain('other');
  });
});
