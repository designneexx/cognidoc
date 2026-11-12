#!/usr/bin/env node
import { Command } from 'commander';
import { loadCorpus, loadDocumentation } from './corpus/load';
import { createDocIndex, loadIndexStoreConfig } from './index-store';
import { log } from './logger';
import { findProjectRoot } from './root';
import { startServer } from './server';
import { createWiki } from './wiki';

const DEFAULT_PORT = 4455;

const program = new Command();

program.name('cognidoc-rag').description('«Спроси Вики» — ответы по представлению проекта');

program
  .command('serve')
  .description('Поднять HTTP-сервис для фронта')
  .option('-d, --dir <path>', 'корень проекта', findProjectRoot())
  .option('-p, --port <number>', 'порт', String(DEFAULT_PORT))
  .action(async (options: { dir: string; port: string }) => {
    await startServer(options.dir, Number.parseInt(options.port, 10) || DEFAULT_PORT);
  });

program
  .command('ask')
  .description('Задать вопрос из терминала')
  .argument('<question>', 'вопрос о проекте')
  .option('-d, --dir <path>', 'корень проекта', findProjectRoot())
  .option('-q, --quiet', 'только текст ответа, без отчёта о процессе')
  .action(async (question: string, options: { dir: string; quiet?: boolean }) => {
    const wiki = await createWiki(options.dir);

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
  .description('Собрать или обновить индекс документации в PostgreSQL')
  .option('-d, --dir <path>', 'корень проекта', findProjectRoot())
  .option('--force', 'переиндексировать, даже если артефакт не менялся')
  .action(async (options: { dir: string; force?: boolean }) => {
    const storeConfig = loadIndexStoreConfig(options.dir);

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

    const doc = await loadDocumentation(options.dir);
    if (!doc) throw new Error('Документация не сгенерирована: сначала выполни generate.');
    if (!doc.generatedAt) {
      throw new Error('В documentation.json нет generatedAt — перегенерируй документацию.');
    }

    const corpus = await loadCorpus(options.dir);
    const index = createDocIndex(storeConfig);

    try {
      await index.prepare();

      const result = await index.sync(corpus.pages, doc.generatedAt);

      process.stderr.write(
        result
          ? `индекс обновлён: ${result.generation}, документов ${result.documents}, ` +
              `фрагментов ${result.chunks}` +
              (result.replaced ? `, заменено ${result.replaced}` : '')
          : 'индекс актуален: артефакт и модель не менялись',
      );
      process.stderr.write('\n');
    } finally {
      await index.close();
    }
  });

program.parseAsync(process.argv).catch((error: unknown) => {
  log.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
