import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type {
  DocumentationReceipt,
  FailureDump,
  OutputSink,
  PublicationProgress,
  PublishedDocumentation,
  TraceEntry,
} from '@cognidoc/contracts';
import { DOCUMENTATION_FILE } from '../emit/documentation';
import { REPRESENTATION_DIR } from '../emit/paths';

const CHUNK_BYTES = 1024 * 1024;

/** writeFile запрашивает очередную порцию после записи предыдущей на диск. */
function* fileChunks(content: string, total: number, progress?: PublicationProgress) {
  const encoder = new TextEncoder();
  const buffer = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, total));
  let done = 0;
  for (let offset = 0; offset < content.length;) {
    // encodeInto оставляет символ целиком для следующего блока, если он не помещается.
    const { read, written } = encoder.encodeInto(content.slice(offset), buffer);
    yield buffer.subarray(0, written);
    offset += read;
    done += written;
    if (done < total) {
      progress?.({
        stage: 'file',
        done,
        total,
        message: 'Часть документации записана во временный файл.',
      });
    }
  }
}

/**
 * Файловое хранилище результатов: прежнее поведение core через порт.
 *
 * Документация → `philosophy-represenation/documentation.json`.
 * След прогона → `.cognidoc/run/<phase>.json`.
 * Сбои разбора → `.cognidoc/run/failures/<name>.txt`.
 *
 * Сбой записи документации — ошибка прогона. След и сбои — нет.
 */
export function createFsOutputSink(rootDir: string): OutputSink {
  const docDir = join(rootDir, REPRESENTATION_DIR);
  const path = join(docDir, DOCUMENTATION_FILE);
  const runDir = join(rootDir, '.cognidoc', 'run');

  return {
    async reuseDocumentation() {
      return { location: path };
    },

    async writeDocumentation(
      documentation: PublishedDocumentation,
      progress?: PublicationProgress,
    ): Promise<DocumentationReceipt> {
      const updated = existsSync(path);
      const total = Buffer.byteLength(documentation.content);
      if (total)
        progress?.({
          stage: 'file',
          done: 0,
          total,
          message: 'Начинаю запись документации на диск.',
        });
      await mkdir(docDir, { recursive: true });
      const temporary = `${path}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, fileChunks(documentation.content, total, progress));
        await rename(temporary, path);
      } catch (error) {
        await rm(temporary, { force: true });
        throw error;
      }
      progress?.({
        stage: 'file',
        done: total,
        total,
        message: 'Файл documentation.json сохранён.',
      });
      return { location: path, updated };
    },

    async writeTrace(entry: TraceEntry): Promise<void> {
      try {
        const path = join(runDir, `${entry.phase}.json`);
        const payload = JSON.stringify(entry.payload, null, 2);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, payload, 'utf-8');
      } catch {
        // След прогона не критичен: не записался — обойдёмся без него.
      }
    },

    async writeFailure(dump: FailureDump): Promise<string | undefined> {
      try {
        const safe = dump.name.replace(/[^\w.-]+/g, '-');
        const path = join(runDir, 'failures', `${safe}.txt`);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, dump.text, 'utf-8');
        return path;
      } catch {
        return undefined;
      }
    },

    get traceLocation(): string {
      return runDir;
    },
  };
}

/**
 * Хранилище в памяти: для тестов и случаев, когда запись на диск не нужна.
 */
export function createInMemoryOutputSink(): OutputSink & {
  documentation?: PublishedDocumentation;
  trace: TraceEntry[];
  failures: FailureDump[];
} {
  const trace: TraceEntry[] = [];
  const failures: FailureDump[] = [];
  let documentation: PublishedDocumentation | undefined;

  return {
    get documentation() {
      return documentation;
    },
    trace,
    failures,

    async writeDocumentation(doc: PublishedDocumentation): Promise<DocumentationReceipt> {
      documentation = doc;
      return { location: 'memory:documentation', updated: false };
    },

    async writeTrace(entry: TraceEntry): Promise<void> {
      trace.push(entry);
    },

    async writeFailure(dump: FailureDump): Promise<string | undefined> {
      failures.push(dump);
      return `memory:failure-${failures.length - 1}`;
    },

    get traceLocation(): string {
      return 'memory:trace';
    },
  };
}
