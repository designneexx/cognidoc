import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { withProjectGenerationLock } from '../system/orchestration/generationLock';

const directories: string[] = [];

async function project(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'cognidoc-generation-lock-'));
  directories.push(root);
  return root;
}

function signal() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('блокировка генерации проекта', () => {
  it('параллельные задачи одного проекта выполняются последовательно', async () => {
    const root = await project();
    const firstEntered = signal();
    const finishFirst = signal();
    const events: string[] = [];
    const first = withProjectGenerationLock(root, async () => {
      events.push('first:start');
      firstEntered.release();
      await finishFirst.promise;
      events.push('first:end');
    });
    await firstEntered.promise;
    const second = withProjectGenerationLock(root, async () => {
      events.push('second');
    });
    const third = withProjectGenerationLock(root, async () => {
      events.push('third');
    });
    try {
      // Дать обоим конкурентам войти в файловую блокировку, пока первая занята.
      await delay(50);
      expect(events).toEqual(['first:start']);
    } finally {
      finishFirst.release();
    }
    await Promise.all([first, second, third]);
    expect(events.slice(0, 2)).toEqual(['first:start', 'first:end']);
    expect(events.slice(2).sort()).toEqual(['second', 'third']);
  });

  it('вложенная генерация того же проекта использует удерживаемую блокировку', async () => {
    const root = await project();
    const result = await withProjectGenerationLock(root, async () =>
      withProjectGenerationLock(root, async () => 'published'),
    );
    expect(result).toBe('published');
  });

  it('ошибка освобождает блокировку для повторной подготовки', async () => {
    const root = await project();
    await expect(
      withProjectGenerationLock(root, async () => {
        throw new Error('publication failed');
      }),
    ).rejects.toThrow('publication failed');
    await expect(withProjectGenerationLock(root, async () => 'retried')).resolves.toBe('retried');
  });

  it('подготовка другого проекта не ждёт освобождения первого', async () => {
    const [firstRoot, secondRoot] = await Promise.all([project(), project()]);
    const firstEntered = signal();
    const finishFirst = signal();
    const first = withProjectGenerationLock(firstRoot, async () => {
      firstEntered.release();
      await finishFirst.promise;
    });
    await firstEntered.promise;
    try {
      await expect(withProjectGenerationLock(secondRoot, async () => 'independent')).resolves.toBe(
        'independent',
      );
    } finally {
      finishFirst.release();
      await first;
    }
  });
});
