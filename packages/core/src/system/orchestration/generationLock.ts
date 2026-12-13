import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { lock } from 'proper-lockfile';

type Lease = { active: boolean };
const held = new AsyncLocalStorage<ReadonlyMap<string, Lease>>();

async function acquire(directory: string): Promise<() => Promise<void>> {
  for (;;) {
    try {
      return await lock(directory, {
        lockfilePath: join(directory, 'generation.lock'),
        stale: 120_000,
        update: 10_000,
      });
    } catch (error) {
      // Только занятая блокировка требует ждать. EACCES и сбой диска не
      // должны оставлять HTTP поток открытым без сообщения об ошибке.
      if ((error as NodeJS.ErrnoException).code !== 'ELOCKED') throw error;
      await delay(250);
    }
  }
}

/**
 * Сериализует генерацию одного checkout между CLI и Вики, включая процессы.
 * Блокировка обновляется библиотекой; после аварийного завершения устаревает.
 * Вложенный generate в подготовке Вики наследует lease, а не ждёт сам себя.
 */
export async function withProjectGenerationLock<T>(
  rootDir: string,
  task: () => Promise<T>,
): Promise<T> {
  const canonical = await realpath(rootDir);
  const key = process.platform === 'win32' ? canonical.toLowerCase() : canonical;
  if (held.getStore()?.get(key)?.active) return task();

  const directory = join(canonical, '.cognidoc');
  await mkdir(directory, { recursive: true });
  const release = await acquire(directory);
  const lease: Lease = { active: true };
  const context = new Map(held.getStore()).set(key, lease);
  try {
    return await held.run(context, task);
  } finally {
    lease.active = false;
    await release();
  }
}
