import { useEffect, useState } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { chatActions } from '../ask/sessions';
import type { Documentation } from '../docs/doc';
import {
  galaxyLink,
  galaxyAtPath,
  WORLD_VISUALIZATION,
  readJson,
  worldSearch,
  type Overview,
  type Scope,
  type World,
  type WorldResult,
} from './api';
import { GalaxyDocumentation } from './GalaxyDocumentation';
import { Request } from './Request';
import { PartialWarning, SearchScope, WorldHits } from './WorldContext';
import { WorldVisualization } from './WorldVisualization';
import './world.css';

function Search({ world, galaxyName }: { world: World; galaxyName?: string }) {
  const [params, setParams] = useSearchParams();
  const query = params.get('q')?.trim() ?? '';
  const selected = params.get('scope') ?? galaxyName;
  const known = !selected || world.galaxies.some((p) => p.galaxyName === selected);
  const [text, setText] = useState(query);
  const [scope, setScope] = useState<Scope>(known && selected ? { galaxyName: selected } : 'all');
  const navigate = useNavigate();
  const start = (mode: 'ask' | 'plan') => {
    const id = chatActions.create(mode, { scope });
    if (text.trim()) chatActions.setDraft(id, text.trim());
    navigate('/ask/' + encodeURIComponent(id));
  };
  return (
    <section className="world-search">
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (text.trim())
            setParams({ q: text.trim(), scope: scope === 'all' ? '' : scope.galaxyName });
        }}
      >
        <label>
          Поиск по документации
          <input
            type="search"
            value={text}
            required
            maxLength={2000}
            onChange={(event) => setText(event.target.value)}
            placeholder="Метод, файл или вопрос о системе"
          />
        </label>
        <SearchScope world={world} scope={scope} onChange={setScope} />
        <button className="world-primary" type="submit" disabled={!text.trim()}>
          Найти
        </button>
      </form>
      <div className="world-actions">
        <button type="button" onClick={() => start('ask')}>
          Спросить Вики
        </button>
        <button type="button" onClick={() => start('plan')}>
          Составить план правок
        </button>
      </div>
      {query && (
        <>
          <div className="world-row">
            <h2>
              «{query}» · {selected || 'Вся вселенная'}
            </h2>
            <button type="button" onClick={() => setParams({})}>
              Сбросить
            </button>
          </div>
          {known ? (
            <Request<WorldResult>
              key={JSON.stringify([query, selected])}
              load={(signal) =>
                worldSearch(query, selected ? { galaxyName: selected } : 'all', signal)
              }
            >
              {(result) => <WorldHits result={result} />}
            </Request>
          ) : (
            <p role="alert">Неизвестная область поиска.</p>
          )}
        </>
      )}
    </section>
  );
}

export function GalaxyList({ overview }: { overview: Overview }) {
  const [tag, setTag] = useState('');
  const tags = [...new Set(overview.galaxies.flatMap((item) => item.tags))].sort();
  const galaxies = overview.galaxies.filter((p) => !tag || p.tags.includes(tag));
  return (
    <>
      <PartialWarning result={overview} />
      <div className="world-row">
        <h2>Галактики · {galaxies.length}</h2>
        {tags.length > 0 && (
          <div aria-label="Фильтр галактик по меткам" role="group" className="world-filters">
            {['', ...tags].map((name) => (
              <button
                type="button"
                key={name}
                aria-pressed={tag === name}
                onClick={() => setTag(name)}
              >
                {name || 'Все'}
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="world-grid">
        {galaxies.map(({ galaxyName, tags, purpose, overview, summary, error }) => (
          <Link className="world-card" to={galaxyLink(galaxyName)} key={galaxyName}>
            <h3>
              <span className={error ? 'world-dot offline' : 'world-dot'} />
              {galaxyName}
              <span aria-hidden="true">↗</span>
            </h3>
            <div className="world-tags">
              {tags.map((label) => (
                <span key={label}>{label}</span>
              ))}
            </div>
            <p>{error || purpose || overview || 'Открыть документацию галактики'}</p>
            <small>
              {error
                ? 'Документация недоступна'
                : summary
                  ? 'Файлов · ' + summary.files + '　 Категорий · ' + summary.groups
                  : 'Документация'}
            </small>
          </Link>
        ))}
      </div>
    </>
  );
}

function Orbit() {
  return (
    <svg className="world-orbit" viewBox="0 0 240 110" fill="none" aria-hidden="true">
      <defs>
        <radialGradient id="planet" cx=".35" cy=".25" r=".75">
          <stop stopColor="#bbf6ff" />
          <stop offset=".35" stopColor="#6698ff" />
          <stop offset="1" stopColor="#4335a6" />
        </radialGradient>
      </defs>
      <circle cx="120" cy="55" r="29" fill="url(#planet)" />
      {[-20, 12, 60].map((angle, i) => (
        <g key={angle} transform={'rotate(' + angle + ' 120 55)'}>
          <ellipse
            cx="120"
            cy="55"
            rx={104 - 24 * i}
            ry={24 + 5 * i}
            stroke="currentColor"
            opacity=".75"
          />
          <circle
            cx={i === 1 ? 40 : 224 - 24 * i}
            cy="55"
            r={6 - i}
            fill={['#62d6c0', '#e7ac68', '#a692ff'][i]}
          />
        </g>
      ))}
    </svg>
  );
}

export function WorldView({ world }: { world: World }) {
  const { pathname, search } = useLocation();
  const home = pathname === '/' || pathname === '/index.html';
  const galaxy = galaxyAtPath(world, pathname);
  const graph = pathname === WORLD_VISUALIZATION;
  const params = new URLSearchParams(search);
  useEffect(() => {
    window.scrollTo(0, 0);
  }, [pathname, graph ? '' : search]);
  if (graph) return <WorldVisualization world={world} />;
  if (!home && !galaxy)
    return (
      <section className="world">
        <Link to="/">← К обзору вселенной</Link>
        <h1 role="alert">Галактика не найдена</h1>
        <p>Во вселенной «{world.universe}» нет такой галактики.</p>
        <p>Проверьте название галактики в адресе или выберите участника из списка.</p>
      </section>
    );
  return (
    <article className="world">
      {home ? (
        <div className="world-hero">
          <div>
            <span>Мировая вселенная</span>
            <h1>{world.universe}</h1>
          </div>
          <Orbit />
        </div>
      ) : (
        <>
          <Link to="/">← {world.universe}</Link>
          <h1>{galaxy?.galaxyName}</h1>
        </>
      )}
      <Search key={pathname + search} world={world} galaxyName={galaxy?.galaxyName} />
      {galaxy ? (
        <Request<Documentation>
          key={galaxy.galaxyName}
          unavailable={'Документация галактики «' + galaxy.galaxyName + '» недоступна.'}
          load={(signal) =>
            readJson('/api/documentation?galaxyName=' + encodeURIComponent(galaxy.galaxyName), {
              signal,
            })
          }
        >
          {(doc) => (
            <>
              {!params.has('file') && !params.has('category') && !params.has('q') && (
                <WorldVisualization
                  key={galaxy.galaxyName}
                  world={world}
                  embedded={{ galaxyName: galaxy.galaxyName, doc }}
                />
              )}
              <GalaxyDocumentation galaxyName={galaxy.galaxyName} doc={doc} />
            </>
          )}
        </Request>
      ) : (
        <Request<Overview> load={(signal) => readJson('/api/world/overview', { signal })}>
          {(overview) => <GalaxyList overview={overview} />}
        </Request>
      )}
    </article>
  );
}
