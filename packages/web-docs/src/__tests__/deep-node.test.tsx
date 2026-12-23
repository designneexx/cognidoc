import type { DeepNodePlan } from '@cognidoc/contracts';
import { estimateDeepNodeResearch } from '@cognidoc/contracts/deep-node';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { planDeepNode, runDeepNode, stopDeepNode } from '../ask/deepNode';
import { DeepNodePanel, DeepNodeResult, DeepPreview } from '../components/DeepNodePanel';

const target = { nodeId: 'jsModule', generatedAt: '2026-12-19T00:00:00.000Z' };
const node = {
  id: target.nodeId,
  name: target.nodeId,
  kind: 'функция',
  fromLine: 45,
  toLine: 150,
  relPath: 'adapters.ts',
};
const plan: DeepNodePlan = {
  root: { ...node, role: 'root', depth: 0 },
  nodes: [
    { ...node, id: 'facts', name: 'TreeFacts', role: 'direct', depth: 1 },
    { ...node, id: 'type', name: 'Binding', role: 'indirect', depth: 2 },
    { ...node, id: 'call', name: 'consume', relPath: 'src/use.ts', role: 'consumer', depth: 2 },
  ],
  links: [],
  version: 'snapshot',
  limitations: ['Снимок проекта'],
};
const request = {
  ...target,
  version: plan.version,
  selected: ['facts', 'type'],
  runId: '433d2b3d-209f-46cb-92e6-3e82a149894b',
};
const stage = {
  type: 'stage',
  stage: 'writer',
  note: 'Пишу статью.',
  step: 5,
  total: 6,
  tokens: 1200,
};
const done = {
  type: 'done' as const,
  nodeId: target.nodeId,
  markdown: '# Разбор',
  cached: false,
  tokens: 2200,
};
const stopped = { ...done, type: 'stopped' as const, markdown: 'Проверенные материалы' };
const partial = {
  ...done,
  type: 'partial' as const,
  markdown: '## Карта покрытия\nНедостаточно доказательств.',
};
const signal = new AbortController().signal;
const frame = (event: object) => 'data: ' + JSON.stringify(event) + '\r\n\r\n';

function preview(ids: string[], data?: DeepNodePlan) {
  return renderToStaticMarkup(
    <DeepPreview
      plan={data}
      selected={new Set(ids)}
      onChange={vi.fn()}
      onCancel={vi.fn()}
      onStart={vi.fn()}
    />,
  );
}

afterEach(() => vi.unstubAllGlobals());

describe('подтверждение глубокого разбора', () => {
  it('до запроса плана видна только первая кнопка, во время загрузки подтверждение недоступно', () => {
    const html = renderToStaticMarkup(<DeepNodePanel {...target} />);
    expect(html).toContain('Глубокий разбор');
    expect(html).not.toContain('Все равно продолжить');
    const loading = preview([]);
    expect(loading).toMatch(/disabled="".*Все равно продолжить/);
    expect(loading).toContain('стоить дорого');
  });

  it('показывает граф и группирует файлы без WebGL, пересчитывает оценку и учитывает центр', () => {
    const selected = plan.nodes.map((n) => n.id);
    const html = preview(selected, plan);
    expect(html).toContain('3D-граф зависимостей');
    expect(html).toContain('Снимок проекта');
    expect(html).toContain('Потребитель · ур. 2');
    expect(html).toContain('Прямая зависимость');
    expect(html).toContain('Зависимость · ур. 2');
    expect(html).toContain('TreeFacts');
    expect(html).toContain('src/use.ts');
    expect(html.match(/class="deep-node__file"/g)).toHaveLength(2);
    // Два файла, три узла. Центральный узел не снимается флажком.
    expect(html.match(/checked=""/g)).toHaveLength(5);
    expect(html).toContain('<dt>Файлы</dt><dd>2</dd>');
    expect(html).toContain('<dt>Узлы</dt><dd>4</dd>');
    const reduced = preview([], plan);
    expect(reduced).toContain('<dt>Файлы</dt><dd>1</dd>');
    expect(reduced).toContain('<dt>Узлы</dt><dd>1</dd>');
    const amount = estimateDeepNodeResearch(plan, new Set(selected)).tokens.toLocaleString('ru-RU');
    expect(html).toContain(amount);
    expect(reduced).not.toContain(amount);
    expect(reduced).not.toContain('checked=""');
  });

  it('работает и при отсутствии зависимостей', () => {
    const html = preview([], { ...plan, nodes: [] });
    expect(html).toContain('только основной узел');
    expect(html).toContain('3D-граф зависимостей');
    expect(html).not.toContain('disabled');
  });
  it('показывает путь до потребителя дальше второго уровня', () => {
    const html = preview(['call'], {
      ...plan,
      nodes: [
        { ...plan.nodes[2]!, depth: 7 },
        { ...plan.nodes[0]!, role: 'context' },
      ],
    });
    expect(html).toContain('Потребитель · ур. 7');
    expect(html).toContain('Смежный вызов потребителя');
    expect(html).not.toContain('до двух уровней');
  });
});

describe('граф плана после глубокого разбора', () => {
  it.each([done, { ...done, cached: true }, stopped, { ...stopped, markdown: '' }, partial])(
    'сохраняет выбор и доступ к графу перед материалами (%#)',
    (result) => {
      const html = renderToStaticMarkup(
        <DeepNodeResult plan={plan} request={request} result={result} />,
      );
      expect(html).toContain('class="deep-node__report" open=""');
      expect(html).toContain('3D-граф зависимостей');
      expect(html).toContain('data-readonly="true"');
      expect(html).toContain('выбрано 2 из 3');
      expect(html).toContain('src/use.ts');
      expect(html).toContain('consume');
      expect(html.match(/disabled=""/g)).toHaveLength(5);
      expect(html.match(/checked=""/g)).toHaveLength(3);
      expect(html).not.toMatch(/Все равно продолжить|Выбрать все|Снять все/);
      if (result.type === 'partial') {
        expect(html).toContain('не удалось подтвердить');
        expect(html).toContain('не сохранён в кэше');
        expect(html).toContain('Карта покрытия');
      }
      if (result.markdown)
        expect(html.indexOf('visualization__markdown')).toBeGreaterThan(html.indexOf('deep-graph'));
      else expect(html).toContain('не успел собрать');
    },
  );
  it('сохраняет граф одного центра', () => {
    const html = renderToStaticMarkup(
      <DeepNodeResult
        plan={{ ...plan, nodes: [] }}
        request={{ ...request, selected: [] }}
        result={done}
      />,
    );
    expect(html).toContain('jsModule');
    expect(html).toContain('3D-граф зависимостей');
    expect(html).not.toContain('Список по файлам');
  });
});

describe('поток глубокого разбора', () => {
  it('возвращает неполный документ после проверки глубины без повторного запроса', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(frame(stage) + frame(partial)));
    vi.stubGlobal('fetch', fetch);
    await expect(runDeepNode(request, signal, vi.fn())).resolves.toEqual(partial);
    expect(fetch).toHaveBeenCalledOnce();
  });
  it('план и запуск отправляются отдельно, в запуск входят версия и выбранные id', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json(plan))
      .mockResolvedValueOnce(new Response(frame(stage) + frame(done)));
    vi.stubGlobal('fetch', fetch);
    await expect(planDeepNode(target, signal)).resolves.toEqual(plan);
    expect(fetch).toHaveBeenCalledOnce();
    const onStage = vi.fn();
    await expect(runDeepNode(request, signal, onStage)).resolves.toEqual(done);
    expect(onStage).toHaveBeenCalledWith(stage);
    expect(
      fetch.mock.calls.map(([url, init]) => [url, init.method, JSON.parse(init.body)]),
    ).toEqual([
      ['/api/node-research/deep/plan', 'POST', target],
      ['/api/node-research/deep', 'POST', request],
    ]);
  });

  it.each([
    [true, stopped],
    [true, { ...stopped, markdown: '', tokens: 0 }],
    [false, done],
  ] as const)('дожидается документа после команды остановки (%#)', async (accepted, terminal) => {
    let send!: (event: object) => void;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        send = (event) => controller.enqueue(new TextEncoder().encode(frame(event)));
      },
    });
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(stream))
      .mockResolvedValueOnce(Response.json({ stopped: accepted }));
    vi.stubGlobal('fetch', fetch);
    const run = runDeepNode(request, signal, vi.fn());
    await stopDeepNode(request.runId, signal);
    expect(fetch.mock.calls[1]?.[0]).toBe('/api/node-research/deep/stop');
    expect(JSON.parse(fetch.mock.calls[1]?.[1].body)).toEqual({ runId: request.runId });
    send(terminal);
    await expect(run).resolves.toEqual(terminal);
  });

  it.each([
    [frame(stage), 'Связь прервалась'],
    [frame({ ...done, nodeId: 'other' }), 'выбранного узла'],
    [frame({ ...partial, nodeId: 'other' }), 'выбранного узла'],
    [frame({ ...done, markdown: ' ' }), 'выбранного узла'],
    [frame({ type: 'error', message: 'Снимок устарел' }), 'Снимок устарел'],
  ])('после ошибки или разрыва потока не дублирует запуск (%#)', async (body, message) => {
    const fetch = vi.fn().mockResolvedValue(new Response(body));
    vi.stubGlobal('fetch', fetch);
    await expect(runDeepNode(request, signal, vi.fn())).rejects.toThrow(message);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('не отдаёт события покинутого узла', async () => {
    const controller = new AbortController();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(frame(stage) + frame(done))));
    const notify = vi.fn();
    const run = runDeepNode(request, controller.signal, notify);
    controller.abort();
    await expect(run).rejects.toMatchObject({ name: 'AbortError' });
    expect(notify).not.toHaveBeenCalled();
  });

  it('показывает ошибку плана и отклоняет граф другого узла', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(Response.json({ error: 'Граф изменился' }, { status: 409 }))
        .mockResolvedValueOnce(Response.json({ ...plan, root: { ...node, id: 'other' } })),
    );
    await expect(planDeepNode(target, signal)).rejects.toThrow('Граф изменился');
    await expect(planDeepNode(target, signal)).rejects.toThrow('граф выбранного узла');
  });
});
