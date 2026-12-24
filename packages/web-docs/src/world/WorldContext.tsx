import { Link } from 'react-router-dom';
import {
  sourceLink,
  type Coverage,
  type Scope,
  type World,
  type WorldResult,
  type WorldTarget,
} from './api';

export function SearchScope({
  world,
  scope,
  disabled,
  onChange,
}: {
  world: World;
  scope: Scope;
  disabled?: boolean;
  onChange: (scope: Scope) => void;
}) {
  return (
    <label className="world-select">
      Область поиска
      <select
        disabled={disabled}
        value={scope === 'all' ? '' : scope.galaxyName}
        onChange={(event) =>
          onChange(event.target.value ? { galaxyName: event.target.value } : 'all')
        }
      >
        <option value="">Вся вселенная</option>
        {world.galaxies.map(({ galaxyName }) => (
          <option key={galaxyName} value={galaxyName}>
            {galaxyName}
          </option>
        ))}
      </select>
    </label>
  );
}

export function PartialWarning({ result }: { result: Coverage }) {
  if (!result.partial && !result.failures.length) return null;
  return (
    <div role="alert" className="world-warning">
      <strong>Результат неполный</strong>
      {result.failures.map(({ galaxyName, error }) => (
        <div key={galaxyName}>
          <b>{galaxyName}</b> · {error}
        </div>
      ))}
    </div>
  );
}

/** Ссылку можно получить и из восстановленной истории с сервера. */
export function WorldPlanLink({
  url,
  target,
  id,
}: {
  url: string;
  target: WorldTarget;
  id: string;
}) {
  try {
    const address = new URL(url);
    if (
      !['http:', 'https:'].includes(address.protocol) ||
      !['127.0.0.1', 'localhost', '[::1]'].includes(address.hostname) ||
      address.username ||
      address.password ||
      address.pathname !== '/build/' + encodeURIComponent(id) ||
      (address.searchParams.get('galaxyName') ?? address.searchParams.get('projectName')) !==
        target.galaxyName ||
      address.searchParams.get('projectId') !== target.projectId ||
      address.searchParams.get('rootId') !== target.rootId
    )
      return null;
    return (
      <a href={address.href} target="_blank" rel="noopener noreferrer">
        Открыть JSON плана
      </a>
    );
  } catch {
    return null;
  }
}

function sourceTitle(path: string) {
  return path === 'Обзор проекта' ? 'Обзор галактики' : path;
}

export function WorldHits({ result, compact = false }: { result: WorldResult; compact?: boolean }) {
  const items = result.hits.map(
    ({ galaxyName, path, relPath, title, text, name, generation, fromLine, toLine }, index) => (
      <li key={index}>
        <Link to={sourceLink(galaxyName, relPath || path, fromLine)}>
          <strong>{galaxyName}</strong>
          <code>
            {sourceTitle(relPath || path)}
            {fromLine ? ':' + fromLine + (toLine && toLine !== fromLine ? '–' + toLine : '') : ''}
          </code>
        </Link>
        {title && title !== path && <div>{sourceTitle(title)}</div>}
        {name && name !== title && <code>{name}</code>}
        <p>{text}</p>
        <small>Поколение · {generation}</small>
      </li>
    ),
  );
  const list = items.length ? (
    <ol className="world-hits">{items}</ol>
  ) : (
    <p>По запросу ничего не найдено в доступной документации.</p>
  );
  return (
    <>
      <PartialWarning result={result} />
      {compact ? (
        <details className="world-evidence">
          <summary>Материалы из галактик · {items.length}</summary>
          {list}
        </details>
      ) : (
        list
      )}
    </>
  );
}

export function WorldSources({ sources }: { sources: readonly string[] }) {
  if (!sources.length) return null;
  return (
    <div className="world-sources">
      <b>Источники</b>
      {sources.map((source, index) => {
        const separator = source.indexOf(':');
        if (separator < 1) return <span key={index}>{source}</span>;
        const galaxyName = source.slice(0, separator);
        const path = source.slice(separator + 1);
        const line = /:(\d+)$/.exec(path);
        return (
          <Link
            key={index}
            to={sourceLink(
              galaxyName,
              line ? path.slice(0, line.index) : path,
              line ? Number(line[1]) : undefined,
            )}
          >
            <strong>{galaxyName}</strong> · {sourceTitle(path)}
          </Link>
        );
      })}
    </div>
  );
}
