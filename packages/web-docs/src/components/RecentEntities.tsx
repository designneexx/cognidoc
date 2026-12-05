import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { nodeAnchor, routeOf } from '../docs/doc';
import {
  getRecentEntities,
  RECENT_ENTITIES_EVENT,
  type RecentEntity,
} from '../docs/recentEntities';

export function RecentEntities() {
  const [entities, setEntities] = useState<RecentEntity[]>(getRecentEntities);

  useEffect(() => {
    const refresh = () => setEntities(getRecentEntities());
    window.addEventListener(RECENT_ENTITIES_EVENT, refresh);
    window.addEventListener('storage', refresh);

    return () => {
      window.removeEventListener(RECENT_ENTITIES_EVENT, refresh);
      window.removeEventListener('storage', refresh);
    };
  }, []);

  if (entities.length === 0) return null;

  return (
    <details className="recent-entities">
      <summary className="recent-entities__summary">
        Недавно просмотренные <span>{entities.length}</span>
      </summary>
      <ul className="recent-entities__list">
        {entities.map((entity) => (
          <li key={`${entity.relPath}:${entity.owner ?? ''}:${entity.name}`}>
            <Link to={`${routeOf(entity.relPath)}#${nodeAnchor(entity.name)}`}>
              <span className="recent-entities__title">{entity.title}</span>
              <code>{entity.relPath}</code>
            </Link>
          </li>
        ))}
      </ul>
    </details>
  );
}
