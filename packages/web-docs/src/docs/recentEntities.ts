export type RecentEntity = {
  relPath: string;
  name: string;
  owner?: string;
  title: string;
};

export const RECENT_ENTITIES_EVENT = 'web-docs:recent-entities';

const STORAGE_KEY = 'web-docs-recent-entities';
const MAX_RECENT_ENTITIES = 10;

function isRecentEntity(value: unknown): value is RecentEntity {
  if (typeof value !== 'object' || value === null) return false;

  const item = value as Partial<RecentEntity>;
  return (
    typeof item.relPath === 'string' &&
    typeof item.name === 'string' &&
    typeof item.title === 'string' &&
    (item.owner === undefined || typeof item.owner === 'string')
  );
}

export function getRecentEntities(): RecentEntity[] {
  if (typeof window === 'undefined') return [];

  try {
    const saved: unknown = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? '[]');
    if (!Array.isArray(saved)) return [];

    return saved.filter(isRecentEntity).slice(0, MAX_RECENT_ENTITIES);
  } catch {
    return [];
  }
}

export function rememberRecentEntity(entity: RecentEntity): void {
  if (typeof window === 'undefined') return;

  const keyOf = (item: RecentEntity) => `${item.relPath}\u0000${item.owner ?? ''}\u0000${item.name}`;
  const updated = [entity, ...getRecentEntities().filter((item) => keyOf(item) !== keyOf(entity))].slice(
    0,
    MAX_RECENT_ENTITIES,
  );

  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(updated));
    window.dispatchEvent(new Event(RECENT_ENTITIES_EVENT));
  } catch {
    // Хранилище браузера может быть недоступно или переполнено.
  }
}
