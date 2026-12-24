import type {
  DocumentationReceipt,
  FailureDump,
  OutputSink,
  PublicationProgress,
  PublishedDocumentation,
  TraceEntry,
} from '@cognidoc/contracts';
import { createFsOutputSink } from '@cognidoc/core';
import { parseDocumentation, syncInputOf } from '../corpus/load';
import type { DocIndex } from '../index-store';
import type { SyncResult } from '../index-store/sync';

/**
 * Вывод в PostgreSQL: документация и её векторы — одним поколением.
 *
 * База — место, откуда документацию читают фронт, «Спроси Вики» и MCP.
 * Файл на диске пишется как артефакт прогона: по нему видно, что
 * сгенерировано, и из него можно повторить публикацию командой
 * `npm run docs:index`, не повторяя генерацию.
 *
 * В CLI сбой публикации не роняет прогон: генерация стоит десятков минут, а
 * артефакт уже на диске и публикуется отдельно. Но молчать об этом нельзя —
 * без публикации фронт продолжит показывать прежнюю версию.
 */
export function createRagOutputSink(
  rootDir: string,
  index: DocIndex,
  options: { strict?: boolean } = {},
): OutputSink {
  const fsOutput = createFsOutputSink(rootDir);

  return {
    async writeDocumentation(
      doc: PublishedDocumentation,
      progress?: PublicationProgress,
    ): Promise<DocumentationReceipt> {
      const receipt = await fsOutput.writeDocumentation(doc, progress);
      await publish(index, doc.content, rootDir, options.strict ?? false, progress);
      return receipt;
    },

    async writeTrace(entry: TraceEntry): Promise<void> {
      return fsOutput.writeTrace?.(entry);
    },

    async writeFailure(dump: FailureDump): Promise<string | undefined> {
      return fsOutput.writeFailure?.(dump);
    },

    get traceLocation(): string | undefined {
      return fsOutput.traceLocation;
    },
  };
}

/**
 * Поколение называется по `generatedAt` самой документации, а не по времени
 * публикации: иначе повторный импорт того же артефакта считался бы новым
 * поколением и заново оплачивал эмбеддинги всего корпуса.
 */
async function publish(
  index: DocIndex,
  content: string,
  rootDir: string,
  strict: boolean,
  progress?: PublicationProgress,
): Promise<void> {
  try {
    progress?.({ stage: 'prepare', done: 0, total: 0, message: 'Проверяю схему PostgreSQL.' });
    if (strict) {
      const generation = parseDocumentation(content).generation;
      if (!generation?.complete || generation.mode !== 'full' || generation.dryRun) {
        throw new Error(
          'Полный анализ завершился не полностью. Повторите вопрос для продолжения с кэшем готовых этапов.',
        );
      }
    }
    await index.prepare();
    const result = await syncPreparedDocumentation(index, content, rootDir, {
      retainFull: !strict,
      progress,
    });
    if (result === null) return;
    const state = result ? `опубликовано поколение ${result.generation}` : 'база уже актуальна';
    process.stderr.write(`[output] документация в базе: ${state}\n`);
  } catch (error) {
    progress?.({
      stage: 'failed',
      done: 0,
      total: 0,
      message: 'Файл сохранён, публикация в базе не подтверждена.',
    });
    // Вики не начинает ответ по старому корпусу после неудачной подготовки.
    if (strict) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    process.stderr.write(
      `[output] документация НЕ опубликована в базе: ${reason}\n` +
        `[output] Артефакт на диске. В каталоге галактики выполните npx --no-install cognidoc-rag index --dir .\n`,
    );
  }
}

/** null — пробный граф, undefined — сверка подтвердила актуальность индекса. */
export async function syncPreparedDocumentation(
  index: DocIndex,
  content: string,
  rootDir: string,
  {
    retainFull = true,
    force = false,
    progress,
  }: { retainFull?: boolean; force?: boolean; progress?: PublicationProgress } = {},
): Promise<SyncResult | undefined | null> {
  progress?.({
    stage: 'prepare',
    done: 0,
    total: 0,
    message: 'Сверяю документацию с активным поколением.',
  });
  const incoming = parseDocumentation(content).generation;
  if (incoming?.nodeGraph && incoming.dryRun) {
    process.stderr.write('[output] пробный граф сохранён только на диске, индексация пропущена\n');
    return null;
  }
  if (
    retainFull &&
    !force &&
    incoming &&
    !incoming.customProvider &&
    (incoming.mode === 'fast' || !incoming.complete || incoming.dryRun)
  ) {
    const active = await index.documentation();
    const ready = active && parseDocumentation(active.content).generation;
    if (
      active &&
      ready?.mode === 'full' &&
      ready.nodeGraph === incoming.nodeGraph &&
      ready.complete &&
      !ready.dryRun &&
      !ready.customProvider &&
      ready.sourceFingerprint === incoming.sourceFingerprint &&
      ready.configFingerprint === incoming.configFingerprint &&
      ready.rulesVersion === incoming.rulesVersion
    ) {
      content = active.content;
    }
  }
  const input = syncInputOf(content, rootDir);
  return index.sync({ ...input, ...(force ? { force } : {}), ...(progress ? { progress } : {}) });
}
