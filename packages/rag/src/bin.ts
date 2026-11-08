#!/usr/bin/env node
import { Command } from 'commander';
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

program.parseAsync(process.argv).catch((error: unknown) => {
  log.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
