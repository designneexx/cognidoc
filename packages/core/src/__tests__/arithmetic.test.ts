import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LlmRequest, NodeGraph } from '@cognidoc/contracts';
import { describe, expect, it, vi } from 'vitest';
import { architectFinalSpec, architectSketchSpec } from '../authors/architect';
import { curriculumSpec } from '../authors/curriculum';
import { generate } from '../index';
import { FileStore } from '../system/being/fileStore';
import { scanBeing } from '../system/being/fsScanner';
import type { Documentation } from '../system/emit/documentation';
import { buildDependencyGraph } from '../system/graph/importGraph';
import { createInMemoryStorage } from '../system/io/fsStorage';
import { stubFromShape } from '../system/io/json';
import { detectArithmeticAnomalies } from '../system/nodeGraph/arithmetic';
import { indexGraph } from '../system/nodeGraph/context';
import { buildNodeStructure } from '../system/nodeGraph/structure';
import { prepareNodeSyntax } from '../system/nodeGraph/structureCache';
import { buildTestCorpus } from '../system/nodeGraph/testCorpus';
import { makeProject } from './fixture';

vi.mock('../system/io/logger', async (original) => ({
  ...(await original<object>()),
  output: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  phase: vi.fn(),
  step: vi.fn(),
  itemDone: vi.fn(),
}));

const sample = `function calcDiscount(cost, discount) {
  return cost / discount;
}

function getCostForCar() {
  const carCost = 1000;
  const discount = 0.25;
  const resultDiscount = 1 / discount;
  return calcDiscount(carCost, resultDiscount);
}

function getOtherFuncCostForCar() {
  const carCost = 1000;
  const discount = 0.25;
  return calcDiscount(carCost, discount);
}

const carCost1 = getCostForCar();
const carCost2 = getOtherFuncCostForCar();
console.log({ carCost1, carCost2 });`;

async function analyse(source: string, path = 'prices.js') {
  const project = makeProject({ [path]: source });
  try {
    const being = scanBeing(project.rootDir, { hardFileCharLimit: 400_000 });
    const store = new FileStore(24_000, 12_000);
    const storage = createInMemoryStorage();
    async function run() {
      const syntax = await prepareNodeSyntax(being, store, storage, true);
      const run = { being, store, syntax };
      const result = buildNodeStructure(run, buildDependencyGraph(being, store, syntax), 'auto');
      const graph: NodeGraph = {
        version: 1,
        projectId: 'auto',
        nodes: result.nodes,
        explicit: result.explicit,
        hypotheses: [],
        documentation: [],
        limitations: [],
      };
      const ctx = indexGraph(graph, result.snippets);
      ctx.tests = buildTestCorpus(run, graph, ctx);
      for (const node of result.nodes) if (ctx.tests.testIds.has(node.id)) node.test = true;
      return detectArithmeticAnomalies(run, graph, ctx);
    }
    const signals = await run();
    expect(await run()).toEqual(signals);
    return signals;
  } finally {
    project.cleanup();
  }
}

describe('семантическая аномалия численного расчёта', () => {
  it('в fast сохраняет сигнал в компактный граф, повтор не вызывает модель, правка снимает сигнал', async () => {
    const { rootDir, cleanup } = makeProject({ 'prices.js': sample });
    const complete = vi.fn(async ({ role, system }: LlmRequest) => {
      const spec =
        role === 'architect'
          ? system.includes('Команда вернула')
            ? architectFinalSpec
            : architectSketchSpec
          : role === 'methodologist'
            ? curriculumSpec
            : undefined;
      const text = spec ? JSON.stringify(stubFromShape(spec.shape, role)) : '# Обзор';
      return { text, model: 'test', finishReason: 'stop' };
    });
    async function generateFast() {
      const progress = await generate({
        targetDir: rootDir,
        help: false,
        overrides: { mode: 'fast' },
        settings: {
          nodeGraph: { enabled: true, retainStructure: false },
          models: { fast: 'test' },
          responseFormat: 'json',
          useCache: true,
          llm: { nodeResearchKey: 'test', complete },
        },
      });
      const doc = JSON.parse(readFileSync(progress.documentPath, 'utf8')) as Documentation;
      expect(doc.generation).toMatchObject({ complete: true, structuralOnly: true });
      return { progress, graph: doc.nodeGraph! };
    }
    try {
      const { graph } = await generateFast();
      expect(complete.mock.calls.map(([request]) => request.role)).toEqual([
        'architect',
        'architect',
        'methodologist',
        'writer',
      ]);
      expect(graph.anomalies).toHaveLength(1);
      const [signal] = graph.anomalies!;
      expect(signal).toMatchObject({
        id: expect.any(String),
        kind: 'arithmetic',
        basis: 'naming',
        observation: expect.stringMatching(/1000, 4\) = 250.*1000, 0\.25\) = 4000/),
        expectation: expect.stringContaining('скидк'),
        missing: expect.arrayContaining([expect.any(String)]),
        alternatives: expect.arrayContaining([expect.any(String)]),
      });
      expect(signal.evidence).toHaveLength(3);
      for (const item of signal.evidence) {
        const node = graph.nodes.find((n) => n.id === item.nodeId);
        expect(node).toMatchObject({ relPath: 'prices.js', hash: item.fingerprint });
      }
      complete.mockClear();
      const second = await generateFast();
      expect(second.progress.reused).toBe(true);
      expect(second.graph.anomalies).toEqual(graph.anomalies);
      expect(complete).not.toHaveBeenCalled();
      writeFileSync(
        join(rootDir, 'prices.js'),
        sample.replace('cost / discount', 'cost / (1 + discount)'),
      );
      const changed = await generateFast();
      expect(changed.progress.reused).toBeUndefined();
      expect(changed.graph.anomalies).toEqual([]);
    } finally {
      cleanup();
    }
  }, 30_000);

  it('не смешивает цитаты и узлы нескольких объявлений одной строки', async () => {
    const oneLine =
      sample.split('const carCost1')[0].replaceAll('\n', ' ') + ' const extra = "лишний текст";';
    const [signal] = await analyse(oneLine);
    expect(signal.evidence).toHaveLength(3);
    expect(new Set(signal.evidence.map((e) => e.nodeId)).size).toBe(3);
    for (const e of signal.evidence) {
      expect(e).toMatchObject({ fromLine: 1, toLine: 1 });
      expect(e.excerpt).not.toContain('extra');
      expect(e.excerpt.match(/function/g)).toHaveLength(1);
    }
  });

  it('сравнивает потребителей, цитирует точные строки и оставляет назначение открытым', async () => {
    const signals = await analyse(sample);
    expect(signals).toHaveLength(1);
    const [signal] = signals;
    expect(signal).toMatchObject({ kind: 'arithmetic', basis: 'naming' });
    expect(signal.observation).toContain('getCostForCar() → calcDiscount(1000, 4) = 250');
    expect(signal.observation).toContain(
      'getOtherFuncCostForCar() → calcDiscount(1000, 0.25) = 4000',
    );
    expect(signal.expectation).toContain('Если');
    expect(signal.alternatives.length).toBeGreaterThan(0);
    expect(signal.evidence.map((e) => [e.fromLine, e.toLine])).toEqual([
      [1, 3],
      [5, 10],
      [12, 16],
    ]);
    for (const e of signal.evidence) {
      expect(e.role).toBe('observation');
      expect(e.excerpt).toBe(
        sample
          .split('\n')
          .slice(e.fromLine - 1, e.toLine)
          .join('\n'),
      );
    }
  });

  it('понимает параметры TS, стрелки, перестановку аргументов и составные выражения', async () => {
    const source = `export const convert = (rebate: number, price: number): number => price / rebate;
export function quote(): number {
  const x = 0.5;
  return convert((x - 0.25), +2 * (10 + 40));
}`;
    expect((await analyse(source, 'quote.ts'))[0]?.observation).toContain(
      'convert(0.25, 100) = 400',
    );
  });

  it('распознаёт переданный через константу результат и подсказки в аргументах', async () => {
    const source = `const apply = (a, b) => a / b;
const total = () => {
  const price = 30, rebate = 0.2;
  const result = apply(price, rebate);
  return result;
};`;
    expect((await analyse(source))[0]?.observation).toContain('apply(30, 0.2) = 150');
  });

  it.each([
    ['обычное снижение цены', sample.replace('cost / discount', 'cost / (1 + discount)')],
    ['нет семантики скидки', sample.replaceAll(/discount/gi, 'ratio')],
    ['неизвестный аргумент', sample.replaceAll('0.25', 'settings.rate')],
    ['деление на ноль', sample.replaceAll('0.25', '0')],
    ['нечисловой литерал', sample.replaceAll('0.25', '"0.25"')],
    ['условный переход', sample.replace('return cost', 'if (discount < 1) return 0; return cost')],
    ['побочный эффект', sample.replace('return cost', 'globalThis.didRun = true; return cost')],
    ['переопределение привязки', sample + '\ncalcDiscount = (x, y) => x * y;'],
    ['асинхронный результат', 'async ' + sample],
    ['незавершённый исходник', sample + '\nfunction other('],
  ])('пропускает сценарий «%s»', async (_, source) => {
    expect(await analyse(source)).toEqual([]);
  });

  it('не выдаёт расчёт в тестовой фикстуре за рабочий вызов', async () => {
    expect(await analyse(sample, 'prices.test.js')).toEqual([]);
  });
});
