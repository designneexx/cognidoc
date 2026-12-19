import { unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NodeGraph } from '@cognidoc/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { buildDependencyGraph } from '../system/graph/importGraph';
import { indexGraph } from '../system/nodeGraph/context';
import { prepareNodeFocus } from '../system/nodeGraph/focus';
import { investigateRelations } from '../system/nodeGraph/relations';
import { separateTests } from '../system/nodeGraph/selection';
import { buildNodeStructure, createNodeSyntaxIndex } from '../system/nodeGraph/structure';
import { readSelection } from '../system/orchestration/selected';
import { makeProject } from './fixture';

const files = {
  'amount.ts':
    "import { price } from './price';\nexport function amount(n: number) { return price(n) * 2; }",
  'price.ts':
    "import { rate } from './rates';\nexport function price(n: number) { return rate() * n; }",
  'rates.ts': 'export function rate() { return 37; }',
  'bill.ts': "import { amount } from './amount';\nexport function bill() { return amount(4); }",
  'submit.ts': "import { bill } from './bill';\nexport function submit() { return send(bill()); }",
  'amount.test.ts':
    "import { amount } from './amount';\nimport { it, expect } from 'vitest';\nit('double', () => expect(amount(1)).toBe(74));",
  'unrelated.ts': 'export function unrelated() { return 89; }',
};
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

async function publication(inputs: Record<string, string> = files, name = 'amount') {
  const { rootDir, cleanup } = makeProject(inputs);
  cleanups.push(cleanup);
  const { being, store, identity } = await readSelection({ rootDir, paths: Object.keys(inputs) });
  const syntax = createNodeSyntaxIndex();
  const run = { being, store, syntax };
  const dependencies = buildDependencyGraph(being, store, syntax);
  const { nodes, explicit, snippets } = buildNodeStructure(run, dependencies, 'demo');
  const nodeId = nodes.find((n) => n.name === name)!.id;
  const graph: NodeGraph = {
    version: 1,
    projectId: 'demo',
    nodes,
    explicit,
    hypotheses: [],
    limitations: [],
    documentation: [
      {
        id: nodeId,
        source: 'model',
        description: 'Старая карточка',
        sources: [nodeId],
        questions: [],
        significance: 'standalone',
      },
    ],
  };
  separateTests(run, graph, indexGraph(graph, snippets));
  graph.hypotheses = investigateRelations(nodes, snippets, explicit).hypotheses;
  return { rootDir, graph, nodeId, fileFingerprints: identity.fingerprints };
}

describe('адресный контекст визуализации', () => {
  it('идёт по рабочим вызовам в обе стороны, отделяет тест, гипотезу и старую карточку', async () => {
    const input = await publication();
    input.graph.hypotheses.push({
      id: 'event',
      from: input.nodeId,
      type: 'event',
      detail: 'возможная отправка в очередь',
      status: 'unresolved',
      evidence: [],
      confidence: 0.3,
      reasons: [],
    });
    const focus = await prepareNodeFocus(input);
    expect(focus.fileCount).toBe(6);
    const { context, limits } = focus.materialize();
    expect(context).toContain('2| export function amount');
    expect(context).toContain('bill → amount');
    expect(context).toContain('submit → bill');
    expect(context).toContain('price → rate');
    expect(context).toContain('return 37');
    expect(context).toContain('send(bill())');
    expect(context).toContain('expect(amount(1)).toBe(74)');
    expect(context).not.toMatch(/Потребитель.*amount\.test\.ts/);
    expect(context).toContain('Старая карточка');
    expect(context).toMatch(/Гипотеза.*возможная отправка в очередь/);
    expect(context).not.toContain('unrelated');
    expect(limits.join(' ')).toContain('могут существовать');
    expect(context.length).toBeLessThanOrEqual(24000);
  });
  it('сверяет зависимости, игнорирует посторонние правки и восстанавливает новые координаты', async () => {
    const input = await publication();
    const first = await prepareNodeFocus(input);
    writeFileSync(join(input.rootDir, 'unrelated.ts'), 'export const other = 1;');
    expect(await first.current()).toBe(true);
    writeFileSync(join(input.rootDir, 'rates.ts'), 'export function rate() { return 41; }');
    expect(await first.current()).toBe(false);
    const changed = await prepareNodeFocus(input);
    expect(changed.fingerprint).not.toBe(first.fingerprint);
    expect(changed.materialize().context).toContain('return 41');
    writeFileSync(
      join(input.rootDir, 'amount.ts'),
      '\n\n' + files['amount.ts'].replace('* 2', '* 3'),
    );
    const updated = (await prepareNodeFocus(input)).materialize();
    expect(updated.node.fromLine).toBe(4);
    expect(updated.context).toContain('price(n) * 3');
    expect(updated.context).not.toContain('Старая карточка');
    expect(updated.limits.join(' ')).toContain('изменились');
    writeFileSync(join(input.rootDir, 'amount.ts'), 'export function replaced() {}');
    expect((await prepareNodeFocus(input)).materialize).toThrow(/Обновите граф/);
  });
  it('отмечает недоступную зависимость, без самого узла останавливается', async () => {
    const input = await publication();
    unlinkSync(join(input.rootDir, 'price.ts'));
    const { context, limits } = (await prepareNodeFocus(input)).materialize();
    expect(limits.join(' ')).toContain('Недоступно файлов контекста');
    expect(context).not.toContain('return rate() * n');
    unlinkSync(join(input.rootDir, 'amount.ts'));
    await expect(prepareNodeFocus(input)).rejects.toThrow();
  });
  it('не исследует структурные контейнеры, чужие, неоднозначные и неизвестные узлы', async () => {
    const input = await publication();
    const node = input.graph.nodes.find((n) => n.id === input.nodeId)!;
    for (const id of ['missing', input.graph.nodes.find((n) => n.kind === 'файл')!.id])
      await expect(prepareNodeFocus({ ...input, nodeId: id })).rejects.toThrow(
        'локальную сущность',
      );
    node.external = true;
    await expect(prepareNodeFocus(input)).rejects.toThrow('локальную сущность');
    node.external = false;
    input.graph.nodes.push({ ...node });
    await expect(prepareNodeFocus(input)).rejects.toThrow('локальную сущность');
  });
  it('ограничивает широкий граф и учитывает настройку глубины', async () => {
    const many = Object.fromEntries(
      Array.from({ length: 60 }, (_, i) => [
        'use' + i + '.ts',
        "import { amount } from './amount';\nexport function use" + i + '() { return amount(5); }',
      ]),
    );
    const input = await publication({ ...files, ...many });
    const focus = await prepareNodeFocus({ ...input, settings: { nodeGraph: { maxDepth: 0 } } });
    expect(focus.fileCount).toBeLessThanOrEqual(9);
    const { context, limits } = focus.materialize();
    expect(limits.join(' ')).toContain('не поместилась');
    expect(context).not.toContain('return 37');
    expect(context).not.toContain('Переход 2');
  });
  it('проверяет передачу результата через реэкспорт и не выводит её из одного импорта', async () => {
    const input = await publication({
      'value.ts': 'export function amount() { return 33; }',
      'barrel.ts': "export {amount} from './value';",
      'caller.ts': [
        "import {amount} from './barrel';",
        "import {save} from './save';",
        'export function submit() {',
        '  const value = amount();',
        '  save(value);',
        '}',
      ].join('\n'),
      'save.ts': 'export function save(n: number){ return store.write(n); }',
    });
    const { context } = (await prepareNodeFocus(input)).materialize();
    expect(context).toContain('submit → amount');
    expect(context).toContain('save(value)');
    expect(context).toContain('store.write(n)');
  });
  it('показывает строки HTTP-обработчика как свидетельство и сверяет их при правках', async () => {
    const input = await publication(
      {
        'client.ts': "export function loadOrders(){ return fetch('/orders'); }",
        'api.ts': "app.get('/orders', listOrders);",
      },
      'loadOrders',
    );
    const focus = await prepareNodeFocus(input);
    const { context } = focus.materialize();
    expect(context).toContain('Гипотеза http');
    expect(context).toContain("1| app.get('/orders', listOrders)");
    writeFileSync(join(input.rootDir, 'api.ts'), "app.get('/reports', listReports);");
    expect(await focus.current()).toBe(false);
    const next = (await prepareNodeFocus(input)).materialize();
    expect(next.context).not.toContain("1| app.get('/orders'");
    expect(next.context).toContain('Гипотеза снимка, перепроверить');
  });

  it('использует и адаптеры других языков', async () => {
    const input = await publication(
      { 'totals.py': 'def subtotal(items):\n    return sum(items)\n' },
      'subtotal',
    );
    expect((await prepareNodeFocus(input)).materialize().context).toContain('return sum(items)');
  });
});
