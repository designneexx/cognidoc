import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CachedResponse, ResponseCache } from '@cognidoc/contracts';

/**
 * Файловый кэш: прежнее поведение core через порт.
 *
 * Кэш в `.cognidoc/cache/<key>.json`, промах → `undefined`.
 * Сбой записи/чтения не ронит прогон — это один лишний вызов модели.
 */
export function createFsCache(rootDir: string, enabled: boolean): ResponseCache {
  const dir = join(rootDir, '.cognidoc', 'cache');
  if (enabled) mkdirSync(dir, { recursive: true });

  const memory = new Map<string, unknown>();

  return {
    async get(key: string): Promise<unknown> {
      if (!enabled) return undefined;

      const cached = memory.get(key);
      if (cached !== undefined) return cached;

      try {
        const file = join(dir, `${key}.json`);
        if (!existsSync(file)) return undefined;

        const entry = JSON.parse(readFileSync(file, 'utf-8')) as CachedResponse;
        memory.set(key, entry.value);
        return entry.value;
      } catch {
        return undefined;
      }
    },

    async set(entry: CachedResponse): Promise<void> {
      if (!enabled) return;

      memory.set(entry.key, entry.value);

      try {
        const file = join(dir, `${entry.key}.json`);
        /**
         * Запись через временный файл: обрыв посреди `writeFileSync` оставил
         * бы обрезанный JSON, и ответ пришлось бы получать заново. Переименование
         * атомарно — читатель видит либо старую, либо новую запись.
         */
        const temp = `${file}.${process.pid}.tmp`;
        writeFileSync(temp, JSON.stringify(entry, null, 2), 'utf-8');
        renameSync(temp, file);
      } catch {
        // Кэш не критичен: не записался — просто заплатим за вызов.
      }
    },
  };
}

/**
 * Кэш в памяти: без файловой системы.
 */
export function createInMemoryCache(): ResponseCache & { entries: Map<string, unknown> } {
  const entries = new Map<string, unknown>();

  return {
    entries,
    async get(key: string): Promise<unknown> {
      return entries.get(key);
    },
    async set(entry: CachedResponse): Promise<void> {
      entries.set(entry.key, entry.value);
    },
  };
}
