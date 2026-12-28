import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';
import { loadDocumentation, useDocumentation, type Documentation } from '../docs/doc';
import { GraphBoundary } from './AnswerGraph3D';
import { volumeLabel } from './graphVolume';
import { NodeResearchPanel } from './NodeResearchPanel';
import { openItem, projectTree, searchProject, trail, type ProjectItem } from './projectGraphModel';
import './Visualization.css';

export const Scene = lazy(() =>
  import('./AllProjectGraph').then((module) => ({ default: module.ProjectGraph3D })),
);

function EntryIcon({ kind }: { kind: ProjectItem['kind'] }) {
  return (
    <svg
      width="17"
      height="17"
      viewBox="0 0 24 24"
      aria-hidden="true"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinejoin="round"
      strokeLinecap="round"
    >
      {kind === 'package' ? (
        <path d="m12 2 9 5v10l-9 5-9-5V7z M3 7l9 5 9-5 M12 12v10 M7.5 4.5l9 5" />
      ) : kind === 'file' ? (
        <path d="M14 2H5v20h14V7zM14 2v6h5M9 13h6M9 17h4" />
      ) : (
        <path d="m7 7-5 5 5 5m10-10 5 5-5 5m-3-13-4 16" />
      )}
    </svg>
  );
}

const PAGE_SIZE = 100;
const LEVEL_NAMES = { project: 'Пакеты', package: 'Файлы', file: 'Узлы', entity: '' };
function Navigator({
  entries,
  level,
  selected,
  highlighted,
  onHover,
  onOpen,
}: {
  entries: ProjectItem[];
  level: ProjectItem;
  selected?: ProjectItem;
  highlighted?: string;
  onHover: (id: string | undefined) => void;
  onOpen: (entry: ProjectItem) => void;
}) {
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(PAGE_SIZE);
  const search = query.trim().length > 0;
  const results = useMemo(
    () => (search ? searchProject(entries, query) : level.children),
    [entries, level, query, search],
  );
  return (
    <aside className="visualization__navigator" aria-label="Навигация по галактике">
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
          aria-label="Поиск по галактике"
          placeholder="Имя узла или путь"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setLimit(PAGE_SIZE);
          }}
        />
      </label>
      <div className="visualization__count">
        {search ? 'Найдено' : LEVEL_NAMES[level.kind]}
        <span>{results.length}</span>
      </div>
      <div className="visualization__entries" key={query}>
        {results.length === 0 && (
          <p>{search ? 'Совпадений нет.' : 'В этой части графа нет доступных узлов.'}</p>
        )}
        {results.slice(0, limit).map((entry) => {
          const entity = entry.entity;
          const detail = entity
            ? search
              ? entity.relPath + ' · ' + entity.fromLine
              : entity.kind + ' · ' + entity.fromLine + '–' + entity.toLine
            : entry.kind === 'file'
              ? entry.path.slice(0, Math.max(0, entry.path.lastIndexOf('/')))
              : entry.path;
          return (
            <button
              key={entry.id}
              type="button"
              className="visualization__entry"
              data-highlighted={highlighted === entry.id || undefined}
              aria-current={selected === entry || undefined}
              onMouseEnter={() => onHover(entry.id)}
              onMouseLeave={() => onHover(undefined)}
              onFocus={() => onHover(entry.id)}
              onBlur={() => onHover(undefined)}
              title={
                (entity
                  ? 'Исследовать ' + entry.label + ' · ' + detail
                  : 'Открыть ' + (entry.path || entry.label)) +
                '\n' +
                volumeLabel(entry.ownLines, entry.lines, entry.estimated)
              }
              onClick={() => {
                setQuery('');
                onOpen(entry);
              }}
            >
              <EntryIcon kind={entry.kind} />
              <span>
                <strong>{entry.label}</strong>
                {detail && <small>{detail}</small>}
              </span>
              <span>{entity ? '↗' : entry.children.length}</span>
            </button>
          );
        })}
        {results.length > limit && (
          <button
            type="button"
            className="visualization__more"
            onClick={() => setLimit((value) => value + PAGE_SIZE)}
          >
            Показать ещё
          </button>
        )}
      </div>
    </aside>
  );
}

type GraphDocument = Documentation & { nodeGraph: NonNullable<Documentation['nodeGraph']> };

export function hasGraph(doc: Documentation | undefined): doc is GraphDocument {
  return Boolean(doc?.nodeGraph?.version === 1 && doc.generatedAt);
}

export function VisualizationFrame({
  title,
  embedded,
  summary,
  actions,
  children,
}: {
  title: string;
  embedded?: boolean;
  summary?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const [fullscreen, setFullscreen] = useState(false);
  const section = useRef<HTMLElement>(null);
  useEffect(() => {
    const sync = () => setFullscreen(document.fullscreenElement === section.current);
    document.addEventListener('fullscreenchange', sync);
    return () => document.removeEventListener('fullscreenchange', sync);
  }, []);
  return (
    <section
      className="visualization"
      data-embedded={embedded || undefined}
      aria-label={title}
      ref={section}
    >
      <div className="visualization__heading">
        {embedded ? <h2>{title}</h2> : <h1>{title}</h1>}
        {summary && <span>{summary}</span>}
        {actions}
        {typeof document !== 'undefined' && document.fullscreenEnabled && (
          <button
            type="button"
            aria-pressed={fullscreen}
            onClick={() => {
              if (fullscreen) void document.exitFullscreen().catch(() => undefined);
              else void section.current?.requestFullscreen().catch(() => undefined);
            }}
          >
            {fullscreen ? 'Свернуть' : 'На весь экран'}
          </button>
        )}
      </div>

      {children}
    </section>
  );
}

type ProjectScope = {
  galaxyName: string;
  universe: string;
  generation?: string;
  onUp: () => void;
  onRefresh: () => void;
  file?: string;
};
export function ProjectExplorer({
  doc,
  scope,
  file = scope?.file,
}: {
  doc: GraphDocument;
  scope?: ProjectScope;
  file?: string;
}) {
  const tree = useMemo(() => projectTree(doc), [doc]);
  const [currentId, setCurrentId] = useState<string>(() => {
    if (file) return 'file:' + file;
    // Один корневой пакет не требует промежуточного перехода.
    if (scope && tree.root.children.length === 1 && !tree.root.children[0]!.path)
      return tree.root.children[0]!.id;
    return tree.root.id;
  });
  const { level, selected } = useMemo(
    () => openItem(tree.entries.find((item) => item.id === currentId) ?? tree.root),
    [tree, currentId],
  );
  const [highlighted, setHighlighted] = useState<string>();
  const [unavailable, setUnavailable] = useState(false);
  const open = (entry: ProjectItem) => {
    setCurrentId(entry.id);
    setHighlighted(undefined);
  };
  const flat = !!scope && tree.root.children.length === 1 && !tree.root.children[0]!.path;
  const breadcrumbs = trail(level).slice(flat ? 1 : 0);
  const parent = flat && level.parent === tree.root ? undefined : level.parent;
  const content = (
    <>
      <nav className="visualization__path" aria-label="Уровень графа">
        <button
          type="button"
          onClick={() => (selected ? open(level) : parent ? open(parent) : scope?.onUp())}
          disabled={!selected && !parent && !scope}
          aria-label="Назад"
        >
          ←
        </button>
        {scope && (
          <span>
            <button type="button" onClick={scope.onUp}>
              {scope.universe}
            </button>
          </span>
        )}
        {breadcrumbs.map((entry, index) => (
          <span key={entry.id}>
            {(index > 0 || scope) && <span aria-hidden="true">/</span>}
            <button
              type="button"
              title={entry.path || entry.label}
              onClick={() => open(entry)}
              disabled={level === entry && !selected}
            >
              {scope && !index ? scope.galaxyName : entry.label}
            </button>
          </span>
        ))}
        {scope && (
          <small className="visualization__stats">
            Файлов {tree.files} · узлов {tree.entities}
          </small>
        )}
      </nav>
      <div className="visualization__workspace" data-document={!!selected}>
        <Navigator
          key={level.id}
          level={level}
          entries={tree.entries}
          selected={selected}
          highlighted={highlighted}
          onOpen={open}
          onHover={setHighlighted}
        />
        {selected?.entity ? (
          <NodeResearchPanel
            key={selected.id}
            node={selected.entity}
            generatedAt={doc.generatedAt}
            galaxyName={scope?.galaxyName}
            generation={scope?.generation}
            onRefresh={scope?.onRefresh}
            onBack={() => open(level)}
          />
        ) : (
          <div className="visualization__scene">
            <div className="visualization__area">
              {unavailable ? (
                <p role="status">
                  В этом браузере 3D недоступен. Откройте пакет, файл или узел через список или
                  поиск.
                </p>
              ) : (
                <GraphBoundary onUnavailable={() => setUnavailable(true)}>
                  <Suspense fallback={<p role="status">Загружаю 3D-граф…</p>}>
                    <Scene
                      level={level}
                      highlighted={highlighted}
                      onSelect={(entry) =>
                        entry === tree.root && flat ? scope?.onUp() : open(entry)
                      }
                      onExitRoot={scope?.onUp}
                      onHover={setHighlighted}
                      onUnavailable={() => setUnavailable(true)}
                    />
                  </Suspense>
                </GraphBoundary>
              )}
            </div>
            <div className="visualization__legend">
              <span>
                {level.kind === 'file'
                  ? 'Выберите узел для исследования.'
                  : 'Откройте пакет или файл. Выберите узел для исследования.'}
              </span>
              {!unavailable && (
                <>
                  <span
                    className="visualization__volume"
                    title="Собственные строки и все зависимости по исходящим связям. Каждая зависимость учитывается один раз."
                  >
                    Строки с зависимостями
                  </span>
                  <span className="visualization__relation">Зависимости</span>
                  <span>Перетаскивание вращает граф, колесо меняет масштаб.</span>
                </>
              )}
            </div>
          </div>
        )}
      </div>
    </>
  );
  if (scope) return content;
  return (
    <VisualizationFrame
      title="Визуализация"
      summary={
        <>
          Файлов {tree.files} · узлов {tree.entities}
        </>
      }
    >
      {content}
    </VisualizationFrame>
  );
}

export function Visualization() {
  const doc = useDocumentation();
  const [params] = useSearchParams();
  const file = params.get('file') || undefined;
  const [loading, setLoading] = useState(!doc);
  function refresh() {
    setLoading(true);
    void loadDocumentation(true).finally(() => setLoading(false));
  }
  useEffect(() => {
    if (!doc) void loadDocumentation().finally(() => setLoading(false));
  }, [doc]);
  if (hasGraph(doc)) {
    return (
      <ProjectExplorer
        key={JSON.stringify([doc.nodeGraph.projectId, doc.generatedAt, file])}
        doc={doc}
        file={file}
      />
    );
  }
  return (
    <section className="visualization">
      <h1>Визуализация</h1>
      {loading ? (
        <p role="status">Загружаю структуру галактики…</p>
      ) : (
        <>
          <p>
            {doc
              ? 'В этой публикации нет узлового графа.'
              : 'Не удалось загрузить документацию. Проверьте доступность сервиса и публикацию галактики.'}
          </p>
          <p>
            Для исследования узлов опубликуйте граф командой{' '}
            <code>npm run generate:jsdoc -- --node-graph</code>.
          </p>
          <button type="button" onClick={refresh}>
            Обновить граф
          </button>
        </>
      )}
    </section>
  );
}
