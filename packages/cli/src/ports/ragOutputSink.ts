import type {
  DocumentationReceipt,
  FailureDump,
  OutputSink,
  PublishedDocumentation,
  TraceEntry,
} from '@cognidoc/contracts';
import { createFsOutputSink } from '@cognidoc/core';
import { syncInputOf, type DocIndex } from '@cognidoc/rag';

/**
 * Вывод в PostgreSQL: документация и её векторы — одним поколением.
 *
 * База — место, откуда документацию читают фронт, «Спроси Вики» и MCP.
 * Файл на диске пишется как артефакт прогона: по нему видно, что
 * сгенерировано, и из него можно повторить публикацию командой
 * `npm run docs:index`, не повторяя генерацию.
 *
 * Сбой публикации не роняет прогон: генерация стоит десятков минут, а
 * артефакт уже на диске и публикуется отдельно. Но молчать об этом нельзя —
 * без публикации фронт продолжит показывать прежнюю версию.
 */
export function createRagOutputSink(rootDir: string, index: DocIndex): OutputSink {
  const fsOutput = createFsOutputSink(rootDir);

  return {
    async writeDocumentation(doc: PublishedDocumentation): Promise<DocumentationReceipt> {
      const receipt = await fsOutput.writeDocumentation(doc);
      await publish(index, doc.content, rootDir);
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
async function publish(index: DocIndex, content: string, rootDir: string): Promise<void> {
  try {
    await index.prepare();
    const result = await index.sync(syncInputOf(content, rootDir));
    const state = result ? `опубликовано поколение ${result.generation}` : 'база уже актуальна';
    process.stderr.write(`[output] документация в базе: ${state}\n`);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    process.stderr.write(
      `[output] документация НЕ опубликована в базе: ${reason}\n` +
        `[output] артефакт на диске; повторить публикацию: npm run docs:index\n`,
    );
  }
}
