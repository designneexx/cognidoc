import { Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { GraphBoundary } from '../components/AnswerGraph3D';
import { volumeColor } from '../components/graphAppearance';
import { volumeLabel } from '../components/graphVolume';
import { hasGraph, ProjectExplorer, Scene, VisualizationFrame } from '../components/Visualization';
import type { Documentation } from '../docs/doc';
import { galaxyLink, readJson, sourceLink, visualizationLink, type World } from './api';
import { Request } from './Request';
import {
  evidenceLabel,
  proofLabel,
  serviceGraph,
  type ServiceGraph,
  type GraphSnapshot,
  type Service,
  type ServiceEdge,
} from './serviceGraph';
import { PartialWarning } from './WorldContext';
import './WorldVisualization.css';

type Embedded = { galaxyName: string; doc: Documentation };
type Location = { galaxy?: string; inside?: boolean; file?: string };
type Navigation = { position: Location; go: (location: Location) => void };

function ServiceScene({
  map,
  position,
  go,
  host,
}: Navigation & { map: ServiceGraph; host?: string }) {
  const [hover, setHover] = useState<string>();
  const [edge, setEdge] = useState<ServiceEdge>();
  const [query, setQuery] = useState('');
  const [noWebGL, setNoWebGL] = useState(false);
  const current = position.galaxy ? map.services.get(position.galaxy) : undefined;
  const selected = hover ?? current?.id;
  const filter = query.toLowerCase().trim();
  const list = map.galaxies.filter(
    (p) => !filter || [p.label, ...p.service.tags].some((t) => t.toLowerCase().includes(filter)),
  );
  const edges = current
    ? map.edges.filter((e) => e.from === current.id || e.to === current.id)
    : map.edges;
  function focus(galaxy?: string) {
    setEdge(undefined);
    setHover(undefined);
    go({ galaxy });
  }
  function open(galaxy: string, file?: string) {
    const item = map.services.get(galaxy);
    if (!item || item.service.error || !item.service.hasGraph) return focus(galaxy);
    go({ galaxy, inside: true, file });
  }
  return (
    <>
      <nav className="visualization__path" aria-label="Уровень графа">
        <button type="button" aria-label="Назад" disabled={!current} onClick={() => focus()}>
          ←
        </button>
        <span>
          <button type="button" disabled={!current} onClick={() => focus()}>
            {map.root.label}
          </button>
        </span>
        {current && (
          <>
            <span>/</span>
            <strong>{current.label}</strong>
            {current.label !== host && <Link to={galaxyLink(current.label)}>Документация ↗</Link>}
          </>
        )}
      </nav>
      <div className="visualization__workspace cosmos">
        <aside className="visualization__navigator" aria-label="Навигация по вселенной">
          <label className="visualization__search">
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              aria-hidden="true"
            >
              <circle cx="10" cy="10" r="7" />
              <path d="m15 15 6 6" />
            </svg>
            <input
              type="search"
              aria-label="Поиск галактик"
              placeholder="Галактика или метка"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>
          <div className="cosmos__list">
            <div className="visualization__count">
              Галактики<span>{list.length}</span>
            </div>
            {!list.length && <p>Нет подходящих галактик.</p>}
            {list.map((item) => (
              <div
                className="cosmos__row"
                key={item.id}
                data-active={selected === item.id || undefined}
                onMouseEnter={() => setHover(item.id)}
                onMouseLeave={() => setHover(undefined)}
              >
                <button
                  type="button"
                  className="cosmos__member"
                  aria-pressed={current === item}
                  onClick={() => focus(item.id)}
                  title={
                    item.service.error || volumeLabel(item.ownLines, item.lines, item.estimated)
                  }
                >
                  <i
                    style={{
                      backgroundColor: item.service.error
                        ? 'var(--muted)'
                        : volumeColor(item.ratio),
                    }}
                  />
                  <span>{item.label}</span>
                  <small>
                    {item.service.error
                      ? 'н/д'
                      : (item.estimated ? '≈ ' : '') + item.lines.toLocaleString('ru-RU')}
                  </small>
                </button>
                <button
                  type="button"
                  aria-label={'Открыть граф галактики ' + item.label}
                  title="Открыть граф галактики"
                  disabled={!item.service.hasGraph || !!item.service.error}
                  onClick={() => open(item.id)}
                >
                  ›
                </button>
              </div>
            ))}
            <div className="visualization__count cosmos__count">
              Связи<span>{edges.length}</span>
            </div>
            {!edges.length && <p>Подтверждённых связей нет.</p>}
            {edges.map((e) => (
              <div key={JSON.stringify([e.from, e.to])}>
                <button
                  type="button"
                  className="cosmos__link"
                  aria-expanded={edge === e}
                  onClick={() => setEdge(edge === e ? undefined : e)}
                >
                  <span>
                    {e.from} <b>→</b> {e.to}
                  </span>
                  <small>{evidenceLabel(e)}</small>
                </button>
                {edge === e && <Evidence edge={e} open={open} />}
              </div>
            ))}
          </div>
        </aside>
        <div className="visualization__scene">
          <div className="visualization__area">
            {noWebGL ? (
              <p role="status">
                3D недоступен. Выбирайте галактики и открывайте связи через список.
              </p>
            ) : (
              <GraphBoundary onUnavailable={() => setNoWebGL(true)}>
                <Suspense fallback={<p role="status">Загружаю 3D-граф…</p>}>
                  <Scene
                    level={map.root}
                    services={map}
                    highlighted={selected}
                    onHover={setHover}
                    onSelect={(item) => open(item.id)}
                    onEdge={(item) => {
                      if (current && current.id !== item.from && current.id !== item.to)
                        go({ galaxy: item.from });
                      setEdge(item);
                      setHover(undefined);
                    }}
                    onUnavailable={() => setNoWebGL(true)}
                  />
                </Suspense>
              </GraphBoundary>
            )}
          </div>
          <div className="visualization__legend">
            {current ? (
              <div className="cosmos__selected">
                <div>
                  <strong>{current.id}</strong>
                  <small>
                    {current.service.error ||
                      volumeLabel(current.ownLines, current.lines, current.estimated)}
                  </small>
                </div>
                {current.service.hasGraph && !current.service.error ? (
                  <button type="button" onClick={() => open(current.id)}>
                    Открыть граф галактики →
                  </button>
                ) : (
                  !current.service.error && (
                    <span>
                      Опубликуйте галактику с <code>--node-graph</code>.
                    </span>
                  )
                )}
              </div>
            ) : (
              <span>
                Нажмите на сферу, чтобы открыть галактику. Выберите связь для просмотра источников.
              </span>
            )}
            <span
              className="visualization__volume"
              title="Транзитивные зависимости учитываются один раз. Потребители не входят в сумму."
            >
              Строки с зависимостями
            </span>
            <span className="cosmos__direction">Галактика → зависимость</span>
            {!noWebGL && <span>Вращайте мышью, масштабируйте колесом.</span>}
          </div>
        </div>
      </div>
    </>
  );
}

function Evidence({ edge, open }: { edge: ServiceEdge; open: (id: string, path: string) => void }) {
  const proofRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    proofRef.current?.scrollIntoView({ block: 'nearest' });
  }, [edge]);
  return (
    <div className="cosmos__proof" ref={proofRef}>
      {edge.evidence.map((proof, index) => (
        <div key={index}>
          <span>
            {proofLabel(proof)} · {proof.reference}
          </span>
          <Link to={sourceLink(edge.from, proof.path, proof.line)}>
            {proof.path}
            {proof.line ? ':' + proof.line : ''}
          </Link>
          <button type="button" onClick={() => open(edge.from, proof.path)}>
            К узлам файла →
          </button>
        </div>
      ))}
    </div>
  );
}

function LocalGraph({
  galaxy,
  world,
  up,
  refresh,
  doc,
  file,
}: {
  galaxy: Service;
  world: World;
  up: () => void;
  refresh: () => void;
  doc: Documentation;
  file?: string;
}) {
  if (!hasGraph(doc) || (galaxy.generatedAt && galaxy.generatedAt !== doc.generatedAt))
    return (
      <div className="world-warning" role="alert">
        Граф отсутствует или его версия изменилась. <button onClick={refresh}>Обновить граф</button>
      </div>
    );
  return (
    <ProjectExplorer
      doc={doc}
      key={JSON.stringify([galaxy.galaxyName, doc.generatedAt, file])}
      scope={{
        galaxyName: galaxy.galaxyName,
        generation: galaxy.generation,
        universe: world.universe,
        onUp: up,
        onRefresh: refresh,
        file,
      }}
    />
  );
}

export function SnapshotView({
  world,
  snapshot,
  embedded,
  refresh,
  position,
  go,
}: Navigation & {
  world: World;
  snapshot: GraphSnapshot;
  embedded?: Embedded;
  refresh: () => void;
}) {
  const map = useMemo(() => serviceGraph(snapshot), [snapshot]);
  const galaxy = position.galaxy ? map.services.get(position.galaxy)?.service : undefined;
  const up = () => go({ galaxy: position.galaxy });
  const inner = position.inside && galaxy;
  function inside(doc: Documentation) {
    return (
      galaxy && (
        <LocalGraph
          galaxy={galaxy}
          world={world}
          up={up}
          refresh={refresh}
          doc={doc}
          file={position.file}
        />
      )
    );
  }
  return (
    <>
      <PartialWarning result={snapshot} />
      {position.galaxy && !galaxy && (
        <div className="world-warning" role="alert">
          Неизвестная галактика «{position.galaxy}».{' '}
          <button onClick={() => go({})}>Ко всем галактикам</button>
        </div>
      )}
      {inner && inner.hasGraph && !inner.error ? (
        <>
          <div className="cosmos__return">
            <button type="button" onClick={up}>
              ← Все галактики
            </button>
          </div>
          {embedded &&
          inner.galaxyName === embedded.galaxyName &&
          (!inner.generatedAt || inner.generatedAt === embedded.doc.generatedAt) ? (
            inside(embedded.doc)
          ) : (
            <Request<Documentation>
              key={inner.galaxyName}
              load={(signal) =>
                readJson(
                  '/api/documentation?published=1&galaxyName=' +
                    encodeURIComponent(inner.galaxyName),
                  { signal },
                )
              }
            >
              {inside}
            </Request>
          )}
        </>
      ) : (
        <ServiceScene map={map} position={position} go={go} host={embedded?.galaxyName} />
      )}
    </>
  );
}

export function WorldVisualization({ world, embedded }: { world: World; embedded?: Embedded }) {
  const [params, setParams] = useSearchParams();
  const [local, setLocal] = useState<Location>({ galaxy: embedded?.galaxyName });
  const [version, setVersion] = useState(0);
  const position = embedded
    ? local
    : {
        galaxy: params.get('galaxy') || params.get('project') || undefined,
        inside: params.has('inside'),
        file: params.get('file') || undefined,
      };
  function go(next: Location) {
    if (embedded) setLocal(next);
    else
      setParams(
        {
          ...(next.galaxy ? { galaxy: next.galaxy } : {}),
          ...(next.inside ? { inside: '1' } : {}),
          ...(next.file ? { file: next.file } : {}),
        },
        { replace: !next.inside && !position.inside },
      );
  }
  const refresh = () => setVersion((v) => v + 1);
  return (
    <VisualizationFrame
      title="Визуализация вселенной"
      embedded={!!embedded}
      summary={<>Галактик {world.galaxies.length}</>}
      actions={
        <div className="cosmos__actions">
          {embedded && <Link to={visualizationLink(position.galaxy)}>Открыть отдельно ↗</Link>}
          <button type="button" onClick={refresh} aria-label="Обновить граф" title="Обновить граф">
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeLinecap="round"
              strokeWidth="1.8"
              aria-hidden="true"
            >
              <path d="M20 11a8.1 8.1 0 1 0-1 5M20 4v7h-7" />
            </svg>
          </button>
        </div>
      }
    >
      <Request<GraphSnapshot>
        key={version}
        load={(signal) => readJson('/api/world/graph', { signal })}
      >
        {(snapshot) => (
          <SnapshotView
            world={world}
            snapshot={snapshot}
            position={position}
            go={go}
            embedded={embedded}
            refresh={refresh}
          />
        )}
      </Request>
    </VisualizationFrame>
  );
}
