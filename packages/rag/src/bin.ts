#!/usr/bin/env node
import { loadProjectConfig } from '@cognidoc/config';
import type { RagSettings } from '@cognidoc/contracts';
import { Command } from 'commander';
import { readArtifact } from './corpus/artifact';
import { syncInputOf } from './corpus/load';
import { createDocIndex, loadIndexStoreConfig } from './index-store';
import type { SyncResult } from './index-store/sync';
import { log } from './logger';
import { findProjectRoot } from './root';
import { startServer } from './server';
import { createWiki } from './wiki';

const DEFAULT_PORT = 4455;

/**
 * Каталог проекта по умолчанию.
 *
 * Флаг важнее окружения, окружение — важнее поиска вверх. Переменная та же,
 * что у плагина MCP: сервис и плагин часто смотрят в одну и ту же копию
 * исходников, и второй способ назвать её незачем.
 */
function defaultDir(): string {
  const fromEnv = process.env.COGNIDOC_PROJECT_DIR?.trim();

  return fromEnv && fromEnv.length > 0 ? fromEnv : findProjectRoot();
}

function describeSync(result: SyncResult | undefined): string {
  if (!result) return 'база актуальна: артефакт и модель не менялись';
  if (result.documentationOnly) return `в поколение ${result.generation} дописана документация`;

  const replaced = result.replaced ? `, заменено ${result.replaced}` : '';
  return (
    `опубликовано поколение ${result.generation}: документов ${result.documents}, ` +
    `фрагментов ${result.chunks}${replaced}`
  );
}

/** Настройки RAG из конфига проекта; пустой объект — работаем на окружении. */
async function settingsFor(dir: string, explicit?: string): Promise<RagSettings> {
  const { settings } = await loadProjectConfig({
    ...(explicit ? { explicit } : {}),
    start: dir,
  });

  return settings.rag ?? {};
}

const program = new Command();

program.name('cognidoc-rag').description('«Спроси Вики» — ответы по представлению проекта');

program
  .command('serve')
  .description('Поднять HTTP-сервис для фронта')
  .option('-d, --dir <path>', 'корень проекта', defaultDir())
  .option('-p, --port <number>', 'порт', String(DEFAULT_PORT))
  .option('-c, --config <файл>', 'файл конфигурации cognidoc.config.*')
  .action(async (options: { dir: string; port: string; config?: string }) => {
    const settings = await settingsFor(options.dir, options.config);

    await startServer(options.dir, Number.parseInt(options.port, 10) || DEFAULT_PORT, settings);
  });

program
  .command('ask')
  .description('Задать вопрос из терминала')
  .argument('<question>', 'вопрос о проекте')
  .option('-d, --dir <path>', 'корень проекта', defaultDir())
  .option('-c, --config <файл>', 'файл конфигурации cognidoc.config.*')
  .option('-q, --quiet', 'только текст ответа, без отчёта о процессе')
  .action(async (question: string, options: { dir: string; quiet?: boolean; config?: string }) => {
    const settings = await settingsFor(options.dir, options.config);
    const wiki = await createWiki(options.dir, { settings });

    // В терминале события процесса идут в stderr: текст ответа остаётся
    // пригодным для перенаправления в файл, а не смешивается с отчётом.
    await wiki.chat(question, (event) => {
      if (options.quiet) {
        if (event.type === 'delta') process.stdout.write(event.text);
        return;
      }

      if (event.type === 'stage') process.stderr.write(`· ${event.note}\n`);
      if (event.type === 'missing') {
        const what = event.items.map((item) => item.what).join('; ');
        process.stderr.write(`⚠ не хватает: ${what}\n`);
      }
      if (event.type === 'delta') process.stdout.write(event.text);
      if (event.type === 'error') process.stderr.write(`\n⚠ ${event.message}\n`);
      if (event.type === 'done') {
        process.stderr.write(`\n\nИсточники: ${event.sources.join(', ')}\n`);
      }
    });
  });

program
  .command('index')
  .description('Опубликовать готовый артефакт генерации в PostgreSQL: документацию и векторы')
  .option('-d, --dir <path>', 'корень проекта', defaultDir())
  .option('-c, --config <файл>', 'файл конфигурации cognidoc.config.*')
  .option('--force', 'переиндексировать, даже если артефакт не менялся')
  .action(async (options: { dir: string; force?: boolean; config?: string }) => {
    const settings = await settingsFor(options.dir, options.config);
    const storeConfig = loadIndexStoreConfig(options.dir, process.env, settings);

    if (!storeConfig) {
      /**
       * Отсутствие `COGNIDOC_DATABASE_URL` — не ошибка, а выключенная
       * возможность: команда вызывается из хука после генерации, и падать
       * на неё значит ломать обычный прогон без базы. Но и молчать нельзя:
       * человек должен увидеть, что индексация не выполнялась и почему.
       */
      process.stderr.write(
        'индексация пропущена: COGNIDOC_DATABASE_URL не задан (индекс не настроен)\n',
      );

      return;
    }

    const artifact = await readArtifact(options.dir);
    if (!artifact) throw new Error('Артефакта генерации нет: сначала выполни generate.');

    const input = syncInputOf(artifact, options.dir);
    const index = createDocIndex(storeConfig);

    try {
      await index.prepare();

      const result = await index.sync(input);
      process.stderr.write(`${describeSync(result)}\n`);
    } finally {
      await index.close();
    }
  });

program.parseAsync(process.argv).catch((error: unknown) => {
  log.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
