import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readSource, sourceNotice, type SourceCache } from '../corpus/source';

/**
 * Статус чтения проверяется на диске: подмена fs скрыла бы ровно тот случай,
 * из-за которого пустая строка означала и «файла нет», и «файл пуст».
 */

function project(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'rag-source-'));

  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function cache(): SourceCache {
  return new Map();
}

describe('чтение исходника', () => {
  it('возвращает текст и ok для существующего файла', () => {
    const { dir, cleanup } = project();

    try {
      writeFileSync(join(dir, 'a.ts'), 'const a = 1;\n', 'utf-8');
      const read = readSource(dir, 'a.ts', cache());

      expect(read.status).toBe('ok');
      expect(read.text).toBe('const a = 1;\n');
    } finally {
      cleanup();
    }
  });

  it('различает пустой файл и отсутствующий', () => {
    const { dir, cleanup } = project();

    try {
      writeFileSync(join(dir, 'empty.ts'), '', 'utf-8');

      expect(readSource(dir, 'empty.ts', cache()).status).toBe('empty');
      expect(readSource(dir, 'gone.ts', cache()).status).toBe('missing');
    } finally {
      cleanup();
    }
  });

  it('помечает каталог как unreadable, а не missing', () => {
    const { dir, cleanup } = project();

    try {
      mkdirSync(join(dir, 'src'));

      expect(readSource(dir, 'src', cache()).status).toBe('unreadable');
    } finally {
      cleanup();
    }
  });

  it('обрезает крупный исходник и говорит об этом статусом', () => {
    const { dir, cleanup } = project();

    try {
      writeFileSync(join(dir, 'big.ts'), '0123456789ABCDEF', 'utf-8');
      const read = readSource(dir, 'big.ts', cache(), 10);

      expect(read.status).toBe('capped');
      expect(read.text).toContain('[исходник обрезан]');
    } finally {
      cleanup();
    }
  });

  it('кэширует исход чтения: удалённый после первого чтения файл не меняет ответ', () => {
    const { dir, cleanup } = project();

    try {
      writeFileSync(join(dir, 'a.ts'), 'const a = 1;', 'utf-8');
      const shared = cache();
      const first = readSource(dir, 'a.ts', shared);

      rmSync(join(dir, 'a.ts'));
      const second = readSource(dir, 'a.ts', shared);

      expect(second).toBe(first);
    } finally {
      cleanup();
    }
  });
});

describe('пометка для модели', () => {
  it('не выдаёт сбой чтения за отсутствие кода', () => {
    expect(sourceNotice('src/bench.ts', 'missing')).toContain('сбой чтения');
    expect(sourceNotice('src/bench.ts', 'unreadable')).toContain('сбой чтения');
  });

  it('называет пустой файл пустым, а прочитанный не помечает', () => {
    expect(sourceNotice('src/task.ts', 'empty')).toContain('ПУСТ');
    expect(sourceNotice('src/task.ts', 'ok')).toBe('');
    expect(sourceNotice('src/task.ts', undefined)).toBe('');
  });
});
