import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type {
  SaveResult,
  Snapshot,
  SnapshotQuery,
  SnapshotStatus,
  StorageProvider,
} from '@cognidoc/contracts';

/**
 * Файловое хранилище снимков: `.cognidoc/snapshots/<kind>/<id>.json`.
 *
 * Простое и прозрачное: снимки лежат как есть, можно смотреть, редактировать,
 * коммитить в Git. Подходит для небольших проектов и отладки.
 */
export function createFsStorage(rootDir: string): StorageProvider {
  const storageDir = join(rootDir, '.cognidoc', 'snapshots');

  function dirFor(kind: string): string {
    return join(storageDir, kind);
  }

  function pathFor(kind: string, id: string): string {
    return join(dirFor(kind), `${id}.json`);
  }

  return {
    async save<T>(snapshot: Snapshot<T>): Promise<SaveResult> {
      const dir = dirFor(snapshot.kind);
      mkdirSync(dir, { recursive: true });

      const path = pathFor(snapshot.kind, snapshot.id);
      const replaced = existsSync(path);

      /**
       * Атомарная замена: снимок — это состояние прогона, и обрезанный JSON
       * после обрыва хуже отсутствующего файла — его нельзя даже прочитать.
       */
      const temp = `${path}.${process.pid}.tmp`;
      writeFileSync(temp, JSON.stringify(snapshot, null, 2), 'utf-8');
      renameSync(temp, path);

      return { id: snapshot.id, replaced };
    },

    async get<T>(query: SnapshotQuery): Promise<Snapshot<T> | undefined> {
      if (query.id) {
        const path = pathFor(query.kind, query.id);
        if (!existsSync(path)) return undefined;

        try {
          const content = readFileSync(path, 'utf-8');
          const snapshot = JSON.parse(content) as Snapshot<T>;

          const statuses = query.statuses ?? ['draft', 'verified'];
          if (!statuses.includes(snapshot.status)) return undefined;

          return snapshot;
        } catch {
          return undefined;
        }
      }

      // Без id — ищем последний подходящий
      const snapshots = await this.list(query);
      if (snapshots.length === 0) return undefined;

      // list уже отсортировал по createdAt (новые первыми), берём первый
      const latest = snapshots[0]!;
      return this.get({ ...query, id: latest.id });
    },

    async list(query: Omit<SnapshotQuery, 'id'>): Promise<Array<Omit<Snapshot, 'payload'>>> {
      const dir = dirFor(query.kind);
      if (!existsSync(dir)) return [];

      const statuses = query.statuses ?? ['draft', 'verified'];
      const snapshots: Array<Omit<Snapshot, 'payload'>> = [];

      try {
        const files = readdirSync(dir).filter((name) => name.endsWith('.json'));

        for (const file of files) {
          try {
            const content = readFileSync(join(dir, file), 'utf-8');
            const snapshot = JSON.parse(content) as Snapshot;

            if (snapshot.projectId !== query.projectId) continue;
            if (!statuses.includes(snapshot.status)) continue;

            // Убираем payload для list
            const { payload, ...meta } = snapshot;
            void payload;
            snapshots.push(meta);
          } catch {
            // Битый файл — пропускаем
          }
        }
      } catch {
        return [];
      }

      // Сортируем по времени создания (новые первыми)
      return snapshots.sort(
        (a, b) =>
          new Date(b.provenance.createdAt).getTime() - new Date(a.provenance.createdAt).getTime(),
      );
    },

    async delete(projectId: string, id: string): Promise<boolean> {
      // Ищем снимок во всех kind (id должен быть уникален)
      const kinds = [
        'node-syntax',
        'inventory',
        'graph',
        'representations',
        'questions',
        'verification',
        'synthesis',
        'documentation',
      ];

      for (const kind of kinds) {
        const path = pathFor(kind, id);
        if (existsSync(path)) {
          try {
            const content = readFileSync(path, 'utf-8');
            const snapshot = JSON.parse(content) as Snapshot;
            if (snapshot.projectId === projectId) {
              unlinkSync(path);
              return true;
            }
          } catch {
            // Битый файл — игнорируем
          }
        }
      }

      return false;
    },

    async updateStatus(projectId: string, id: string, status: SnapshotStatus): Promise<void> {
      const kinds = [
        'node-syntax',
        'inventory',
        'graph',
        'representations',
        'questions',
        'verification',
        'synthesis',
        'documentation',
      ];

      for (const kind of kinds) {
        const path = pathFor(kind, id);
        if (existsSync(path)) {
          try {
            const content = readFileSync(path, 'utf-8');
            const snapshot = JSON.parse(content) as Snapshot;

            if (snapshot.projectId === projectId) {
              snapshot.status = status;
              writeFileSync(path, JSON.stringify(snapshot, null, 2), 'utf-8');
              return;
            }
          } catch {
            // Битый файл — игнорируем
          }
        }
      }

      throw new Error(`Снимок ${id} не найден в проекте ${projectId}`);
    },
  };
}

/**
 * Хранилище в памяти: для тестов и случаев, когда запись на диск не нужна.
 */
export function createInMemoryStorage(): StorageProvider & { snapshots: Map<string, Snapshot> } {
  const snapshots = new Map<string, Snapshot>();

  return {
    snapshots,

    async save<T>(snapshot: Snapshot<T>): Promise<SaveResult> {
      const key = `${snapshot.projectId}:${snapshot.kind}:${snapshot.id}`;
      const replaced = snapshots.has(key);
      snapshots.set(key, snapshot as Snapshot);
      return { id: snapshot.id, replaced };
    },

    async get<T>(query: SnapshotQuery): Promise<Snapshot<T> | undefined> {
      if (query.id) {
        const key = `${query.projectId}:${query.kind}:${query.id}`;
        const snapshot = snapshots.get(key);
        if (!snapshot) return undefined;

        const statuses = query.statuses ?? ['draft', 'verified'];
        if (!statuses.includes(snapshot.status)) return undefined;

        return snapshot as Snapshot<T>;
      }

      // Без id — ищем последний подходящий
      const list = await this.list(query);
      if (list.length === 0) return undefined;

      return this.get({ ...query, id: list[0]!.id });
    },

    async list(query: Omit<SnapshotQuery, 'id'>): Promise<Array<Omit<Snapshot, 'payload'>>> {
      const statuses = query.statuses ?? ['draft', 'verified'];
      const result: Array<Omit<Snapshot, 'payload'>> = [];

      for (const snapshot of snapshots.values()) {
        if (snapshot.projectId !== query.projectId) continue;
        if (snapshot.kind !== query.kind) continue;
        if (!statuses.includes(snapshot.status)) continue;

        const { payload, ...meta } = snapshot;
        void payload;
        result.push(meta);
      }

      return result.sort(
        (a, b) =>
          new Date(b.provenance.createdAt).getTime() - new Date(a.provenance.createdAt).getTime(),
      );
    },

    async delete(projectId: string, id: string): Promise<boolean> {
      for (const [key, snapshot] of snapshots.entries()) {
        if (snapshot.projectId === projectId && snapshot.id === id) {
          snapshots.delete(key);
          return true;
        }
      }
      return false;
    },

    async updateStatus(projectId: string, id: string, status: SnapshotStatus): Promise<void> {
      for (const snapshot of snapshots.values()) {
        if (snapshot.projectId === projectId && snapshot.id === id) {
          snapshot.status = status;
          return;
        }
      }
      throw new Error(`Снимок ${id} не найден в проекте ${projectId}`);
    },
  };
}
