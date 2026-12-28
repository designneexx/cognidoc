#!/usr/bin/env node
import { loadProjectConfig, loadProjectEnv } from '@cognidoc/config';
import type { ProjectSettings } from '@cognidoc/contracts';
import { withProjectGenerationLock, withPublicationProgress } from '@cognidoc/core';
import { Command } from 'commander';
import { verificationText } from './chat/sufficiency';
import { createAnswerTranscript } from './chat/transcript';
import { syncPreparedDocumentation } from './core-ports/output';
import { readArtifact } from './corpus/artifact';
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

function describeSync(result: SyncResult | undefined | null): string {
  if (result === null) return 'пробный граф не публикуется';
  if (!result) return 'база актуальна: артефакт и модель не менялись';
  if (result.documentationOnly) return `в поколение ${result.generation} дописана документация`;

  const replaced = result.replaced ? `, заменено ${result.replaced}` : '';
  return (
    `опубликовано поколение ${result.generation}: документов ${result.documents}, ` +
    `фрагментов ${result.chunks}${replaced}`
  );
}

/** Загружаем окружение до исполнения конфигурации выбранной галактики. */
async function settingsFor(dir: string, explicit?: string): Promise<ProjectSettings> {
  loadProjectEnv(dir);
  const { settings } = await loadProjectConfig({
    ...(explicit ? { explicit } : {}),
    start: dir,
  });

  return settings;
}

const program = new Command();

program.name('cognidoc-rag').description('«Спроси Вики» — ответы по представлению проекта');

program
  .command('serve')
  .description('Поднять HTTP-сервис для фронта')
  .option('-d, --dir <path>', 'корень проекта', defaultDir())
  .option('-p, --port <number>', 'порт RAG (по умолчанию COGNIDOC_RAG_PORT или 4455)')
  .option('-c, --config <файл>', 'файл конфигурации cognidoc.config.*')
  .action(async (options: { dir: string; port?: string; config?: string }) => {
    const settings = await settingsFor(options.dir, options.config);
    const port = Number(options.port ?? (process.env.COGNIDOC_RAG_PORT?.trim() || DEFAULT_PORT));
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      throw new Error('Проверьте --port или COGNIDOC_RAG_PORT. Допустимы порты от 1 до 65535.');

    await startServer(options.dir, port, settings.rag, settings.core ?? {}, settings);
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
    if (settings.world)
      throw new Error(
        'Вопросы вселенной требуют области поиска. Используйте /api/chat на мировом сервисе.',
      );
    const wiki = await createWiki(options.dir, {
      settings: settings.rag,
      coreSettings: settings.core ?? {},
    });

    // В терминале события процесса идут в stderr: текст ответа остаётся
    // пригодным для перенаправления в файл, а не смешивается с отчётом.
    const transcript = createAnswerTranscript();
    const streaming = !!process.stdout.isTTY && !options.quiet;
    await wiki.chat(question, (event) => {
      const previous = event.type === 'answer-done' ? transcript.text() : '';
      transcript.accept(event);
      if (streaming && event.type === 'delta') process.stdout.write(event.text);
      if (streaming && event.type === 'answer-done' && event.text !== previous) {
        process.stdout.write(`\n\nУточнённый ответ:\n${event.text}`);
      }
      if (!streaming && event.type === 'done') process.stdout.write(`${transcript.text()}\n`);
      if (event.type === 'done' && event.verification)
        process.stdout.write('\n' + verificationText(event.verification) + '\n');
      if (options.quiet) {
        return;
      }

      if (event.type === 'stage' && !event.verification) process.stderr.write(`· ${event.note}\n`);
      if (event.type === 'missing') {
        const what = event.items.map((item) => item.what).join('; ');
        process.stderr.write(`⚠ не хватает: ${what}\n`);
      }
      if (event.type === 'error') process.stderr.write(`\n⚠ ${event.message}\n`);
      if (event.type === 'done') {
        process.stderr.write(`\n\nИсточники: ${event.sources.join(', ')}\n`);
        const { elapsedMs, tokenCeiling, sourceChecks } = event.usage;
        if (elapsedMs !== undefined && tokenCeiling !== undefined)
          process.stderr.write(
            `Время ${(elapsedMs / 1000).toFixed(1)} с · до ~${tokenCeiling} токенов\n`,
          );
        for (const source of sourceChecks ?? []) {
          const state = [
            source.createdAt && 'создан ' + source.createdAt,
            source.modifiedAt && 'изменён ' + source.modifiedAt,
            source.publishedAt && 'публикация ' + source.publishedAt,
            source.status === 'unavailable' && 'недоступен',
            source.status === 'stale' && 'публикация устарела',
            source.changedDuring && 'изменился во время анализа',
            source.reread && 'перечитан',
          ].filter(Boolean);
          process.stderr.write(`· ${source.path} — ${state.join(', ')}\n`);
        }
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
    if (settings.world)
      throw new Error('Публикуйте документацию отдельно в каждом проекте вселенной.');
    const storeConfig = loadIndexStoreConfig(options.dir, process.env, settings.rag);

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

    await withProjectGenerationLock(options.dir, async () => {
      const artifact = await readArtifact(options.dir);
      if (!artifact) throw new Error('Артефакта генерации нет: сначала выполни generate.');
      const index = createDocIndex(storeConfig);
      try {
        const result = await withPublicationProgress(
          (line) => process.stderr.write(line + '\n'),
          async (progress) => {
            progress({
              stage: 'prepare',
              done: 0,
              total: 0,
              message: 'Проверяю схему PostgreSQL.',
            });
            await index.prepare();
            const synced = await syncPreparedDocumentation(index, artifact, options.dir, {
              force: options.force,
              progress,
            });
            progress({
              stage: 'done',
              done: 0,
              total: 0,
              message: synced ? 'Документация опубликована.' : 'Новая запись не требуется.',
            });
            return synced;
          },
        );
        process.stderr.write(`${describeSync(result)}\n`);
      } finally {
        await index.close();
      }
    });
  });

program.parseAsync(process.argv).catch((error: unknown) => {
  log.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
