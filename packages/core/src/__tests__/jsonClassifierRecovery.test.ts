import { describe, expect, it, vi } from 'vitest';
import { classifierSpec, type ClassifierInput } from '../authors/classifier';
import { consult } from '../authors/types';
import { loadConfig } from '../config';
import { Budget } from '../system/io/budget';
import { Cache, RunArtifacts } from '../system/io/cache';
import { createInMemoryCache } from '../system/io/fsCache';
import { createInMemoryOutputSink } from '../system/io/fsOutputSink';
import { extractJson, JsonExtractionError } from '../system/io/json';

const paths = [
  '.yalc/@cognidoc/core/yalc.sig',
  'cognidoc.config.mts',
  'packages/rag/src/index-store/migrations/001_init.sql',
  'packages/rag/src/index-store/migrations/002_documentation.sql',
  'packages/rag/src/index-store/migrations/003_research.sql',
  'packages/vscode-apply/cognidoc-vscode-apply-0.1.0.vsix',
  'packages/web-docs/index.html',
  'packages/web-docs/src/components/CustomSelect.css',
  'packages/web-docs/src/styles.css',
  'yalc.lock',
];
const input: ClassifierInput = {
  tree: 'fixture',
  files: paths.map((relPath) => ({ relPath, name: relPath, ext: '', sizeBytes: 1 })),
};

function context(reply: string, maxRetries = 3) {
  const port = createInMemoryCache();
  const sink = createInMemoryOutputSink();
  const complete = vi.fn(async () => ({
    text: reply,
    finishReason: 'stop',
    model: 'qwen-fixture',
  }));
  return {
    port,
    sink,
    complete,
    author: {
      config: loadConfig({}, { contextTokens: 0, maxRetries }),
      provider: { complete },
      budget: new Budget(0),
      cache: new Cache(port),
      artifacts: new RunArtifacts(sink),
    },
  };
}

describe('восстановление ответа classifier через общий consult', () => {
  it.each(['config', 'generated'] as const)(
    'сохраняет все десять классификаций с тремя слитыми relPath (%s)',
    async (migrationCategory) => {
      const classifications = paths.map((relPath, index) => ({
        relPath,
        category: index === 0 ? 'other' : index >= 5 && index <= 8 ? 'assets' : migrationCategory,
        confidence: index === 0 ? 0.3 : 0.9,
        reason: `Назначение файла ${index}.`,
      }));
      // Повреждение из двух ответов classifier: двоеточие и путь внутри ключа.
      let raw = JSON.stringify({ classifications });
      for (const relPath of paths.slice(6, 9))
        raw = raw.replace(`"relPath":"${relPath}"`, `"relPath: ${relPath}"`);
      const f = context(raw);
      const result = await consult(f.author, classifierSpec, input);
      expect(result.classifications).toEqual(classifications);
      expect(f.complete).toHaveBeenCalledOnce();
      expect(f.sink.failures).toEqual([]);
      expect(f.port.entries.size).toBe(1);
    },
  );

  it('после починки синтаксиса всё ещё отклоняет ответ без обязательного поля схемы', async () => {
    const f = context('{"other: значение"}', 1);
    await expect(consult(f.author, classifierSpec, input)).rejects.toThrow('classifications');
    expect(f.complete).toHaveBeenCalledOnce();
    expect(f.port.entries.size).toBe(0);
  });
});

describe('границы восстановления ключей', () => {
  it('не принимает апостроф в пояснении перед JSON за строковое значение', () => {
    expect(extractJson(`Here's JSON: {"relPath: src/a.ts"}`)).toEqual({
      relPath: 'src/a.ts',
    });
  });

  it('не исправляет легальное имя с двоеточием вместе с повреждённым полем', () => {
    expect(extractJson('{"key: genuine":4,"relPath: src/a.ts"}')).toEqual({
      'key: genuine': 4,
      relPath: 'src/a.ts',
    });
  });

  it('сохраняет строки в массивах и двоеточия внутри значений', () => {
    expect(
      extractJson('{"values":["name: x","path: y"],"reason":"title: текст","relPath: src/a.ts"}'),
    ).toEqual({ values: ['name: x', 'path: y'], reason: 'title: текст', relPath: 'src/a.ts' });
  });

  it('чинит кавычку ключа, не заменяя весь ответ найденным вложенным массивом', () => {
    expect(extractJson('{"title: "шаг", "items":[{"name":"ok"}]}')).toEqual({
      title: 'шаг',
      items: [{ name: 'ok' }],
    });
  });

  it.each(['{"a": [1, 2', '{"a":{"b":1}', '{"a": [{"b":1}]'])(
    'не выдаёт вложенную структуру за завершённый оборванный ответ: %s',
    (raw) => {
      let error: unknown;
      try {
        extractJson(raw);
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(JsonExtractionError);
      expect(error).toMatchObject({ reason: 'unterminated', raw });
    },
  );
});
