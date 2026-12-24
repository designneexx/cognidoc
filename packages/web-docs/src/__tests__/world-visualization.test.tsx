import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import { Sidebar } from '../components/Sidebar';
import type { Documentation } from '../docs/doc';
import { galaxyLink, visualizationLink } from '../world/api';
import { serviceGraph, type GraphSnapshot } from '../world/serviceGraph';
import { SnapshotView } from '../world/WorldVisualization';

const snapshot: GraphSnapshot = {
  universe: 'Demo',
  galaxies: ['host', 'api', 'web', 'db'].map((galaxyName, i) => ({
    galaxyName,
    tags: [],
    ownLines: 10 * (i + 1),
    generatedAt: 'now',
    hasGraph: true,
  })),
  edges: [
    ['host', 'web'],
    ['host', 'api'],
    ['web', 'db'],
    ['api', 'db'],
  ].map(([from, to]) => ({
    from: from!,
    to: to!,
    evidence: [{ kind: 'import', path: 'src/index.ts', reference: to! }],
  })),
  partial: false,
  failures: [],
};

it('считает общую зависимость один раз и исключает потребителей даже при цикле', () => {
  const { services } = serviceGraph(snapshot);
  expect([...services.values()].map((item) => item.lines)).toEqual([100, 60, 70, 40]);
  expect(services.get('host')!.ratio).toBeGreaterThan(services.get('web')!.ratio);
  const cyclic = serviceGraph({
    ...snapshot,
    edges: [...snapshot.edges, { from: 'db', to: 'api', evidence: [] }],
  });
  expect(cyclic.galaxies.map((item) => item.lines)).toEqual([100, 60, 90, 60]);
});

it('ссылка в меню учитывает открытую галактику и появляется только во вселенной', () => {
  const name = 'Сервис + 1';
  const world = { universe: 'Demo', galaxies: [{ galaxyName: name, tags: [] }] };
  const html = renderToStaticMarkup(
    <MemoryRouter initialEntries={[galaxyLink(name)]}>
      <Sidebar world={world} />
    </MemoryRouter>,
  );
  expect(html).toContain('href="' + visualizationLink(name) + '"');
  expect(html).toMatch(/Мировая вселенная.*Визуализация вселенной/);
  const single = renderToStaticMarkup(
    <MemoryRouter>
      <Sidebar />
    </MemoryRouter>,
  );
  expect(single).toContain('href="/visualization"');
  expect(single).not.toContain('Визуализация вселенной');
});

it('оставляет список доступным при частичном ответе и показывает связи выбранной галактики в обе стороны', () => {
  const failure = { galaxyName: 'web', error: 'Нет ответа' };
  const data = {
    ...snapshot,
    partial: true,
    failures: [failure],
    galaxies: snapshot.galaxies.map((item) =>
      item.galaxyName === 'web' ? { ...item, ...failure } : item,
    ),
  };
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <SnapshotView
        world={snapshot}
        snapshot={data}
        position={{ galaxy: 'api' }}
        go={vi.fn()}
        refresh={vi.fn()}
      />
    </MemoryRouter>,
  );
  expect(html).toContain('Нет ответа');
  expect(html).toMatch(/aria-label="Открыть граф галактики web"[^>]+disabled=""/);
  expect(html).toContain('href="/galaxy/api"');
  expect(html.match(/class="cosmos__link"/g)).toHaveLength(2);
  expect(html).toContain('host <b>→</b> api');
  expect(html).toContain('api <b>→</b> db');
});

it('открывает узлы нужного файла во встроенной галактике по подтверждённой версии', () => {
  const doc: Documentation = {
    project: 'api',
    generatedAt: 'now',
    purpose: '',
    overview: '',
    pages: {},
    roots: [],
    categories: [],
    summary: { files: 1, groups: 1, layers: 1, verifiedClaims: 0 },
    nodeGraph: {
      version: 1,
      projectId: 'api',
      nodes: [
        {
          id: 'read',
          name: 'readOrder',
          kind: 'функция',
          projectId: 'api',
          relPath: 'src/order.ts',
          declaration: 'function readOrder()',
          fromLine: 1,
          toLine: 3,
          hash: 'abc',
          incomplete: false,
        },
      ],
      explicit: [],
      hypotheses: [],
      documentation: [],
      limitations: [],
    },
  };
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <SnapshotView
        world={snapshot}
        snapshot={snapshot}
        position={{ galaxy: 'api', inside: true, file: 'src/order.ts' }}
        go={vi.fn()}
        refresh={vi.fn()}
        embedded={{ galaxyName: 'api', doc }}
      />
    </MemoryRouter>,
  );
  expect(html).toContain('readOrder');
  expect(html).toContain('Demo');
  expect(html).not.toContain('class="cosmos__member"');
});
