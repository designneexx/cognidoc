import type {
  AnomalyFinding,
  AnomalyReport,
  AnomalySignal,
  AnomalyTurn,
} from '@cognidoc/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WikiRoutes } from '../App';
import { investigateAnomaly, loadAnomalies } from '../ask/anomalies';
import { AnomalyConflict, anomalyHistory, searchAnomalies } from '../ask/anomalyChat';
import { AnomalyCard } from '../components/AnomalyCard';
import { AnomalyExchange } from '../components/AnomalyChat';
import { Sidebar } from '../components/Sidebar';

const generatedAt = '2026-12-24T12:00:00Z';
const world = {
  universe: 'Demo',
  galaxies: ['host', 'orders'].map((galaxyName) => ({ galaxyName, tags: [] })),
};
const source = {
  id: 'E1',
  projectId: 'shop',
  nodeId: 'discount',
  relPath: 'src/cost.ts',
  fromLine: 4,
  toLine: 10,
  excerpt: 'return cost / discount;',
  role: 'observation' as const,
  fingerprint: 'version',
};
const item: AnomalySignal = {
  id: 'signal1',
  kind: 'arithmetic',
  title: 'Два способа подсчёта',
  observation: 'Получается 250 и 4000.',
  expectation: 'Возможно, цена должна уменьшаться.',
  basis: 'naming',
  missing: ['Нужен действующий контракт'],
  alternatives: ['Разные показатели'],
  evidence: [source, { ...source, id: 'E2', projectId: 'external', role: 'context' }],
};
const finding: AnomalyFinding = {
  statement: 'Расчёт',
  status: 'supported',
  reason: 'Проверено по коду.',
  evidence: ['E1'],
};
const report: AnomalyReport = {
  id: item.id,
  generatedAt,
  checkedAt: '2026-12-24T12:05:00Z',
  status: 'inconclusive',
  behavior: finding,
  expectation: { ...finding, status: 'insufficient_evidence' },
  defect: { ...finding, status: 'insufficient_evidence' },
  cause: { ...finding, status: 'unverified' },
  evidence: [{ ...source, freshness: 'stale' }],
  alternatives: [],
  missing: ['Проверьте условия'],
  calls: 2,
  elapsedMs: 3000,
  tokenCeiling: 900,
};
const request = {
  id: item.id,
  generatedAt,
  galaxyName: 'orders',
  question: '  Почему 4000? ',
  expectation: ' ',
};

afterEach(() => vi.unstubAllGlobals());

describe('Аномалии', () => {
  it.each([undefined, world])(
    'открывает отдельную страницу без активного чата, мир %j',
    (scope) => {
      const html = renderToStaticMarkup(
        <MemoryRouter initialEntries={['/anomalies?galaxy=orders']}>
          <Sidebar world={scope} />
          <WikiRoutes world={scope} />
        </MemoryRouter>,
      );
      expect(html).toContain('<h1>Аномалии</h1>');
      expect(html.match(/aria-current="page"/g)).toHaveLength(1);
      expect(html).not.toContain('ask__form');
      expect(html).toContain('Загружаю данные');
      expect(html.indexOf('Чат поиска аномалий')).toBeGreaterThan(0);
      expect(html.indexOf('Найти аномалии')).toBeLessThan(html.indexOf('Сигналы при генерации'));
      expect(html).toContain('Вопрос о возможной ошибке');
      if (scope) {
        expect(html).toContain('<h2>orders</h2>');
        expect(html).not.toContain('<h2>host</h2>');
      }
    },
  );
  it('переходит из галактики в её список', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/galaxy/orders']}>
        <Sidebar world={world} />
      </MemoryRouter>,
    );
    expect(html).toContain('href="/anomalies?galaxy=orders"');
  });
  it('не отправляет ручную гипотезу из мира без явного выбора галактики', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/anomalies?nodeId=discount&generatedAt=now']}>
        <WikiRoutes world={world} />
      </MemoryRouter>,
    );
    expect(html).toContain('Выберите узел в актуальном графе');
    expect(html).not.toContain('Загружаю данные');
  });
  it('загружает вручную выбранный узел и требует явное утверждение', async () => {
    const manual = { ...item, kind: 'manual' as const, id: 'node:foo/bar' };
    const fetch = vi.fn().mockResolvedValueOnce(
      Response.json({
        projectId: 'shop',
        generatedAt,
        collected: true,
        signals: [manual],
        reports: [],
      }),
    );
    vi.stubGlobal('fetch', fetch);
    const { signal } = new AbortController();
    await loadAnomalies('orders', signal, 'foo/bar');
    expect(fetch).toHaveBeenCalledWith('/api/anomalies?galaxyName=orders&nodeId=foo%2Fbar', {
      signal,
    });
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <AnomalyCard item={manual} generatedAt={generatedAt} projectId="shop" onResult={vi.fn()} />
      </MemoryRouter>,
    );
    expect(html).toContain('Проверяемое утверждение');
    expect(html).toMatch(/<textarea[^>]*required/);
    expect(html).toMatch(/<button type="submit" disabled/);
  });
  it('отличает гипотезу от дефекта, исключает ссылки в местный граф у внешнего контракта', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <AnomalyCard
          item={item}
          projectId="shop"
          generatedAt={generatedAt}
          galaxyName="orders"
          onResult={vi.fn()}
        />
      </MemoryRouter>,
    );
    expect(html).toContain('Гипотеза');
    expect(html).toContain('Получается 250 и 4000');
    expect(html).toContain('по именам в коде');
    expect(html).toContain('Без него можно проверить только поведение кода');
    expect(html).toContain('Нужен действующий контракт');
    expect(html).not.toContain('Дефект подтверждён');
    expect(html).toContain('href="/galaxy/orders?file=src%2Fcost.ts&amp;line=4"');
    expect(html).toContain('external / src/cost.ts:4–10');
    expect(html.match(/Граф файла/g)).toHaveLength(1);
  });
  it('показывает независимые выводы о поведении, ожидании и причине и дату сверки', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <AnomalyCard
          item={item}
          projectId="shop"
          generatedAt={generatedAt}
          report={report}
          onResult={vi.fn()}
        />
      </MemoryRouter>,
    );
    for (const text of [
      'Остались вопросы',
      'Причина сбоя',
      'Подтверждено',
      'Не проверено',
      'Мало данных',
      'Устарел',
      report.checkedAt,
      'до 900 токенов',
      'Проверить снова',
    ])
      expect(html).toContain(text);
    expect(html).toContain('href="/visualization?file=src%2Fcost.ts"');
  });
  it('загружает отчёт только нужной публикации и при запросе сохраняет цель и отмену', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({
          projectId: 'shop',
          generatedAt,
          signals: [item],
          reports: [{ ...report, generatedAt: 'old' }, report],
        }),
      )
      .mockResolvedValueOnce(Response.json(report))
      .mockResolvedValueOnce(Response.json({ ...report, id: 'other' }));
    vi.stubGlobal('fetch', fetch);
    const { signal } = new AbortController();
    expect((await loadAnomalies('orders', signal)).reports).toEqual([report]);
    expect(fetch).toHaveBeenCalledWith('/api/anomalies?galaxyName=orders', { signal });
    expect(await investigateAnomaly(request, signal)).toEqual(report);
    expect(fetch.mock.calls[1]?.[0]).toBe('/api/anomalies/investigate');
    expect(fetch.mock.calls[1]?.[1].signal).toBe(signal);
    expect(JSON.parse(fetch.mock.calls[1]?.[1].body)).toEqual({
      id: item.id,
      generatedAt,
      galaxyName: 'orders',
      question: 'Почему 4000?',
    });
    await expect(investigateAnomaly(request, signal)).rejects.toThrow('другому сигналу');
  });
});

const suggestion = { ...item, kind: 'manual' as const, id: 'node:discount' };
const turn: AnomalyTurn = {
  question: 'Откуда растёт цена?',
  createdAt: '2026-12-24T12:09:00Z',
  calls: 2,
  elapsedMs: 5000,
  tokenCeiling: 8500,
  results: [
    {
      galaxyName: 'orders',
      projectId: 'shop',
      generatedAt,
      summary: 'Проверьте расчёт цены.',
      partial: true,
      paths: [source.relPath],
      signals: [suggestion],
    },
  ],
};
function stream(...events: object[]) {
  return new Response(events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join(''));
}

describe('Поиск аномалий по вопросу', () => {
  const scope = { world, galaxyName: 'orders' };
  const history = { revision: 5, turns: [turn] };
  it('показывает проверенное наблюдение и ход поиска без гипотез, сверяет цитату в том же шаге и галактике', async () => {
    const snapshot = structuredClone(turn);
    const result = snapshot.results[0]!;
    result.signals = [];
    result.summary = 'Нет гипотез';
    result.audit = {
      maxFiles: 10,
      maxRounds: 2,
      steps: [
        {
          stage: 'inspect',
          outcome: 'ok',
          calls: 1,
          elapsedMs: 500,
          fragments: [
            {
              id: 'S1',
              node: 'calcDiscount',
              path: source.relPath,
              fromLine: 4,
              toLine: 6,
              chars: 85,
              partial: true,
            },
          ],
          reads: [{ path: 'consumer.ts', status: 'rounds', via: 'request' }],
          checks: [
            {
              status: 'refuted',
              statement: 'Сумма умножается',
              reason: 'В коде деление',
              evidence: { source: 'S1', quote: source.excerpt, fromLine: 5, toLine: 5 },
            },
            { status: 'rejected', statement: 'Гипотеза 2', reason: 'Нет такой цитаты' },
          ],
        },
      ],
    };
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <AnomalyExchange turn={snapshot} latest />
      </MemoryRouter>,
    );
    expect(html).toContain('Оценки модели по коду');
    expect(html).toContain('Опровергнуто');
    expect(html).toContain('В коде деление');
    expect(html).toContain('Журнал поиска');
    expect(html).toContain('часть узла');
    expect(html).toContain('Достигнут лимит кругов');
    expect(html).toContain('consumer.ts');
    expect(html).toContain('Нет такой цитаты');
    expect(html).toContain('src/cost.ts:4–6');
    expect(html).toContain('/galaxy/orders?file=src%2Fcost.ts&amp;line=5');
    expect(html).not.toContain('Дефект подтверждён');
    const data = { revision: 5, turns: [snapshot] };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json(data)),
    );
    const { signal } = new AbortController();
    expect(await anomalyHistory(scope, signal)).toEqual(data);
    result.audit.steps[0]!.checks[0]!.evidence!.source = 'S2';
    await expect(anomalyHistory(scope, signal)).rejects.toThrow('повреждён');
  });
  it('помечает неполную выборку и предлагает проверку гипотезы с пустым требованием', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <AnomalyExchange turn={turn} latest />
      </MemoryRouter>,
    );
    expect(html).toContain(turn.question);
    expect(html).toContain('Неполная выборка');
    expect(html).toContain('orders');
    expect(html).toContain('/galaxy/orders?file=src%2Fcost.ts');
    expect(html).toContain(source.excerpt);
    expect(html).toContain('Что проверить');
    expect(html).toContain('Другие объяснения');
    expect(html).toContain(suggestion.observation + '</textarea>');
    expect(html).toMatch(/aria-label="Ожидаемое поведение"[^>]*><\/textarea>/);
    expect(html).not.toContain('Дефект подтверждён');
    expect(html).toContain(turn.createdAt);
    expect(html).toContain(generatedAt);
  });

  it('загружает, продолжает и очищает только выбранную историю с проверкой версии', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ revision: 4, turns: [] }))
      .mockResolvedValueOnce(
        stream({ type: 'stage', note: 'Изучаю расчёт' }, { type: 'done', ...history }),
      )
      .mockResolvedValueOnce(Response.json({ revision: 6, turns: [] }));
    vi.stubGlobal('fetch', fetch);
    const { signal } = new AbortController();
    const progress = vi.fn();
    const first = await anomalyHistory(scope, signal);
    const next = await searchAnomalies(
      scope,
      first.revision,
      '  ' + turn.question,
      signal,
      progress,
    );
    expect(next).toEqual(history);
    expect(progress).toHaveBeenCalledWith('Изучаю расчёт');
    expect((await anomalyHistory(scope, signal, next.revision)).turns).toEqual([]);
    expect(fetch).toHaveBeenNthCalledWith(1, '/api/anomalies/chat?galaxyName=orders', {
      method: 'GET',
      signal,
    });
    expect(fetch).toHaveBeenNthCalledWith(
      2,
      '/api/anomalies/chat',
      expect.objectContaining({ method: 'POST', signal }),
    );
    expect(JSON.parse(fetch.mock.calls[1]?.[1].body)).toEqual({
      question: turn.question,
      revision: 4,
      galaxyName: 'orders',
    });
    expect(fetch).toHaveBeenNthCalledWith(3, '/api/anomalies/chat?galaxyName=orders&revision=5', {
      method: 'DELETE',
      signal,
    });
  });

  it('не переносит галактики между разными областями чата', async () => {
    const fetch = vi.fn().mockImplementation(async () => Response.json(history));
    vi.stubGlobal('fetch', fetch);
    const { signal } = new AbortController();
    expect(await anomalyHistory({ world }, signal)).toEqual(history);
    await expect(anomalyHistory({ world, galaxyName: 'host' }, signal)).rejects.toThrow('области');
    await expect(anomalyHistory({}, signal)).rejects.toThrow('области');
    await expect(anomalyHistory({ world: { ...world, galaxies: [] } }, signal)).rejects.toThrow(
      'области',
    );
  });

  it('игнорирует запоздалый результат после остановки и обнаруживает обрыв, конфликт и ответ на другой вопрос', async () => {
    const event = { type: 'done', ...history };
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(stream({ type: 'stage', note: 'Поиск' }, event))
      .mockResolvedValueOnce(stream({ type: 'stage', note: 'Поиск' }))
      .mockResolvedValueOnce(Response.json({}, { status: 409 }))
      .mockResolvedValueOnce(stream({ type: 'error', code: 'conflict' }))
      .mockResolvedValueOnce(stream(event));
    vi.stubGlobal('fetch', fetch);
    const controller = new AbortController();
    await expect(
      searchAnomalies(scope, 4, turn.question, controller.signal, () => controller.abort()),
    ).rejects.toMatchObject({ name: 'AbortError' });
    const ask = (question = turn.question) =>
      searchAnomalies(scope, 4, question, new AbortController().signal, vi.fn());
    await expect(ask()).rejects.toThrow('Связь прервалась');
    await expect(ask()).rejects.toBeInstanceOf(AnomalyConflict);
    await expect(ask()).rejects.toBeInstanceOf(AnomalyConflict);
    await expect(ask('Другой вопрос')).rejects.toThrow('другому запросу');
  });
});
