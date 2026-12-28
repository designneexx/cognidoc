import { resolve } from 'node:path';
import type { OutputSink } from '@cognidoc/contracts';
import { run } from '@cognidoc/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generate } from '../generate';

const { prepare, close, sync, writeDocumentation, config } = vi.hoisted(() => ({
  prepare: vi.fn<() => Promise<void>>(),
  close: vi.fn<() => Promise<void>>(),
  sync: vi.fn<() => Promise<unknown>>(),
  writeDocumentation: vi.fn<OutputSink['writeDocumentation']>(),
  config: vi.fn(),
}));
vi.mock('@cognidoc/rag', () => ({
  loadIndexStoreConfig: config,
  createDocIndex: () => ({ prepare, close, sync }),
  createRagOutputSink: (_dir: string, index: { sync: () => Promise<unknown> }) => ({
    writeDocumentation,
    async reuseDocumentation() {
      await index.sync();
      return { location: 'doc.json' };
    },
  }),
  createRagSearchProvider: vi.fn(),
}));
vi.mock('@cognidoc/core', () => ({ run: vi.fn() }));

const args = { targetDir: 'front one', overrides: {}, help: false };
const progress = vi.fn();
const publish = vi.fn();
const hint = expect.stringContaining('npx --no-install cognidoc-serve');
const exitCode = process.exitCode;

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('COGNIDOC_RAG_PORT', '5832');
  vi.stubEnv('COGNIDOC_REQUIRE_PUBLICATION', undefined);
  vi.stubEnv('COGNIDOC_UNIVERSE', undefined);
  vi.stubGlobal('__COGNIDOC_STANDALONE__', true);
  process.exitCode = 0;
  config.mockReturnValue({});
  writeDocumentation.mockResolvedValue({ location: 'doc.json' });
  vi.mocked(run).mockImplementation(async ({ ports }) => {
    await ports?.output?.writeDocumentation(
      { content: '{}', pages: 1, groups: 0, projectName: 'demo' },
      publish,
    );
  });
});

afterEach(() => {
  process.exitCode = exitCode;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('завершение генерации', () => {
  it('при обязательной публикации не запускает генерацию без БД', async () => {
    vi.stubEnv('COGNIDOC_REQUIRE_PUBLICATION', '1');
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    config.mockReturnValue(undefined);
    await expect(generate(args, progress)).rejects.toThrow('Генерация не запускалась');
    expect(run).not.toHaveBeenCalled();
  });

  it('запись файла без запуска sync не подтверждает обязательную публикацию', async () => {
    vi.stubEnv('COGNIDOC_REQUIRE_PUBLICATION', '1');
    await expect(generate(args, progress)).rejects.toThrow('подтвердить публикацию');
    expect(close).toHaveBeenCalledOnce();
  });

  it.each([undefined, { generation: 'v1' }])(
    'при повторном fast принимает успешную сверку или запись индекса %j',
    async (result) => {
      vi.stubEnv('COGNIDOC_REQUIRE_PUBLICATION', '1');
      sync.mockResolvedValue(result);
      vi.mocked(run).mockImplementationOnce(async ({ ports }) => {
        await ports?.output?.reuseDocumentation?.('{}');
      });
      await generate(args, progress);
      expect(sync).toHaveBeenCalledBefore(close);
    },
  );

  it('отказывает до открытия БД при расхождении конфигурации с галактикой', async () => {
    vi.stubEnv('COGNIDOC_REQUIRE_PUBLICATION', '1');
    vi.stubEnv('COGNIDOC_UNIVERSE', 'rail');
    vi.stubEnv('COGNIDOC_GALAXY', 'shop');
    await expect(
      generate({ ...args, settings: { universe: 'rail', galaxyName: 'cart' } }, progress),
    ).rejects.toThrow('разные галактики');
    expect(prepare).not.toHaveBeenCalled();
  });
  it('после закрытия пула подсказывает команду в каталоге галактики', async () => {
    close.mockImplementation(async () => {
      expect(progress).not.toHaveBeenCalledWith(expect.stringMatching(/закрыт|cognidoc-serve/));
    });
    await generate(args, progress);
    expect(writeDocumentation).toHaveBeenCalledBefore(close);
    expect(close).toHaveBeenCalledOnce();
    expect(progress).toHaveBeenCalledWith('Соединения генератора с PostgreSQL закрыты');
    expect(progress).toHaveBeenLastCalledWith(
      `Для запуска сервисов в фоне из каталога ${resolve(args.targetDir)} выполните npx --no-install cognidoc-serve`,
    );
  });

  it.each(['workspace', 'dry', 'no-port', 'exit-code'])(
    'пропускает подсказку для %s',
    async (mode) => {
      if (mode === 'workspace') vi.unstubAllGlobals();
      if (mode === 'no-port') vi.stubEnv('COGNIDOC_RAG_PORT', undefined);
      if (mode === 'exit-code')
        vi.mocked(run).mockImplementationOnce(async () => {
          process.exitCode = 1;
        });
      await generate({ ...args, overrides: { dryRun: mode === 'dry' } }, progress);
      expect(close).toHaveBeenCalledOnce();
      expect(progress).not.toHaveBeenCalledWith(hint);
    },
  );

  it('передаёт ошибку публикации в журнал ядра и не советует запуск по одному файлу', async () => {
    const failed = { stage: 'failed', message: 'ошибка БД', done: 0, total: 0 } as const;
    writeDocumentation.mockImplementation(async (_, report) => {
      report?.(failed);
      return { location: 'doc.json' };
    });
    await generate(args, progress);
    expect(publish).toHaveBeenCalledWith(failed);
    expect(close).toHaveBeenCalledOnce();
    expect(progress).not.toHaveBeenCalledWith(hint);
  });

  it('при работе без БД не сообщает о закрытии пула или запуске сервисов', async () => {
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    config.mockReturnValue(undefined);
    await generate(args, progress);
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ ports: undefined }));
    expect(close).not.toHaveBeenCalled();
    expect(progress).toHaveBeenLastCalledWith('Запуск генерации');
  });

  it('закрывает пул при исключении из ядра', async () => {
    vi.mocked(run).mockRejectedValueOnce(new Error('Ошибка записи'));
    await expect(generate(args, progress)).rejects.toThrow('Ошибка записи');
    expect(close).toHaveBeenCalledOnce();
    expect(progress).not.toHaveBeenCalledWith(hint);
  });

  it('при сбое подготовки закрывает пул и сохраняет причину даже при ошибке закрытия', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    prepare.mockRejectedValue(new Error('ошибка миграции'));
    close.mockRejectedValue(new Error('ошибка закрытия'));
    await generate(args, progress);
    expect(close).toHaveBeenCalledOnce();
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining('ошибка миграции'));
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining('ошибка закрытия'));
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ ports: undefined }));
    expect(progress).not.toHaveBeenCalledWith(hint);
  });

  it('при ошибке закрытия показывает этап в verbose без сообщения об успехе', async () => {
    close.mockRejectedValue(new Error('ошибка закрытия'));
    await expect(generate({ ...args, overrides: { verbose: true } }, progress)).rejects.toThrow(
      'ошибка закрытия',
    );
    expect(progress).toHaveBeenLastCalledWith('Закрываю пул PostgreSQL текущего прогона');
  });
});
