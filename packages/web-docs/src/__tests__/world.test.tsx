import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WikiRoutes } from '../App';
import { streamChatAnswer } from '../ask/answerStream';
import { planTask } from '../ask/api';
import { applyPlanEvent, knownTargets } from '../ask/planStream';
import { createChatStore } from '../ask/sessions';
import { readChat, sharedChat } from '../ask/sessionStorage';
import type { ChatTurn } from '../ask/turn';
import { Bubble } from '../components/AskParts';
import { AskWiki } from '../components/AskWiki';
import { Sidebar } from '../components/Sidebar';
import { loadWorld, worldSearch, type World, type WorldEvent } from '../world/api';
import { WorldHits, WorldPlanLink, WorldSources } from '../world/WorldContext';
import { GalaxyList } from '../world/WorldView';

const world: World = {
  universe: 'Demo',
  galaxies: [
    { galaxyName: 'host', tags: ['frontend'] },
    { galaxyName: 'billing', tags: ['backend'] },
    { galaxyName: 'catalog', tags: ['backend'] },
  ],
};
const result: WorldEvent = {
  type: 'world',
  partial: true,
  failures: [{ galaxyName: 'catalog', error: 'Сервис недоступен' }],
  hits: ['host', 'billing'].map((galaxyName, i) => ({
    galaxyName,
    generation: 'g' + i,
    score: 1 - i / 10,
    title: 'Оплата',
    path: 'src/index.ts',
    text: galaxyName + ' · фрагмент',
    fromLine: 1,
    toLine: 12,
  })),
};

function respond(...events: unknown[]) {
  const body = events.map((item) => 'data: ' + JSON.stringify(item) + '\r\n\r\n').join('');
  const fetch = vi.fn().mockResolvedValue(new Response(body));
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

afterEach(() => vi.unstubAllGlobals());

describe('Мировая вселенная', () => {
  it.each([
    ['/project/billing', '<h1>billing</h1>'],
    ['/', 'Мировая вселенная'],
    ['/galaxy/billing', '<h1>billing</h1>'],
    ['/galaxy/missing', 'Галактика не найдена'],
    ['/ask', 'Область поиска'],
  ])('маршрут %s', (path, heading) => {
    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={[path]}>
        <Sidebar world={world} />
        <WikiRoutes world={world} />
      </MemoryRouter>,
    );
    expect(html).toContain(heading);
    expect(html).toContain('href="/galaxy/host"');
    expect(html).not.toContain('href="/visualization"');
    if (path === '/galaxy/billing') expect(html).toContain('value="billing" selected=""');
  });

  it('не включает мировой режим на существующем одиночном сервере', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(Response.json({ status: 'ok', pages: 12 }))
        .mockResolvedValueOnce(Response.json({ ...world, world: true })),
    );
    const signal = new AbortController().signal;
    expect(await loadWorld(signal)).toBeNull();
    expect(await loadWorld(signal)).toMatchObject(world);
    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/galaxy/billing']}>
        <WikiRoutes />
      </MemoryRouter>,
    );
    expect(html).not.toContain('Область поиска');
    expect(html).toContain('Спросить');
  });

  it('метки фильтруют карточки, недоступная галактика остаётся в списке', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <GalaxyList
          overview={{
            ...world,
            ...result,
            galaxies: world.galaxies.map((p) =>
              p.galaxyName === 'catalog' ? { ...p, error: 'Сервис недоступен' } : p,
            ),
          }}
        />
      </MemoryRouter>,
    );
    expect(html).toContain('Фильтр галактик по меткам');
    expect(html).toContain('backend');
    expect(html).toContain('Документация недоступна');
    expect(html).toContain('href="/galaxy/catalog"');
    expect(html).toContain('Результат неполный');
  });

  it('отправляет область серверу и сохраняет принадлежность одинаковых путей разным галактикам', async () => {
    const fetch = vi.fn().mockImplementation(() => Promise.resolve(Response.json(result)));
    vi.stubGlobal('fetch', fetch);
    const signal = new AbortController().signal;
    const data = await worldSearch('Оплата', 'all', signal);
    await worldSearch('Оплата', { galaxyName: 'billing' }, signal);
    expect(fetch.mock.calls.map((call) => JSON.parse(call[1].body).scope)).toEqual([
      'all',
      { galaxyName: 'billing' },
    ]);
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <WorldHits result={data} />
      </MemoryRouter>,
    );
    for (const name of ['billing', 'host']) {
      expect(html).toContain('/galaxy/' + name + '?file=src%2Findex.ts');
      expect(html).toContain(name + ' · фрагмент');
    }
    expect(html).toContain('Сервис недоступен');
  });

  it('сохраняет вклад участников и неполноту из SSE в истории конкретной вселенной', async () => {
    const fetch = respond(
      { ...result, hits: [] },
      { type: 'delta', text: 'Прежний ответ' },
      { type: 'answer-reset' },
      result,
      { type: 'delta', text: 'Платёж' },
      {
        type: 'done',
        sources: ['billing:src/index.ts'],
        truncated: ['host:src/index.ts'],
        usage: {
          calls: 2,
          chars: 10,
          pages: 2,
          rounds: 2,
          elapsedMs: 225000,
          tokenCeiling: 12000,
          sourceChecks: [
            { galaxyName: 'host', path: 'src/index.ts', status: 'current' },
            {
              galaxyName: 'billing',
              path: 'src/index.ts',
              status: 'stale',
              createdAt: '2026-12-20T03:04:05Z',
              modifiedAt: '2026-12-21T03:04:05Z',
              publishedAt: '2026-12-20T08:00:00Z',
              readAt: '2026-12-21T03:04:06Z',
              changedDuring: true,
              reread: true,
            },
          ],
        },
      },
    );
    let turn: ChatTurn = { role: 'assistant', content: '' };
    await streamChatAnswer({
      question: 'Как проходит платёж?',
      history: [],
      mode: 'chat',
      scope: 'all',
      onRun: vi.fn(),
      signal: new AbortController().signal,
      update: (change) => {
        turn = change(turn);
      },
    });
    expect(turn.content).toBe('Платёж');
    expect(fetch).toHaveBeenCalledOnce();
    expect(JSON.parse(fetch.mock.calls[0]![1].body).scope).toBe('all');
    const store = createChatStore();
    const id = store.actions.create('ask', { scope: 'all' });
    store.actions.updateMessages(id, () => [turn]);
    store.actions.setWorld(id, { scope: { galaxyName: 'host' } });
    const restored = readChat(
      sharedChat(store.getSnapshot().chats.find((item) => item.id === id)!),
    );
    expect(restored.world?.scope).toBe('all');
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <Bubble
          message={restored.messages[0]!}
          processOpen={false}
          onToggleProcess={vi.fn()}
          showAnswerGraph={false}
        />
      </MemoryRouter>,
    );
    expect(html).toContain('Результат неполный');
    expect(html).toContain('host:src/index.ts');
    expect(html).toContain('Источники');
    expect(html).toContain('/galaxy/billing?file=src%2Findex.ts');
    expect(html).toContain('3 мин 45 с');
    expect(html).toMatch(/до 12\s000 токенов/);
    expect(html).toContain('Изменились во время анализа');
    expect(html).toContain('Перечитано файлов');
    expect(html).not.toContain('2026-12-20T03:04:05Z');
    expect(html).not.toContain('Прежний ответ');
    const expanded = renderToStaticMarkup(
      <MemoryRouter>
        <Bubble
          message={restored.messages[0]!}
          processOpen
          onToggleProcess={vi.fn()}
          showAnswerGraph={false}
        />
      </MemoryRouter>,
    );
    expect(expanded).toContain('billing / src/index.ts');
    expect(expanded).toContain('host / src/index.ts');
    expect(expanded).toContain('без эмбеддингов');
    for (const timestamp of [
      '2026-12-20T03:04:05Z',
      '2026-12-21T03:04:05Z',
      '2026-12-20T08:00:00Z',
      '2026-12-21T03:04:06Z',
    ]) {
      expect(expanded).toContain(timestamp);
    }
  });

  it('позволяет отправить задачу без ручного выбора галактики', () => {
    const store = createChatStore();
    const id = store.actions.create('plan');
    store.actions.setDraft(id, 'Исправить форму');
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <AskWiki world={world} chat={store.getSnapshot().chats.find((item) => item.id === id)!} />
      </MemoryRouter>,
    );
    expect(html).toContain('сам выберет галактики');
    expect(html).not.toContain('type="submit" disabled=""');
    expect(html).not.toContain('Выберите галактику');
  });

  const context = { scope: { galaxyName: 'billing' }, targetGalaxy: 'host', universe: 'Demo' };
  const target = { galaxyName: 'host', projectId: 'p', rootId: 'a'.repeat(64), universe: 'Demo' };
  it('при возврате в чат восстанавливает галактику правок, область и ссылку на план участника', () => {
    const url =
      'http://127.0.0.1:4455/build/plan?galaxyName=host&projectId=p&rootId=' + target.rootId;
    const store = createChatStore();
    const id = store.actions.create('plan', {
      scope: context.scope,
      targetGalaxy: context.targetGalaxy,
    });
    store.actions.updateMessages(id, () => [
      {
        role: 'assistant',
        content: 'План',
        worldResult: result,
        plan: {
          id: 'plan',
          url,
          target,
          summary: 'План',
          operations: [],
          diffs: [],
          steps: [],
          missing: [],
          report: '',
        },
      },
    ]);
    const restored = readChat(
      sharedChat(store.getSnapshot().chats.find((item) => item.id === id)!),
    );
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <AskWiki world={world} chat={restored} />
      </MemoryRouter>,
    );
    expect(html).toContain('value="billing" selected=""');
    expect(html).toContain('План правок для галактики «host»');
    expect(html).toContain('Demo / host');
    expect(html).toContain('Открыть JSON плана');
    expect(html).toContain('Результат неполный');
    expect(
      renderToStaticMarkup(
        <WorldPlanLink target={target} url={url.replace('host', 'catalog')} id="plan" />,
      ),
    ).toBe('');
    expect(
      renderToStaticMarkup(
        <WorldPlanLink target={target} url={url.replace('127.0.0.1', 'example.org')} id="plan" />,
      ),
    ).toBe('');
  });

  it('ссылки на узел, обзор и категорию открывают их в галактике участника', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <WorldSources
          sources={['host:src/app.ts:55', 'billing:Обзор галактики', 'billing:возможность: Orders']}
        />
      </MemoryRouter>,
    );
    expect(html).toContain('/galaxy/host?file=src%2Fapp.ts&amp;line=55');
    expect(html).toContain('href="/galaxy/billing"');
    expect(html).toContain('/galaxy/billing?category=Orders');
  });

  it('прерванный поток плана не считается завершённым', async () => {
    respond(result, { type: 'summary', text: 'В работе' });
    await expect(planTask('Задача', vi.fn(), undefined, context)).rejects.toThrow('прервано');
  });
  it('передаёт галактику правок отдельно от участников поиска, принимает план только для выбранной цели', async () => {
    const done = {
      type: 'done',
      id: 'plan',
      url: '/build/plan',
      plan: { summary: 'План', target },
      target,
    };
    const fetch = respond(result, done);
    const handle = vi.fn();
    await planTask('Задача', handle, undefined, context);
    expect(JSON.parse(fetch.mock.calls[0]![1].body)).toEqual({
      task: 'Задача',
      scope: { galaxyName: 'billing' },
      targetGalaxy: 'host',
    });
    expect(handle.mock.calls.map((args) => args[0])).toEqual([result, done]);
  });

  it('сохраняет привязку плана при уточнении, даже если новая галактика названа так же', async () => {
    const replacement = { ...target, rootId: 'b'.repeat(64) };
    const fetch = respond({ type: 'done', target: replacement, plan: { target: replacement } });
    const handle = vi.fn();
    await expect(planTask('Уточнить', handle, undefined, { ...context, target })).rejects.toThrow(
      'не совпадает',
    );
    expect(JSON.parse(fetch.mock.calls[0]![1].body).target).toEqual(target);
    expect(handle).not.toHaveBeenCalled();
  });

  it('сохраняет отдельные планы, ошибки и шаги для одинаковых путей разных галактик', async () => {
    const entry = (galaxyName: string) => {
      const binding = {
        ...target,
        galaxyName,
        projectId: galaxyName,
        rootId: (galaxyName === 'billing' ? 'b' : 'a').repeat(64),
      };
      return {
        id: galaxyName,
        target: binding,
        plan: {
          target: binding,
          summary: 'Изменить ' + galaxyName,
          steps: [],
          operations: [{ op: 'write', target: 'src/index.ts', reason: 'Тест' }],
          diffs: [],
          missing: [],
          report: '',
        },
      };
    };
    const plans = [entry('host'), entry('billing')];
    const failure = { galaxyName: 'catalog', error: 'Сбой планирования' };
    const fetch = respond(
      { type: 'galaxies', galaxies: ['host', 'billing', 'catalog'] },
      ...plans.map((item) => ({
        type: 'reading',
        galaxyName: item.id,
        path: 'src/index.ts',
        chars: 42,
      })),
      ...plans.map((item) => ({ type: 'galaxy-plan', galaxyName: item.id, ...item })),
      { type: 'galaxy-error', ...failure },
      { type: 'done', plans, partial: true, failures: [failure] },
    );
    let turn: ChatTurn = { role: 'assistant', content: '', streaming: true };
    const seen: ChatTurn[] = [];
    const auto = {
      scope: 'all' as const,
      universe: 'Demo',
      galaxies: world.galaxies.map((item) => item.galaxyName),
    };
    await planTask(
      'Поменять форму',
      (event) => {
        turn = applyPlanEvent(turn, event);
        seen.push(turn);
      },
      undefined,
      auto,
    );
    expect(JSON.parse(fetch.mock.calls[0]![1].body)).toEqual({
      scope: 'all',
      task: 'Поменять форму',
    });
    expect(seen[2]?.planDrafts?.map((d) => d.galaxyName)).toEqual(['host', 'billing']);
    expect(seen[3]?.plans?.[0]?.target?.galaxyName).toBe('host');
    expect(seen[3]?.planDrafts?.map((d) => d.galaxyName)).toEqual(['billing']);
    expect(turn.streaming).toBe(false);
    expect(turn.plans).toHaveLength(2);
    expect(knownTargets([turn])).toEqual(plans.map((item) => item.target));
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <Bubble message={turn} processOpen={false} onToggleProcess={vi.fn()} />
      </MemoryRouter>,
    );
    expect(html).toContain('Demo / host');
    expect(html).toContain('Demo / billing');
    expect(html).toContain('Сбой планирования');
    respond({ type: 'done', plans, partial: true, failures: [failure] });
    await expect(
      planTask('Дальше', vi.fn(), undefined, {
        ...auto,
        targets: [{ ...target, rootId: 'f'.repeat(64) }],
      }),
    ).rejects.toThrow('не совпадает');
  });
  it('не принимает план с потерянной целью', async () => {
    respond({ type: 'done', target, plan: { summary: 'План' } });
    const handle = vi.fn();
    await expect(planTask('Уточнить', handle, undefined, context)).rejects.toThrow('не совпадает');
    expect(handle).not.toHaveBeenCalled();
  });
  it('сверяет цель внутри плана с метаданными события', async () => {
    respond({ type: 'done', target, plan: { target: { ...target, projectId: 'different' } } });
    const handle = vi.fn();
    await expect(planTask('Уточнить', handle, undefined, context)).rejects.toThrow('не совпадает');
    expect(handle).not.toHaveBeenCalled();
  });

  it.each([
    undefined,
    { ...target, universe: 'Другой' },
    { ...target, galaxyName: 'billing' },
    { ...target, rootId: '' },
  ])('отклоняет неподходящую цель %j', async (candidate) => {
    respond({ type: 'done', target: candidate, plan: { summary: 'План' } });
    const handle = vi.fn();
    await expect(planTask('Задача', handle, undefined, context)).rejects.toThrow('не совпадает');
    expect(handle).not.toHaveBeenCalled();
  });
});
