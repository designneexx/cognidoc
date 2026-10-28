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
  .action(async (question: string, options: { dir: string }) => {
    const wiki = await createWiki(options.dir);
    const result = await wiki.ask(question);

    process.stdout.write(`\n${result.answer}\n\nИсточники: ${result.sources.join(', ')}\n`);
  });

program.parseAsync(process.argv).catch((error: unknown) => {
  log.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
